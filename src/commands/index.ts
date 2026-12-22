/**
 * Command implementations, ported from piscord's Discord slash commands.
 *
 * These are transport-agnostic: each takes a channel + parsed args and returns
 * text. piscord's versions were welded to `ChatInputCommandInteraction` (reply/
 * deferReply/editReply), which is why this is a port rather than a re-export.
 *
 * They run in the WORKER process, not the web server: `/pi status` spawns pi
 * over RPC for token stats, `/pi stop` needs the worker's in-memory
 * AbortController, `/pi new` must not race an in-flight run, and `/gpt-usage`
 * reads the host's pi OAuth credentials. The web server enqueues intents into control_queue
 * and the worker calls these.
 */

import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve as pathResolve } from 'node:path';
import {
  getChannelSessionStatus,
  UNTIL_DONE_MARKER,
  type ChannelSessionStatus,
  type SessionContextUsage,
  type SessionTokenUsage,
} from '../agent/invoke.js';
import {
  clearChannelCwdOverride,
  clearChannelModelOverride,
  clearChannelThinkingOverride,
  addScheduledTask,
  assertChannelHasNoActiveOperations,
  assertChannelHasNoProcessingMessages,
  clearPendingMessages,
  enqueueMessage,
  getChannel,
  getMeta,
  hasActiveChannelMessages,
  isChannelBusy,
  listScheduledTasks,
  noteHarnessSelection,
  removeScheduledTask,
  resetHarnessContext,
  setChannelCwdOverride,
  setChannelModelOverride,
  setChannelThinkingOverride,
  withChannelGenerationMutation,
} from '../db.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import {
  isThinkingLevel,
  listAvailableModels,
  resolveModelReference,
  resolveThinkingForModel,
} from '../agent/model-catalog.js';
import {
  buildThinkingAdjustmentMessage,
  computeEffectiveChannelSettings,
  configuredModelRef,
  getDesiredThinkingLevel,
  type EffectiveChannelSettings,
} from '../agent/channel-settings.js';
import { isChannelProcessing, stopChannelTask } from '../agent/queue.js';
import { closeRpcSession, compactRpcSession, getRpcSessionStats } from '../agent/rpc-session.js';
import { closeClaudeTmuxSession } from '../agent/claude-tmux.js';
import { harnessForModel } from '../agent/harness-handoff.js';
import { computeNextRun, parseLoopIntervalMs } from '../agent/scheduler.js';
import { rotateChannelSessionDir } from '../session/path.js';
import type { RegisteredChannel } from '../types.js';
import { getGptUsageText } from '../gpt-usage.js';
import { getAgyUsageReport } from '../agy-usage.js';
import { getClaudeUsageText, ClaudeUsageError } from '../claude-usage.js';
import { isAgyModelRef, listAgyModels } from '../agent/agy.js';
import { discoverPiExtensionCommands, executePiExtensionCommand } from './extension-runner.js';

export interface CommandResult {
  ok: boolean;
  text: string;
}

export { COMMANDS, type CommandSpec } from './catalog.js';
export { discoverPiExtensionCommands, executePiExtensionCommand } from './extension-runner.js';

function mutateOwnedChannel<T>(channel: RegisteredChannel, mutate: () => T): T {
  return withChannelGenerationMutation(
    channel.jid,
    channel.folder,
    channel.storageToken,
    channel.ownershipEpoch,
    mutate,
  );
}

/**
 * Execute a command for a channel.
 *
 * `command` is the space-joined name from COMMANDS ("pi model"); `args` carries
 * the single argument that command takes, if any.
 */
export async function runCommand(
  channel: RegisteredChannel,
  command: string,
  args: Record<string, string> = {},
  options: { assertOwnership?: () => void } = {},
): Promise<CommandResult> {
  try {
    options.assertOwnership?.();
    let result: CommandResult;
    switch (command) {
      case 'pi status':
        result = await cmdStatus(channel);
        break;
      case 'pi compact':
        result = await cmdCompact(channel, args.instructions);
        break;
      case 'pi model':
        result = await cmdModelSet(channel, args.model ?? '', options.assertOwnership);
        break;
      case 'pi reset-model':
        result = await cmdModelReset(channel, options.assertOwnership);
        break;
      case 'pi thinking':
        result = await cmdThinkingSet(channel, args.level ?? '', options.assertOwnership);
        break;
      case 'pi new':
        result = await cmdNew(channel, args, options.assertOwnership);
        break;
      case 'pi stop':
      case 'until stop':
        result = cmdStop(channel);
        break;
      case 'pi cwd':
        result = cmdCwdSet(channel, args.path ?? '');
        break;
      case 'pi reset-cwd':
        result = cmdCwdReset(channel);
        break;
      case 'pi gpt-usage':
      case 'gpt-usage':
        result = await cmdGptUsage();
        break;
      case 'agy-usage':
        result = await cmdAgyUsage();
        break;
      case 'claude-usage':
        result = await cmdClaudeUsage();
        break;
      case 'until goal':
        result = cmdUntilGoal(channel, args.text ?? '');
        break;
      case 'until status':
        result = cmdUntilStatus(channel);
        break;
      case 'task cron':
        result = cmdTaskCron(channel, args.text ?? '');
        break;
      case 'task list':
        result = cmdTaskList(channel);
        break;
      case 'task delete':
        result = cmdTaskDelete(channel, args.text ?? '');
        break;
      case 'loop':
        result = cmdLoopStart(channel, args.text ?? '');
        break;
      case 'loop list':
        result = cmdLoopList(channel);
        break;
      case 'loop stop':
        result = cmdLoopStop(channel, args.text ?? '');
        break;
      case 'kv status':
      case 'kv save':
      case 'kv restore':
      case 'kv prune':
      case 'kv help':
      case 'kv':
        result = await executePiExtensionCommand(channel, command, args, options.assertOwnership);
        break;
      default: {
        if (isExtensionCommand(command)) {
          result = await executePiExtensionCommand(channel, command, args, options.assertOwnership);
        } else {
          result = { ok: false, text: `Unknown command: ${command}` };
        }
      }
    }
    options.assertOwnership?.();
    return result;
  } catch (err: any) {
    logger.error({ err: err.message, command }, 'Command failed');
    return { ok: false, text: `⚠️ ${err.message}` };
  }
}

function isExtensionCommand(command: string): boolean {
  if (command.startsWith('kv ') || command === 'kv') return true;
  try {
    const raw = getMeta('extension_commands');
    if (raw) {
      const extList = JSON.parse(raw);
      if (
        Array.isArray(extList) &&
        extList.some((c: any) => c.name === command || command.startsWith(`${c.name} `))
      ) {
        return true;
      }
    }
  } catch {
    // Ignore DB parse error
  }
  return false;
}

// ── session lifecycle ──

async function cmdNew(
  channel: RegisteredChannel,
  args: Record<string, string> = {},
  assertOwnership?: () => void,
): Promise<CommandResult> {
  // Rotating the session directory under a live run would strand the pi
  // subprocess writing into an archived path, so refuse rather than corrupt it.
  if (isChannelProcessing(channel.jid)) {
    return {
      ok: false,
      text: 'This session is currently processing a message. Stop it or wait, then run `/pi new` again.',
    };
  }

  // The `pi new` auto-issued when a session is created must NOT clear the
  // queue. A brand-new session has nothing legitimate to discard, and a message
  // sent in the moments before the control loop picks it up would be silently
  // deleted — the user sees their message vanish with no reply and no error.
  // An explicit /pi new still clears, which is the point of it.
  // Retire the warm RPC process BEFORE moving the directory out from under it.
  // It holds `--session-dir` plus an already-resolved session file; leaving it
  // alive across the rename makes the next prompt fail with ENOENT on a .jsonl
  // that now lives in the archive. The next message simply spawns a fresh one.
  const closedRpc = await closeRpcSession(channel.folder);
  assertOwnership?.();
  if (isChannelProcessing(channel.jid)) {
    return {
      ok: false,
      text: 'This session started processing a message while the reset was waiting. Try again after it finishes.',
    };
  }
  const { cleared, archivedSession, closedClaudeTmux } = mutateOwnedChannel(channel, () => {
    // This DB check closes the same race against another worker process. The
    // surrounding IMMEDIATE transaction prevents a new claim until rotation
    // and pending-queue cleanup finish synchronously.
    assertChannelHasNoProcessingMessages(channel.jid);
    assertChannelHasNoActiveOperations(channel.jid);
    resetHarnessContext(
      getChannel(channel.jid)!,
      harnessForModel(configuredModelRef(channel)),
    );
    // Kill only after ownership and cross-worker activity checks, while the
    // transaction prevents another worker from claiming the next Claude turn.
    const closedClaudeTmux = closeClaudeTmuxSession(channel.folder);
    return {
      closedClaudeTmux,
      cleared:
        args.keepQueue === 'true'
          ? 0
          : clearPendingMessages(
              channel.jid,
              channel.folder,
              channel.storageToken,
              channel.ownershipEpoch,
            ),
      archivedSession: rotateChannelSessionDir(channel.folder),
    };
  });

  logger.info(
    {
      jid: channel.jid,
      cleared,
      archived: Boolean(archivedSession),
      closedRpc,
      closedClaudeTmux,
    },
    'Channel session reset',
  );

  const notes = ['Started a fresh pi session.'];
  if (cleared > 0) {
    notes.push(`Cleared ${cleared} queued ${cleared === 1 ? 'message' : 'messages'}.`);
  }
  if (archivedSession) {
    notes.push('Archived the previous session on disk.');
  }

  return { ok: true, text: notes.join(' ') };
}

function cmdStop(channel: RegisteredChannel): CommandResult {
  const result = stopChannelTask(channel.jid);

  if (!result.aborted && result.cleared === 0) {
    return { ok: true, text: 'No active task or queued messages in this session.' };
  }

  const notes: string[] = [];
  if (result.aborted) notes.push('Aborted the current task.');
  if (result.cleared > 0) {
    notes.push(
      `Cleared ${result.cleared} queued ${result.cleared === 1 ? 'message' : 'messages'}.`,
    );
  }

  return { ok: true, text: notes.join(' ') };
}

// ── until-done ──

function cmdUntilGoal(channel: RegisteredChannel, goalRaw: string): CommandResult {
  const goal = goalRaw.trim();
  if (!goal) return { ok: false, text: 'Please provide a goal.' };

  enqueueMessage({
    channelJid: channel.jid,
    sender: 'web',
    senderName: 'web',
    content: `${UNTIL_DONE_MARKER}${goal}`,
    timestamp: new Date().toISOString(),
    expectedFolder: channel.folder,
    expectedStorageToken: channel.storageToken,
    expectedOwnershipEpoch: channel.ownershipEpoch,
  });

  return {
    ok: true,
    text: `🎯 Started an until-done goal:\n> ${goal}\n\npi will work autonomously and report back when it's done and verified. Use \`/until stop\` to abort.`,
  };
}

function cmdUntilStatus(channel: RegisteredChannel): CommandResult {
  enqueueMessage({
    channelJid: channel.jid,
    sender: 'web',
    senderName: 'web',
    content:
      'Report the current pi-until-done goal status: the goal, which tasks are done vs. remaining, ' +
      'and the latest verifyCommand result. If there is no active goal, say so briefly.',
    timestamp: new Date().toISOString(),
    expectedFolder: channel.folder,
    expectedStorageToken: channel.storageToken,
    expectedOwnershipEpoch: channel.ownershipEpoch,
  });

  return { ok: true, text: '📊 Asked pi to report the current until-done status.' };
}

// ── scheduled agent prompts ──

function cmdTaskCron(channel: RegisteredChannel, raw: string): CommandResult {
  const parts = raw.split('|').map((part) => part.trim());
  if (parts.length < 3 || !parts[0] || !parts[1] || !parts.slice(2).join('|').trim()) {
    return {
      ok: false,
      text: 'Usage: `/task cron name | minute hour day month weekday | prompt`',
    };
  }

  const [name, schedule] = parts;
  const prompt = parts.slice(2).join('|').trim();
  const nextRunAt = computeNextRun(schedule, 'recurring');
  if (!nextRunAt) {
    return { ok: false, text: `Invalid cron schedule: ${schedule}` };
  }

  const id = mutateOwnedChannel(channel, () =>
    addScheduledTask({
      name,
      type: 'recurring',
      schedule,
      channelJid: channel.jid,
      prompt,
      createdBy: 'web',
      nextRunAt,
    }),
  );

  return {
    ok: true,
    text: `⏰ Scheduled task #${id} (${name}). Next run: ${nextRunAt}`,
  };
}

function cmdTaskList(channel: RegisteredChannel): CommandResult {
  const tasks = listScheduledTasks().filter((task) => task.channel_jid === channel.jid);
  if (tasks.length === 0) return { ok: true, text: 'No scheduled tasks for this session.' };

  const lines = tasks.map(
    (task) =>
      `#${task.id} ${task.enabled ? 'enabled' : 'disabled'} — ${task.name} — ` +
      `${task.schedule} — next: ${task.next_run_at ?? 'none'}`,
  );
  return { ok: true, text: lines.join('\n') };
}

function cmdTaskDelete(channel: RegisteredChannel, raw: string): CommandResult {
  const id = Number.parseInt(raw.trim().replace(/^#/, ''), 10);
  if (!Number.isSafeInteger(id) || id < 1) {
    return { ok: false, text: 'Usage: `/task delete <id>`' };
  }
  const owned = listScheduledTasks().find((t) => t.id === id && t.channel_jid === channel.jid);
  if (!owned) {
    return { ok: false, text: `Scheduled task #${id} was not found in this session.` };
  }
  mutateOwnedChannel(channel, () => removeScheduledTask(id));
  return { ok: true, text: `🗑️ Deleted scheduled task #${id} (${owned.name}).` };
}

function cmdLoopStart(channel: RegisteredChannel, raw: string): CommandResult {
  const trimmed = raw.trim();
  let name = '';
  let intervalSpec = '';
  let prompt = '';
  if (trimmed.includes('|')) {
    const parts = trimmed.split('|').map((p) => p.trim());
    if (parts.length >= 3 && parseLoopIntervalMs(parts[1]) !== null) {
      name = parts[0];
      intervalSpec = parts[1].toLowerCase().replace(/^every:/, '');
      prompt = parts.slice(2).join(' | ').trim();
    } else if (parts.length >= 2 && parseLoopIntervalMs(parts[0]) !== null) {
      intervalSpec = parts[0].toLowerCase().replace(/^every:/, '');
      prompt = parts.slice(1).join(' | ').trim();
    }
  } else {
    const match = /^(\d+[mhd])\s+([\s\S]+)$/i.exec(trimmed);
    if (match) {
      intervalSpec = match[1].toLowerCase();
      prompt = match[2].trim();
    }
  }
  if (!intervalSpec || !prompt || parseLoopIntervalMs(intervalSpec) === null) {
    return {
      ok: false,
      text: 'Usage: `/loop <interval> <prompt>` (e.g. `/loop 5m check status`) or `/loop name | 5m | prompt`. Supported units: m, h, d.',
    };
  }
  const schedule = `every:${intervalSpec}`;
  const nextRunAt = computeNextRun(schedule, 'recurring');
  if (!nextRunAt) {
    return { ok: false, text: `Invalid loop interval: ${intervalSpec}` };
  }
  const label = name || `loop (${intervalSpec})`;
  const { id, startedNow } = mutateOwnedChannel(channel, () => {
    const taskId = addScheduledTask({
      name: label,
      type: 'recurring',
      schedule,
      channelJid: channel.jid,
      prompt,
      createdBy: 'web',
      nextRunAt,
    });
    const busy = isChannelBusy(channel.jid) || hasActiveChannelMessages(channel.jid);
    if (!busy) {
      enqueueMessage({
        channelJid: channel.jid,
        sender: 'scheduler',
        senderName: 'Loop',
        content: prompt,
        timestamp: new Date().toISOString(),
        expectedFolder: channel.folder,
        expectedStorageToken: channel.storageToken,
        expectedOwnershipEpoch: channel.ownershipEpoch,
      });
    }
    return { id: taskId, startedNow: !busy };
  });
  return {
    ok: true,
    text:
      `🔁 Loop #${id} (${label}, every ${intervalSpec}) enabled — skips ticks while a task is already running.\n` +
      (startedNow
        ? 'Started first run immediately.'
        : 'Session is currently busy; will start when idle on the next tick.') +
      ` Next check: ${nextRunAt}`,
  };
}

function cmdLoopList(channel: RegisteredChannel): CommandResult {
  const loops = listScheduledTasks().filter(
    (task) => task.channel_jid === channel.jid && task.schedule.startsWith('every:'),
  );
  if (loops.length === 0) return { ok: true, text: 'No active loops for this session.' };
  const lines = loops.map(
    (task) =>
      `#${task.id} ${task.enabled ? 'enabled' : 'disabled'} — ${task.name} — ` +
      `${task.schedule} — next: ${task.next_run_at ?? 'none'}`,
  );
  return { ok: true, text: lines.join('\n') };
}

function cmdLoopStop(channel: RegisteredChannel, raw: string): CommandResult {
  const trimmed = raw.trim().replace(/^#/, '');
  const loops = listScheduledTasks().filter(
    (task) => task.channel_jid === channel.jid && task.schedule.startsWith('every:'),
  );
  if (trimmed) {
    const id = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(id) || id < 1) {
      return { ok: false, text: 'Usage: `/loop stop [id]`' };
    }
    const target = loops.find((t) => t.id === id);
    if (!target) return { ok: false, text: `Loop #${id} was not found in this session.` };
    mutateOwnedChannel(channel, () => removeScheduledTask(id));
    return { ok: true, text: `⏹️ Stopped loop #${id} (${target.name}).` };
  }
  if (loops.length === 0) return { ok: true, text: 'No active loops to stop in this session.' };
  mutateOwnedChannel(channel, () => {
    for (const loop of loops) removeScheduledTask(loop.id);
  });
  return { ok: true, text: `⏹️ Stopped ${loops.length} loop(s) in this session.` };
}

// ── model / thinking / cwd ──

async function cmdModelSet(
  channel: RegisteredChannel,
  selectedRef: string,
  assertOwnership?: () => void,
): Promise<CommandResult> {
  if (!selectedRef.trim()) return { ok: false, text: 'Please choose a model.' };

  assertOwnership?.();
  let models = listAvailableModels();
  let selectedModel = resolveModelReference(selectedRef, models);

  if (!selectedModel && isAgyModelRef(selectedRef) && config.agyEnabled) {
    await listAgyModels({ forceRefresh: true }).catch(() => []);
    models = listAvailableModels();
    selectedModel = resolveModelReference(selectedRef, models);
  }

  if (!selectedModel) {
    return { ok: false, text: `Model is no longer available: ${selectedRef}` };
  }

  assertOwnership?.();

  noteHarnessSelection(channel, harnessForModel(configuredModelRef(channel)));
  const thinkingResolution = mutateOwnedChannel(channel, () => {
    setChannelModelOverride(channel.jid, selectedModel.ref);
    const updated = getChannel(channel.jid)!;
    const desiredThinking = getDesiredThinkingLevel(updated);
    const resolvedThinking = resolveThinkingForModel(selectedModel, desiredThinking);

    // Only persist the clamped value if the channel already had an explicit override.
    if (updated.thinkingOverride) {
      setChannelThinkingOverride(updated.jid, resolvedThinking.effective);
    }
    return resolvedThinking;
  });

  const notes = [`Model set to ${selectedModel.ref}.`];
  if (thinkingResolution.adjusted) {
    notes.push(
      buildThinkingAdjustmentMessage(
        thinkingResolution.requested,
        thinkingResolution.effective,
        selectedModel,
      ),
    );
  }

  return { ok: true, text: notes.join('\n') };
}

async function cmdModelReset(
  channel: RegisteredChannel,
  assertOwnership?: () => void,
): Promise<CommandResult> {
  const effective = await computeEffectiveChannelSettings(
    { ...channel, modelOverride: '' },
    { forceRefresh: true },
  );
  assertOwnership?.();
  const notes = ['Model reset to the gateway default.'];

  noteHarnessSelection(channel, harnessForModel(configuredModelRef(channel)));
  mutateOwnedChannel(channel, () => {
    clearChannelModelOverride(channel.jid);
    const updated = getChannel(channel.jid)!;
    if (updated.thinkingOverride && effective.thinkingAdjusted) {
      setChannelThinkingOverride(updated.jid, effective.effectiveThinking);
    }
  });

  if (effective.thinkingAdjusted) {
    const currentThinking = effective.hasManagedThinking
      ? effective.effectiveThinking
      : '(pi runtime default)';
    notes.push(
      `Current effective thinking is ${currentThinking}. ${effective.thinkingAdjustmentMessage}`,
    );
  }

  return { ok: true, text: notes.join('\n') };
}

async function cmdThinkingSet(
  channel: RegisteredChannel,
  rawLevel: string,
  assertOwnership?: () => void,
): Promise<CommandResult> {
  if (!isThinkingLevel(rawLevel)) {
    return { ok: false, text: `Invalid thinking level: ${rawLevel}` };
  }

  const effective = await computeEffectiveChannelSettings(channel, { forceRefresh: true });
  const resolution = resolveThinkingForModel(effective.modelInfo, rawLevel);

  assertOwnership?.();
  mutateOwnedChannel(channel, () => setChannelThinkingOverride(channel.jid, resolution.effective));

  const notes = [`Thinking level set to ${resolution.effective}.`];
  if (resolution.adjusted) {
    notes.push(
      buildThinkingAdjustmentMessage(
        resolution.requested,
        resolution.effective,
        effective.modelInfo,
      ),
    );
  }

  return { ok: true, text: notes.join('\n') };
}

function cmdCwdSet(channel: RegisteredChannel, selectedPath: string): CommandResult {
  const raw = selectedPath.trim();
  if (!raw) return { ok: false, text: 'Please provide a path.' };

  let resolvedPath: string;
  if (raw === '~') {
    resolvedPath = homedir();
  } else if (raw.startsWith('~/')) {
    resolvedPath = pathResolve(homedir(), raw.slice(2));
  } else {
    resolvedPath = pathResolve(raw);
  }

  let pathExists = false;
  try {
    pathExists = existsSync(resolvedPath) && statSync(resolvedPath).isDirectory();
  } catch {
    // treated as "does not exist" below
  }

  mutateOwnedChannel(channel, () => setChannelCwdOverride(channel.jid, resolvedPath));

  const notes = [`Working directory set to ${resolvedPath}.`];
  if (!pathExists) {
    notes.push('⚠️ That path does not currently exist (or is not a directory) on the host.');
  }

  return { ok: true, text: notes.join('\n') };
}

function cmdCwdReset(channel: RegisteredChannel): CommandResult {
  mutateOwnedChannel(channel, () => clearChannelCwdOverride(channel.jid));
  return { ok: true, text: 'Working directory reset to the gateway default.' };
}

export function cmdThinkingReset(channel: RegisteredChannel): CommandResult {
  mutateOwnedChannel(channel, () => clearChannelThinkingOverride(channel.jid));
  return { ok: true, text: 'Thinking level reset to the gateway default.' };
}

// ── status / compaction ──

async function cmdCompact(
  channel: RegisteredChannel,
  customInstructions?: string,
): Promise<CommandResult> {
  let result;
  try {
    result = await compactRpcSession(channel.folder, customInstructions?.trim() || undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === 'Nothing to compact (session too small)') {
      return { ok: true, text: 'Nothing to compact (session too small).' };
    }
    throw error;
  }
  if (!result) {
    return {
      ok: false,
      text: 'No active Pi session is available to compact. Send a message first, then try again.',
    };
  }

  const before = Number(result.tokensBefore);
  const after = Number(result.estimatedTokensAfter);
  if (Number.isFinite(before) && Number.isFinite(after)) {
    return {
      ok: true,
      text: `Compacted context: ${formatNumber(before)} → approximately ${formatNumber(after)} tokens.`,
    };
  }
  return { ok: true, text: 'Compacted the current conversation context.' };
}

async function cmdStatus(channel: RegisteredChannel): Promise<CommandResult> {
  const effective = await computeEffectiveChannelSettings(channel);
  let sessionStatus = await getChannelSessionStatus(channel.folder, effective.effectiveCwd);
  try {
    const liveStats = await getRpcSessionStats(channel.folder);
    if (liveStats) {
      sessionStatus = {
        ...sessionStatus,
        tokens: liveStats.tokens ?? sessionStatus.tokens,
        contextUsage: liveStats.contextUsage ?? sessionStatus.contextUsage,
        statsSource: 'rpc',
      };
    }
  } catch (error) {
    logger.warn({ err: String(error), folder: channel.folder }, 'Failed to query warm RPC stats');
  }
  return { ok: true, text: buildStatusMessage(effective, sessionStatus) };
}

async function cmdAgyUsage(): Promise<CommandResult> {
  // getAgyUsageReport never throws; it renders its own failure text so a missing
  // or expired agy login reads as an explanation rather than a stack trace.
  const output = await getAgyUsageReport();
  return { ok: true, text: '```text\n' + output.trim() + '\n```' };
}

async function cmdClaudeUsage(): Promise<CommandResult> {
  try {
    return { ok: true, text: '```text\n' + (await getClaudeUsageText()) + '\n```' };
  } catch (error) {
    return {
      ok: false,
      text:
        error instanceof ClaudeUsageError ? error.message : '無法取得 Claude usage，請稍後再試。',
    };
  }
}

async function cmdGptUsage(): Promise<CommandResult> {
  try {
    const output = await getGptUsageText();
    return { ok: true, text: '```text\n' + output.trim() + '\n```' };
  } catch (err: any) {
    logger.error({ err: err.message }, 'Failed to check gpt-usage');
    return { ok: false, text: `⚠️ Failed to get GPT usage status: ${err.message}` };
  }
}

function buildStatusMessage(
  effective: EffectiveChannelSettings,
  sessionStatus: ChannelSessionStatus,
): string {
  const rows: Array<[string, string]> = [
    ['Model', formatModelValue(effective)],
    ['Thinking', formatThinkingValue(effective)],
    ['Working dir', formatWorkingDirValue(effective)],
  ];

  if (effective.thinkingAdjusted) {
    rows.push(['Fallback', formatThinkingFallback(effective)]);
  }

  rows.push(
    ['Reasoning', effective.modelInfo ? (effective.modelInfo.reasoning ? 'yes' : 'no') : 'unknown'],
    [
      'Session',
      sessionStatus.createdAt ? formatSessionCreatedAt(sessionStatus.createdAt) : 'not started',
    ],
    ['Tokens', formatTokenUsage(sessionStatus.tokens, sessionStatus.statsSource)],
    ['Context', formatContextUsage(sessionStatus.contextUsage)],
  );

  return '```text\n' + formatTwoColumnRows(rows) + '\n```';
}

function formatModelValue(effective: EffectiveChannelSettings): string {
  if (effective.modelSource === 'pi runtime default') return 'pi runtime default';
  return `${effective.displayModel} (${formatSettingSource(effective.modelSource)})`;
}

function formatThinkingValue(effective: EffectiveChannelSettings): string {
  if (!effective.hasManagedThinking || effective.thinkingSource === 'pi runtime default') {
    return 'pi runtime default';
  }
  return `${effective.effectiveThinking} (${formatSettingSource(effective.thinkingSource)})`;
}

function formatThinkingFallback(effective: EffectiveChannelSettings): string {
  if (
    effective.modelInfo &&
    !effective.modelInfo.reasoning &&
    effective.requestedThinking !== 'off'
  ) {
    return `${effective.requestedThinking} -> off (no reasoning)`;
  }
  if (effective.requestedThinking === 'xhigh' && effective.effectiveThinking === 'high') {
    return 'xhigh -> high (unsupported)';
  }
  return `${effective.requestedThinking} -> ${effective.effectiveThinking}`;
}

function formatWorkingDirValue(effective: EffectiveChannelSettings): string {
  return `${effective.effectiveCwd} (${effective.cwdSource === 'override' ? 'session' : 'gateway'})`;
}

function formatSettingSource(source: EffectiveChannelSettings['modelSource']): string {
  switch (source) {
    case 'override':
      return 'session';
    case 'default':
      return 'gateway';
    case 'pi runtime default':
      return 'pi';
  }
}

function formatSessionCreatedAt(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, ' UTC');
}

function formatTokenUsage(
  tokens: SessionTokenUsage | undefined,
  statsSource: ChannelSessionStatus['statsSource'],
): string {
  if (!tokens) return statsSource === 'none' ? '0 total' : '?';

  const cache = tokens.cacheRead + tokens.cacheWrite;
  const details = [`${formatNumber(tokens.input)} in`, `${formatNumber(tokens.output)} out`];
  if (cache > 0) details.push(`${formatNumber(cache)} cache`);

  const showDetails = tokens.input > 0 || tokens.output > 0 || cache > 0;
  return `${formatNumber(tokens.total)} total${showDetails ? ` (${details.join(' / ')})` : ''}`;
}

function formatContextUsage(contextUsage: SessionContextUsage | undefined): string {
  if (!contextUsage) return '?';
  const tokens = contextUsage.tokens == null ? '?' : formatNumber(contextUsage.tokens);
  const window =
    contextUsage.contextWindow == null ? '?' : formatNumber(contextUsage.contextWindow);
  const percent = contextUsage.percent == null ? '?' : `${formatPercent(contextUsage.percent)}%`;
  return `${tokens} / ${window} (${percent})`;
}

function formatTwoColumnRows(rows: Array<[string, string]>): string {
  const width = rows.reduce((max, [label]) => Math.max(max, label.length), 0);
  return rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`).join('\n');
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-US').format(value);
}

function formatPercent(value: number): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(value);
}
