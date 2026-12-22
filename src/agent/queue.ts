/**
 * Message processing loop.
 *
 * Polls SQLite for pending messages, dispatches to pi agent, sends the response
 * back through the installed transport. Enforces per-channel serial processing
 * and a global concurrency limit.
 */

import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  beginChannelOperation,
  channelsWithPending,
  channelsWithInterruptingPending,
  claimNextMessage,
  clearPendingMessages,
  finishChannelOperation,
  markMessageAborted,
  markMessageDone,
  markMessageFailed,
  peekNextMessage,
  channelHasOtherOwners,
  recentlyMessagedStandardChannels,
  requeueMessage,
  recoverStuckMessages,
  logMessage,
  getChannel,
  commitHarnessTurn,
  getLastAssistantWebEventRowid,
  isChannelGenerationCurrent,
  touchChannelOperation,
} from '../db.js';
import {
  invokeAgent,
  preparePiAttachmentsForRpc,
  UNTIL_DONE_MARKER,
  type RpcImageAttachment,
} from './invoke.js';
import { invokeAgy, isAgyModelRef } from './agy.js';
import { invokeClaudeTmux, isClaudeTmuxModelRef } from './claude-tmux.js';
import { STOP_REQUESTED } from './claude-commands.js';
import {
  abortRpcSession,
  prepareRpcSession,
  closeAllRpcSessions,
  closeRpcSession,
  rpcSessionIsStreaming,
  rpcSessionHasLiveSubagents,
  rpcSessionHasPendingConfirm,
  answerRpcConfirm,
  retireRpcSessionWhenSettled,
  parkRpcSession,
  warmRpcSession,
  rpcSessionLeaseId,
} from './rpc-session.js';
import { parseOutboxMarkers } from './outbox.js';
import { getTransport } from '../transport/index.js';
import { computeEffectiveChannelSettings } from './channel-settings.js';
import { harnessForModel, prepareCrossHarnessHandoff } from './harness-handoff.js';
import { prepareSecretHandoff } from './secret-handoff.js';
import { redactDeep } from '../secrets.js';
import type { RegisteredChannel } from '../types.js';

/** Channels currently being processed (per-channel serial lock) */
const activeChannels = new Set<string>();
const activeTaskPromises = new Set<Promise<void>>();
const activeTaskControllers = new Map<number, AbortController>();
const activeChannelControllers = new Map<string, AbortController>();
/** Immutable generation owned by each active JID; JID and folder may both be reused. */
const activeChannelFolders = new Map<
  string,
  { folder: string; storageToken: string; ownershipEpoch: number }
>();
/** Channels whose next queued user message explicitly replaces the aborted task. */
const supersededChannels = new Set<string>();

let running = false;
let pollTimer: NodeJS.Timeout | undefined;
let stopPromise: Promise<void> | null = null;

// How many times a message killed by SIGTERM has been auto-resumed. In-memory:
// the loop we guard against is a message that reliably OOMs pi while the worker
// stays up; a worker restart legitimately resets this (and is a one-off, not a
// loop). Keyed by message rowid, which survives a requeue (same row).
const sigtermRetries = new Map<number, number>();
const MAX_SIGTERM_RETRIES = 2;

export function isChannelProcessing(jid: string): boolean {
  const channel = getChannel(jid);
  return (
    activeChannels.has(jid) ||
    Boolean(
      channel &&
      (rpcSessionIsStreaming(channel.folder) || rpcSessionHasLiveSubagents(channel.folder)),
    )
  );
}

export function abortChannelTask(jid: string): { aborted: boolean; cleared: number } {
  const controller = activeChannelControllers.get(jid);
  const channel = getChannel(jid);
  const aborted = Boolean(controller) || Boolean(channel && abortRpcSession(channel.folder));
  if (controller) {
    controller.abort(STOP_REQUESTED);
  }
  const cleared = clearPendingMessages(jid);
  return { aborted, cleared };
}

/** Stop the active turn, preferring Pi's session-preserving RPC abort. */
export function stopChannelTask(jid: string): {
  aborted: boolean;
  cleared: number;
  preservedSession: boolean;
} {
  const channel = getChannel(jid);
  // Life is archived by New Life, which waits for the parent's lease. Let a
  // stopped (or idle warm) Life parent exit as soon as Pi settles instead of
  // after its children or the idle timeout.
  const retireLife = () => {
    if (channel?.kind === 'life') retireRpcSessionWhenSettled(channel.folder);
  };
  if (channel && abortRpcSession(channel.folder)) {
    retireLife();
    return { aborted: true, cleared: 0, preservedSession: true };
  }
  retireLife();

  const controller = activeChannelControllers.get(jid);
  if (controller) controller.abort(STOP_REQUESTED);
  return { aborted: Boolean(controller), cleared: 0, preservedSession: false };
}

/**
 * Interrupt the in-flight run for a channel WITHOUT clearing queued messages.
 *
 * Used when a new user message should pre-empt the current run ("pi stop" then
 * process the new message). Aborts the active controller (SIGTERM → SIGKILL the
 * pi subprocess); the aborted task marks its own message failed and frees the
 * per-channel lock, so the next poll dispatches whatever is queued (including
 * the new message the caller enqueues afterwards).
 *
 * Returns true only if a live, not-already-aborted run was interrupted — so a
 * burst of messages during a single run reports the interrupt exactly once.
 */
export function interruptChannelTask(jid: string): boolean {
  const controller = activeChannelControllers.get(jid);
  if (!controller || controller.signal.aborted) return false;
  controller.abort();
  return true;
}

export function startProcessingLoop(): void {
  if (running) return;

  running = true;
  stopPromise = null;

  // Recover any messages stuck in 'processing' from a previous crash.
  const recovered = recoverStuckMessages();
  if (recovered > 0) {
    logger.info({ count: recovered }, 'Recovered stuck messages');
  }

  schedulePoll(0);
}

export function stopProcessingLoop(opts: { timeoutMs?: number } = {}): Promise<void> {
  if (stopPromise) {
    return stopPromise;
  }

  running = false;
  clearPollTimer();

  stopPromise = drainActiveTasks(opts.timeoutMs ?? config.shutdownTimeoutMs).finally(() =>
    closeAllRpcSessions(),
  );
  return stopPromise;
}

function schedulePoll(delayMs = config.pollInterval): void {
  if (!running || pollTimer) return;

  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    poll();
  }, delayMs);
}

function clearPollTimer(): void {
  if (!pollTimer) return;
  clearTimeout(pollTimer);
  pollTimer = undefined;
}

/**
 * Pre-empt an in-flight run when a newer message arrives for the same channel.
 *
 * In piscord this lived in the Discord message handler, which fired before
 * enqueuing. piweb's web tier only enqueues (it is a separate process and can't
 * reach the worker's AbortController), so the trigger has to run here: a channel
 * that is *both* actively processing and has a *pending* message means the user
 * sent something mid-run and wants it to interrupt. Abort the current run; the
 * aborted task frees the per-channel lock and the next poll dispatches the new
 * message. The old message's partial work is discarded (that is the point of an
 * interrupt); the session it may leave mid-tool-loop is healed by
 * repairSessionForContinue on the next spawn.
 */
function interruptSupersededRuns(): void {
  if (!config.interruptOnNewMessage) return;
  for (const jid of channelsWithInterruptingPending()) {
    if (!activeChannels.has(jid)) continue;

    // Persistent RPC prompts do not observe the queue's AbortController. Abort
    // them through Pi's RPC protocol; retain the controller path only for
    // attachment/until-done turns that still use the one-shot process.
    const channel = getChannel(jid);
    const activeGeneration = activeChannelFolders.get(jid);
    // A terminal old-Life worker may still be cleaning up after its lease was
    // expired and rotated. A fresh web:life message is a different generation,
    // not an interruption or handoff for that archived turn.
    if (
      !channel ||
      !activeGeneration ||
      channel.folder !== activeGeneration.folder ||
      channel.storageToken !== activeGeneration.storageToken ||
      channel.ownershipEpoch !== activeGeneration.ownershipEpoch
    )
      continue;
    const rpcAborted = Boolean(config.rpcSteer && abortRpcSession(channel.folder));
    const interrupted = rpcAborted || interruptChannelTask(jid);
    if (!interrupted) continue;

    supersededChannels.add(jid);
    logger.info(
      { jid, mode: rpcAborted ? 'rpc' : 'process' },
      'Interrupting in-flight run for a newer message',
    );
    void getTransport().sendNotice?.(
      jid,
      '⏹ Stopped the previous task — running your new message.',
      {
        expectedFolder: activeGeneration.folder,
        expectedStorageToken: activeGeneration.storageToken,
        expectedOwnershipEpoch: activeGeneration.ownershipEpoch,
      },
    );
  }
}

const CONFIRM_YES = /^(y|yes|ok|okay|approve|approved|confirm|批准|同意|確認|确认|可以|好|好的|是|對|对)$/i;
const CONFIRM_NO = /^(n|no|deny|denied|reject|cancel|拒絕|拒绝|不要|不|否|取消|不行|不可以)$/i;

/**
 * Answer an extension confirm() blocking a live RPC turn with the user's next
 * message. A yes/no reply is consumed as the answer; anything else denies the
 * dialog (fail closed) and is left queued for the normal interrupt/dispatch.
 */
export function answerPendingConfirms(): void {
  for (const jid of channelsWithPending()) {
    const channel = getChannel(jid);
    if (!channel || !rpcSessionHasPendingConfirm(channel.folder)) continue;
    const msg = peekNextMessage(jid);
    if (!msg) continue;
    const reply = msg.attachments ? '' : msg.content.trim().replace(/[\s!！。.,，~～]+$/u, '');
    const answer = CONFIRM_YES.test(reply) ? true : CONFIRM_NO.test(reply) ? false : undefined;
    if (answer === undefined) {
      answerRpcConfirm(channel.folder, false, 'other-message');
      continue;
    }
    const claimed = claimNextMessage(jid);
    if (!claimed || claimed.rowid !== msg.rowid) continue;
    markMessageDone(claimed.rowid);
    answerRpcConfirm(channel.folder, answer);
  }
}

function poll(): void {
  if (!running) return;

  try {
    answerPendingConfirms();
    interruptSupersededRuns();
    dispatch();
    keepRpcWarm();
  } catch (err: any) {
    logger.error({ err: err.message }, 'Poll error');
  } finally {
    schedulePoll();
  }
}

const WARM_CHECK_MS = 2_000;
const WARM_RETRY_MS = 60_000;
const WARM_CANDIDATES_REFRESH_MS = 30_000;
const WARM_RECENT_MS = 24 * 60 * 60_000;
let warmCheckedAt = 0;
let warming = false;
const warmRetryAt = new Map<string, number>();
let recentStandard: { at: number; jids: string[] } = { at: 0, jids: [] };

/** The channel as it is now, if nothing else owns it and it has no work. */
function idleForWarm(jid: string): RegisteredChannel | undefined {
  const channel = getChannel(jid);
  if (!running || !channel || channel.deletedAt) return undefined;
  if (activeChannels.has(jid) || peekNextMessage(jid)) return undefined;
  if (rpcSessionIsStreaming(channel.folder)) return undefined;
  // A control (`pi new` closes the warm Pi, then checks no lease exists
  // before it renames the folder), a request or an upload: stand back.
  if (channelHasOtherOwners(jid, rpcSessionLeaseId(channel.folder))) return undefined;
  return channel;
}

/** Life first, then the most recently messaged standard sessions. */
function warmCandidates(): string[] {
  const jids: string[] = [];
  if (config.lifeRpcResident && getChannel('web:life')?.kind === 'life') jids.push('web:life');
  if (config.rpcWarmSessions > 0) {
    const now = Date.now();
    if (now - recentStandard.at >= WARM_CANDIDATES_REFRESH_MS) {
      recentStandard = {
        at: now,
        // Extra rows: sessions on agy/Claude Code are skipped below.
        jids: recentlyMessagedStandardChannels(
          new Date(now - WARM_RECENT_MS).toISOString(),
          config.rpcWarmSessions * 4,
        ),
      };
    }
    jids.push(...recentStandard.jids);
  }
  return jids;
}

/**
 * Keep warm Pi RPC processes ready, so a message skips Pi's start-up (~1.2 s):
 * Life (parked, LIFE_RPC_RESIDENT) and up to RPC_WARM_SESSIONS standard
 * sessions on a Pi model, the most recently messaged in the last day. Only
 * channels with no work and no other owner; at most one start per check, so
 * starts never pile up on the CPU. A new Life folder, changed settings or a
 * recycled process is picked up within a couple of seconds; a channel whose
 * start failed waits a minute.
 */
function keepRpcWarm(): void {
  if (!config.rpcSteer || warming) return;
  const now = Date.now();
  if (now - warmCheckedAt < WARM_CHECK_MS) return;
  warmCheckedAt = now;
  const candidates = warmCandidates();
  if (candidates.length === 0) return;
  warming = true;
  void (async () => {
    let standardWarm = 0;
    try {
      for (const jid of candidates) {
        if (!running) return;
        const isLife = jid === 'web:life';
        if (!isLife && standardWarm >= config.rpcWarmSessions) break;
        if ((warmRetryAt.get(jid) ?? 0) > Date.now()) continue;
        const channel = getChannel(jid);
        if (!channel || channel.deletedAt) continue;
        const effective = await computeEffectiveChannelSettings(channel);
        if (isAgyModelRef(effective.rawModelRef) || isClaudeTmuxModelRef(effective.rawModelRef))
          continue;
        // A Pi session counts toward the cap whether it is idle or working
        // (a working one already has its process).
        if (!isLife) standardWarm += 1;
        // Settings resolution may take a Pi probe; work may have come in. The
        // check and the start's lease are one synchronous step from here.
        const current = idleForWarm(jid);
        if (!current || current.folder !== channel.folder) continue;
        try {
          const state = await warmRpcSession(current.folder, {
            channelJid: current.jid,
            channelStorageToken: current.storageToken,
            channelOwnershipEpoch: current.ownershipEpoch,
            model: effective.rawModelRef || undefined,
            thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
            cwd: effective.effectiveCwd,
          });
          if (state === 'started') {
            logger.info({ jid, folder: current.folder }, 'RPC session ready ahead of its next message');
            return;
          }
          // A stale process was just retired: start on the next check, which
          // looks at the channel again first.
          if (state === 'replacing') return;
        } catch (err: any) {
          warmRetryAt.set(jid, Date.now() + WARM_RETRY_MS);
          logger.warn({ jid, err: err?.message }, 'Could not start an RPC session ahead of time');
        }
      }
    } catch (err: any) {
      logger.warn({ err: err?.message }, 'Keeping RPC sessions warm failed');
    } finally {
      warming = false;
    }
  })();
}

function dispatch(): void {
  if (activeTaskPromises.size >= config.maxConcurrency) return;

  for (const jid of channelsWithPending()) {
    const owner = getChannel(jid);
    if (activeChannels.has(jid) || (owner && rpcSessionIsStreaming(owner.folder))) continue;
    if (activeTaskPromises.size >= config.maxConcurrency) break;

    const msg = claimNextMessage(jid);
    if (!msg) continue;

    const controller = new AbortController();
    const activeOwner = getChannel(jid);
    activeChannels.add(jid);
    activeTaskControllers.set(msg.rowid, controller);
    activeChannelControllers.set(jid, controller);
    if (activeOwner) {
      activeChannelFolders.set(jid, {
        folder: activeOwner.folder,
        storageToken: activeOwner.storageToken || '',
        ownershipEpoch: activeOwner.ownershipEpoch ?? 0,
      });
    }

    const taskPromise = processMessage(
      jid,
      msg.rowid,
      msg.sender_name,
      msg.content,
      controller,
      msg.attachments,
      msg.secrets,
    ).finally(() => {
      activeChannels.delete(jid);
      activeTaskControllers.delete(msg.rowid);
      activeChannelControllers.delete(jid);
      activeChannelFolders.delete(jid);
      activeTaskPromises.delete(taskPromise);

      if (running) {
        schedulePoll(0);
      }
    });

    activeTaskPromises.add(taskPromise);
  }
}

async function drainActiveTasks(timeoutMs: number): Promise<void> {
  if (activeTaskPromises.size === 0) {
    return;
  }

  const initialDrain = Promise.allSettled([...activeTaskPromises]);
  const drainedGracefully = await waitForPromise(initialDrain, timeoutMs);
  if (drainedGracefully) {
    return;
  }

  logger.warn(
    { timeoutMs, activeTasks: activeTaskPromises.size },
    'Shutdown timeout reached; aborting in-flight message processing',
  );

  for (const controller of activeTaskControllers.values()) {
    controller.abort();
  }

  if (activeTaskPromises.size > 0) {
    await Promise.race([
      Promise.allSettled([...activeTaskPromises]),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    ]);
  }
}

async function waitForPromise(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs === 0) {
    return false;
  }

  let timer: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  return activeTaskPromises.size === 0;
}

async function processMessage(
  jid: string,
  rowid: number,
  senderName: string,
  content: string,
  controller: AbortController,
  attachments?: string | null,
  secrets?: string | null,
): Promise<void> {
  const signal = controller.signal;
  const channel = getChannel(jid);
  if (!channel) {
    logger.warn({ jid }, 'Channel disappeared during processing');
    markMessageFailed(rowid);
    return;
  }

  const workerOperationId = beginChannelOperation(
    jid,
    channel.folder,
    channel.storageToken,
    channel.ownershipEpoch,
  );
  if (!workerOperationId) {
    logger.warn({ jid, rowid }, 'Channel generation changed before worker ownership began');
    markMessageFailed(rowid);
    return;
  }

  logger.info({ jid, senderName, len: content.length }, 'Processing message');

  const writeFence = {
    expectedFolder: channel.folder,
    expectedStorageToken: channel.storageToken,
    expectedOwnershipEpoch: channel.ownershipEpoch,
  };
  let workerLeaseValid = true;
  let lastLeaseCheckAt = Date.now();
  const loseWorkerLease = (reason: string): false => {
    if (!workerLeaseValid) return false;
    workerLeaseValid = false;
    controller.abort();
    abortRpcSession(channel.folder);
    logger.warn({ jid, rowid, reason }, 'Worker ownership was fenced');
    return false;
  };
  const renewWorkerLease = (force = false): boolean => {
    if (!workerLeaseValid) return false;
    const now = Date.now();
    // Event stream callbacks can fire per token. A monotonic-enough wall-clock
    // check catches a resumed/suspended worker without writing SQLite per token.
    if (!force && now - lastLeaseCheckAt < 30_000) return true;
    try {
      const owned = workerOperationId
        ? touchChannelOperation(workerOperationId)
        : isChannelGenerationCurrent(
            jid,
            channel.folder,
            channel.storageToken,
            channel.ownershipEpoch,
          );
      if (!owned) return loseWorkerLease('lease missing or generation ended');
      lastLeaseCheckAt = now;
      return true;
    } catch (err: any) {
      return loseWorkerLease(`heartbeat failed: ${err.message}`);
    }
  };

  const operationHeartbeat = workerOperationId
    ? setInterval(() => renewWorkerLease(true), 60_000)
    : undefined;
  operationHeartbeat?.unref?.();
  const typingLoop = createTypingLoop(jid, writeFence, renewWorkerLease);
  let releaseDelivery!: () => void;
  const delivered = new Promise<void>((resolve) => {
    releaseDelivery = resolve;
  });
  let releaseSecrets = (): void => {};

  try {
    const supersedesPrevious = supersededChannels.delete(jid);
    const handoff = supersedesPrevious
      ? '[System handoff: The user interrupted the previous task. Do not resume or continue the previous task. Follow only the latest instruction below. If asked for a screenshot, take it and immediately return it using [[file: /absolute/path/to/screenshot.png]].]\n'
      : '';
    let prompt = `${handoff}[Web user: ${senderName}]\n${content}`;

    logMessage(jid, 'user', content, writeFence);

    const effective = await computeEffectiveChannelSettings(channel, { signal });

    // Settings resolution can finish concurrently with cancellation (notably
    // while the Life defaults probe is closing). Never start a stale turn once
    // ownership of this queued message has been aborted.
    if (!renewWorkerLease(true) || signal.aborted) {
      markMessageFailed(rowid);
      logger.info({ jid, rowid }, 'Message abandoned: shutdown interrupted processing');
      return;
    }

    const targetHarness = harnessForModel(effective.rawModelRef);
    const crossHarnessContext = prepareCrossHarnessHandoff(channel, targetHarness);
    if (crossHarnessContext) prompt = crossHarnessContext + prompt;
    // Login details (🔑): opened now, for this agent only. The prompt carries
    // their variable names; anything that echoes a value is scrubbed on its
    // way to the transcript. An agent new to this session hears of them all.
    const secretHandoff = prepareSecretHandoff(
      channel,
      secrets,
      targetHarness,
      Boolean(crossHarnessContext),
    );
    prompt += secretHandoff.prompt;
    releaseSecrets = secretHandoff.release;

    // Stream pi's intermediate thinking/tool events into the channel live so
    // the user can watch what the agent is doing instead of staring at a
    // typing indicator. Final assistant text still falls through to the
    // outbox/marker path below.
    const streamEvent = getTransport().createEventStreamer(jid, writeFence);
    const onEvent = async (event: unknown): Promise<void> => {
      if (!renewWorkerLease()) return;
      await streamEvent(secretHandoff.scrubs ? redactDeep(event, secretHandoff.redact) : event);
    };

    // Persistent RPC session path (steer-able). Carries both plain text and
    // attachments (inline images + local file references) over Pi's native RPC
    // prompt command, keeping warm sessions and live subagents intact. Only
    // the until-done loop still uses the one-shot `--until-done` CLI path.
    const useRpc = config.rpcSteer && content.indexOf(UNTIL_DONE_MARKER) === -1;

    // agy models are not pi models: the whole turn is delegated to the
    // Antigravity CLI, which owns its own tools and conversation store. It has
    // no RPC/steer mode, so this branch precedes the RPC one.
    const useAgy = isAgyModelRef(effective.rawModelRef);
    const useClaudeTmux = isClaudeTmuxModelRef(effective.rawModelRef);
    // `/pi stop` prefers a live Pi RPC process over the queue AbortController.
    // Retire any stale warm Pi process before Claude starts, or Stop could hit
    // that inactive process while the tmux turn kept running.
    if (useClaudeTmux && config.claudeTmuxEnabled) await closeRpcSession(channel.folder);

    // Attachments and until-done use the one-shot process, which writes the
    // same history files as RPC. Retire an idle warm session first so the next
    // text turn reloads those additions instead of following a stale branch.
    if (!useAgy && !useClaudeTmux && !useRpc) {
      if (rpcSessionHasLiveSubagents(channel.folder))
        throw new Error(
          'Wait for this parent’s subagents before switching to attachment or one-shot execution.',
        );
      await closeRpcSession(channel.folder);
    }

    let lastBackgroundReply: string | undefined;
    const deliverReply = async (reply: string): Promise<boolean> => {
      if (signal.aborted || !renewWorkerLease(true)) return false;
      const text = secretHandoff.redact(reply);
      const { text: outText, files: outFiles, rawText } = parseOutboxMarkers(text);
      const sent = outFiles.length > 0
        ? await getTransport().sendFilesResponse(jid, rawText ?? text, outFiles, writeFence)
        : await getTransport().sendResponse(jid, outText, writeFence);
      if (!sent) return false;
      logMessage(jid, 'assistant', text, writeFence);
      if (jid.startsWith('web:')) {
        commitHarnessTurn(channel, targetHarness, getLastAssistantWebEventRowid(jid));
      }
      return true;
    };

    let result;
    if (useClaudeTmux) {
      result = config.claudeTmuxEnabled
        ? await invokeClaudeTmux(channel.folder, prompt, {
            channelJid: channel.jid,
            isCurrent: () => renewWorkerLease(true),
            turnId: rowid,
            model: effective.rawModelRef,
            thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
            cwd: effective.effectiveCwd,
            signal,
            attachments,
            onEvent,
            onBackgroundReply: async (text) => {
              if (!await deliverReply(text)) throw new Error('Claude background reply could not be delivered');
              lastBackgroundReply = text;
            },
          })
        : {
            ok: false,
            text: '',
            error:
              `Claude Code is disabled on this worker (CLAUDE_TMUX_ENABLED=false). ` +
              `Switch models with /pi model, or enable the Claude tmux bridge in config.env.`,
          };
    } else if (useAgy) {
      result = await invokeAgy(channel.folder, prompt, {
        channelJid: channel.jid,
        isCurrent: () => renewWorkerLease(true),
        model: effective.rawModelRef,
        thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
        cwd: effective.effectiveCwd,
        signal,
        attachments,
        onEvent,
      });
    } else if (useRpc) {
      let rpcPrompt = prompt;
      let rpcImages: RpcImageAttachment[] | undefined;
      if (attachments) {
        const prepared = await preparePiAttachmentsForRpc(channel.folder, prompt, attachments, {
          signal,
        });
        if (!renewWorkerLease(true) || signal.aborted) {
          markMessageFailed(rowid);
          logger.info({ jid, rowid }, 'Message abandoned: shutdown interrupted attachment prep');
          return;
        }
        rpcPrompt = prepared.promptText;
        rpcImages = prepared.images.length > 0 ? prepared.images : undefined;
      }
      try {
        result = await (
          await prepareRpcSession(channel.folder, {
            channelJid: channel.jid,
            channelStorageToken: channel.storageToken,
            channelOwnershipEpoch: channel.ownershipEpoch,
            model: effective.rawModelRef || undefined,
            thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
            cwd: effective.effectiveCwd,
          })
        ).prompt(rpcPrompt, onEvent, delivered, rpcImages);
      } finally {
        // Life folders are archive generations. An idle RPC holding its
        // durable lease would make New Life appear busy after a completed
        // turn, so before response delivery Life either parks (keeps the warm
        // process, releases the lease; LIFE_RPC_RESIDENT) or retires and
        // confirms child exit. Standard sessions intentionally remain warm.
        if (
          channel.kind === 'life' &&
          !rpcSessionHasLiveSubagents(channel.folder) &&
          !rpcSessionIsStreaming(channel.folder) &&
          !(config.lifeRpcResident && parkRpcSession(channel.folder))
        )
          await closeRpcSession(channel.folder);
      }
    } else {
      result = await invokeAgent(channel.folder, prompt, {
        parentOwner: `${channel.storageToken}:${channel.folder}:${channel.ownershipEpoch}`,
        channelJid: channel.jid,
        model: effective.rawModelRef || undefined,
        thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
        cwd: effective.effectiveCwd,
        signal,
        attachments,
        onEvent,
      });
    }

    if (!renewWorkerLease(true)) {
      markMessageFailed(rowid);
      return;
    }

    if (result.aborted) {
      markMessageAborted(rowid);
      logger.info({ jid, rowid }, 'Message processing aborted with session preserved');
      return;
    }

    if (signal.aborted) {
      markMessageFailed(rowid);
      logger.info({ jid, rowid }, 'Message abandoned: shutdown interrupted processing');
      return;
    }

    if (result.ok) {
      // A monitor can terminate without another assistant text record. Do not
      // deliver its already-published last reply a second time.
      const sent = result.text === lastBackgroundReply || await deliverReply(result.text);
      if (!sent) {
        markMessageFailed(rowid);
        logger.warn({ jid }, 'Agent response generated but could not be delivered');
        return;
      }

      sigtermRetries.delete(rowid);
      markMessageDone(rowid);
      logger.info({ jid, responseLen: result.text.length }, 'Message processed');
      return;
    }

    const rawError = result.error ?? '';

    // Exit code 143 = SIGTERM / Exit code 137 = SIGKILL: pi was KILLED, not
    // crashed — by a worker restart/shutdown or an OOM kill (a user-initiated
    // interrupt takes the signal.aborted path above). The request never got an
    // answer, so re-queue it: the same session continues
    // (repairSessionForContinue drops only the aborted turn's partial work) and
    // pi re-runs the original message. Capped so a message that reliably kills
    // pi can't loop forever.
    if (
      /(?:exited (?:with )?code (?:143|137)|\(code (?:143|137)\)|SIGTERM|SIGKILL|oom-kill)/i.test(
        rawError,
      )
    ) {
      const attempts = (sigtermRetries.get(rowid) ?? 0) + 1;
      const isOom = /137|143|oom-kill|SIGKILL/i.test(rawError);
      if (attempts <= MAX_SIGTERM_RETRIES) {
        sigtermRetries.set(rowid, attempts);
        logger.info(
          { jid, rowid, attempts, isOom },
          'Run terminated (SIGTERM/OOM) — resuming original message',
        );
        requeueMessage(rowid);
        return;
      }
      sigtermRetries.delete(rowid);
      logger.warn({ jid, rowid }, 'Run terminated repeatedly — giving up');
      if (getTransport().sendNotice) {
        await getTransport().sendNotice!(
          jid,
          isOom
            ? '⚠️ 系統記憶體不足 (OOM / SIGTERM 終止)。建議將任務拆解或稍後再試。'
            : '⚠️ 任務在完成前多次被系統終止。請嘗試重新發送您的訊息。',
          writeFence,
        );
      }
      markMessageFailed(rowid);
      return;
    }

    let errMsg = `⚠️ Agent error: ${rawError.slice(0, 300) || 'unknown error'}`;
    // "image input is not supported / mmproj" means the current model is
    // text-only. The raw message is opaque to a user, so add a plain hint.
    if (/image input is not supported|mmproj/i.test(rawError)) {
      errMsg +=
        '\n\nℹ️ This model cannot see images. Tap the model icon and switch to a ' +
        'vision-capable one (e.g. Gemini or a GPT model) to send pictures.';
    }
    if (!renewWorkerLease(true)) return;
    await getTransport().sendResponse(jid, errMsg, writeFence);
    markMessageFailed(rowid);
    logger.warn({ jid, error: result.error }, 'Agent returned error');
  } catch (err: any) {
    if (signal.aborted) {
      markMessageFailed(rowid);
      logger.info({ jid, rowid }, 'Message abandoned: shutdown interrupted processing');
      return;
    }

    logger.error({ jid, err: err.message }, 'processMessage failed');
    markMessageFailed(rowid);
    try {
      if (renewWorkerLease(true)) {
        await getTransport().sendResponse(
          jid,
          `⚠️ Internal error: ${err.message?.slice(0, 200)}`,
          writeFence,
        );
      }
    } catch {
      // Nothing else to do here.
    }
  } finally {
    releaseSecrets();
    try {
      // The message row may already be terminal. Keep the persisted generation lease
      // until all stream timers and the busy mirror have been cleared so those
      // final writes cannot land on a replacement web:life generation.
      await typingLoop.stop();
    } finally {
      try {
        if (operationHeartbeat) clearInterval(operationHeartbeat);
        if (workerOperationId) finishChannelOperation(workerOperationId);
      } finally {
        releaseDelivery();
      }
    }
  }
}

function createTypingLoop(
  jid: string,
  writeFence:
    | {
        expectedFolder?: string;
        expectedStorageToken?: string;
        expectedOwnershipEpoch?: number;
      }
    | undefined,
  renewOwnership: (force?: boolean) => boolean,
): { stop: () => Promise<void> } {
  let typingAlive = true;
  let cancelTypingDelay = () => {};

  const loop = (async () => {
    while (typingAlive) {
      if (!renewOwnership()) break;
      await getTransport().setTyping(jid, writeFence);
      if (!typingAlive) break;

      const delay = cancellableSleep(8000);
      cancelTypingDelay = delay.cancel;
      await delay.promise;
      cancelTypingDelay = () => {};
    }
  })();

  return {
    stop: async () => {
      typingAlive = false;
      cancelTypingDelay();
      await loop;
      // Always ask the transport to discard its in-memory stream buffer. The
      // generation fence makes the persisted clear a no-op after rotation.
      renewOwnership(true);
      await getTransport().clearTyping(jid, writeFence);
    },
  };
}

function cancellableSleep(ms: number): { promise: Promise<void>; cancel: () => void } {
  let finished = false;
  let timer: NodeJS.Timeout | undefined;
  let resolvePromise: () => void = () => {};

  const promise = new Promise<void>((resolve) => {
    resolvePromise = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve();
    };

    timer = setTimeout(resolvePromise, ms);
  });

  return {
    promise,
    cancel: resolvePromise,
  };
}
