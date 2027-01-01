/**
 * Persistent pi RPC sessions (one long-lived `pi --mode rpc` child per channel).
 *
 * The one-shot print path (invoke.ts) spawns a fresh `pi -p` per message and
 * can only "interrupt" by killing the process. RPC mode instead keeps the agent
 * alive and speaks a JSONL protocol on stdin/stdout, which lets a message that
 * arrives mid-turn be **steered** into the running turn (redirect the agent
 * in-flight) instead of stopping it.
 *
 * Protocol (verified against @earendil-works/pi-coding-agent):
 *   stdin  : {type:"prompt"|"steer"|"abort", message?, id?}\n
 *   stdout : AgentSessionEvent objects (same shape as `--mode json`), plus
 *            {type:"response",command,success}, {type:"extension_ui_request",…}
 *   turn lifecycle: agent_start → turn_start → message_* → turn_end → agent_end
 *
 * Events are the *same* objects the print path emits, so the existing
 * createEventStreamer and final-text extraction are reused verbatim.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { publishParent } from '../session/parent-publication.js';
import { getTransport, type ChannelWriteFence } from '../transport/index.js';
import { parseOutboxMarkers } from './outbox.js';
import { config } from '../config.js';
import {
  beginChannelOperation,
  finishChannelOperation,
  getChannel,
  isChannelGenerationCurrent,
  touchChannelOperation,
} from '../db.js';
import { logger } from '../logger.js';
import { repairSessionForContinue, resolveChannelSessionDir } from '../session/path.js';
import { formatStreamError, resolvePiSpawn, type RpcImageAttachment } from './invoke.js';
import { piDefaultModelRef } from './pi-default-model.js';
import { piLifeMemorySpawn } from './life-memory.js';
import { piReplyFormatSpawn } from './reply-format.js';
import { piSecretSpawn } from './secret-handoff.js';
import type { AgentResult } from '../types.js';

export interface RpcSessionOpts {
  channelJid?: string;
  channelStorageToken?: string;
  channelOwnershipEpoch?: number;
  model?: string;
  thinking?: string;
  cwd?: string;
}

interface PendingRpcRequest {
  resolve: (response: any) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
}

/** A blocking extension confirm() the web user answers with a chat reply. */
interface PendingConfirm {
  id: string;
  title: string;
  timer?: NodeJS.Timeout;
}

interface PendingTurn {
  proc?: ChildProcess;
  onEvent?: (event: any) => void | Promise<void>;
  inAssistant: boolean;
  currentAssistantText: string;
  lastAssistantText: string;
  /** Displayed extension messages (receipts/previews); reply fallback when no assistant text. */
  displayedText: string;
  agentStarted: boolean;
  lastError: string;
  userPromptPersisted: boolean;
  abortRequested: boolean;
  abortSent: boolean;
  aborted: boolean;
  resolve: (result: AgentResult) => void;
}

class RpcSession {
  private proc?: ChildProcess;
  private stdoutBuf = '';
  private streaming = false;
  private pending?: PendingTurn;
  private idleTimer?: NodeJS.Timeout;
  private ownershipTimer?: NodeJS.Timeout;
  private ownershipOperationId?: string;
  private procExit?: Promise<void>;
  private resolveProcExit?: () => void;
  private closingPromise?: Promise<void>;
  private killTimer?: NodeJS.Timeout;
  private startBarrier?: Promise<void>;
  private closed = false;
  private subagentsLive = false;
  private asyncBashLive = false;
  private compacting = false;
  private retireRequested = false;
  /**
   * Life keeps its process between turns but must not block New Life while
   * idle: a parked session holds no durable lease, only watches that its
   * channel generation is still current, and leases again before any work.
   */
  private parked = false;
  private parkWatchTimer?: NodeJS.Timeout;
  private ready?: Promise<void>;
  private resolveReady?: () => void;
  private publication?: ReturnType<typeof publishParent>;
  private autonomousActive = false;
  private autonomousText = '';
  private autonomousStream?: (event: unknown) => Promise<void>;
  private autonomousDrain = Promise.resolve();
  private queueDelivery = Promise.resolve();
  private requestSequence = 0;
  private readonly pendingRequests = new Map<string, PendingRpcRequest>();
  private readonly btwRequests = new Map<string, PendingRpcRequest>();
  /** Questions whose side answer is still running, so a snapshot can show them. */
  private readonly btwPendingSends = new Map<string, string>();
  private pendingConfirm?: PendingConfirm;

  constructor(
    private readonly folder: string,
    private opts: RpcSessionOpts,
    startBarrier?: Promise<void>,
  ) {
    this.startBarrier = startBarrier;
  }

  get isStreaming(): boolean {
    // A prompt is active as soon as it has been written, before agent_start.
    return this.streaming || Boolean(this.pending) || this.autonomousActive;
  }

  get isAlive(): boolean {
    return Boolean(this.proc && this.proc.exitCode === null && this.proc.signalCode === null);
  }

  get hasLiveSubagents(): boolean {
    return this.subagentsLive || this.asyncBashLive;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isParked(): boolean {
    return this.parked && this.isAlive;
  }

  get isCompacting(): boolean {
    return this.compacting;
  }

  private isLife(): boolean {
    return Boolean(this.opts.channelJid && getChannel(this.opts.channelJid)?.kind === 'life');
  }

  /** The folder generation this process was started for still owns its channel. */
  private generationCurrent(): boolean {
    if (!this.opts.channelJid) return true;
    try {
      return isChannelGenerationCurrent(
        this.opts.channelJid,
        this.folder,
        this.opts.channelStorageToken,
        this.opts.channelOwnershipEpoch,
      );
    } catch {
      return false;
    }
  }

  /** Reusable as is: leased and current, or parked and its generation still current. */
  stillOwned(): boolean {
    return this.parked ? this.generationCurrent() : this.renewOwnership();
  }

  /**
   * Life: keep the warm process but release the archive-blocking lease. Only
   * a settled parent parks: no turn, compaction, live child or open request.
   */
  park(): boolean {
    if (
      this.parked ||
      this.closed ||
      this.retireRequested ||
      !this.isAlive ||
      !this.opts.channelJid ||
      this.isStreaming ||
      this.compacting ||
      this.hasLiveSubagents ||
      this.pendingRequests.size > 0 ||
      this.btwRequests.size > 0 ||
      this.pendingConfirm
    )
      return false;
    this.releaseOwnership();
    this.parked = true;
    this.parkWatchTimer = setInterval(() => {
      if (!this.parked || this.generationCurrent()) return;
      logger.info(
        { folder: this.folder, jid: this.opts.channelJid },
        'Parked RPC session no longer owns its channel — shutting down',
      );
      this.retireAndForget();
    }, 1000);
    this.parkWatchTimer.unref?.();
    logger.info({ folder: this.folder }, 'Parked idle RPC session (warm, lease released)');
    this.armIdleTimer();
    return true;
  }

  /** Lease again before a parked process does anything. False = no longer ours. */
  private unpark(): boolean {
    if (!this.parked) return true;
    this.clearParkWatch();
    this.parked = false;
    try {
      this.acquireOwnership();
    } catch {
      return false;
    }
    // Whatever leased it (a prompt clears this at once) hands it back to the
    // ordinary Life grace, which parks it again when the work settles.
    this.armIdleTimer();
    return true;
  }

  private clearParkWatch(): void {
    if (this.parkWatchTimer) {
      clearInterval(this.parkWatchTimer);
      this.parkWatchTimer = undefined;
    }
  }

  private retireAndForget(): void {
    void retireSession(this).then(() => {
      if (sessions.get(keyFor(this.folder)) === this) sessions.delete(keyFor(this.folder));
    });
  }

  /**
   * Start the process ahead of its first prompt. Once Pi answers, Life parks
   * it; a standard session keeps its lease and the ordinary idle timeout.
   */
  async warm(timeoutMs = 30_000): Promise<void> {
    await this.ensureProc();
    let timer: NodeJS.Timeout | undefined;
    const answered = await Promise.race([
      (this.ready ?? Promise.resolve()).then(() => true),
      new Promise<boolean>((done) => {
        timer = setTimeout(() => done(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!this.isAlive) throw new Error('Pi RPC process exited while starting');
    if (!answered) {
      // A prompt that arrived meanwhile keeps the process; otherwise do not
      // leave a Pi that never answered waiting for the next message.
      if (!this.pending) this.retireAndForget();
      throw new Error('Pi RPC process did not answer while starting');
    }
    // A prompt that arrived meanwhile owns the process now.
    if (this.pending || this.isStreaming) return;
    if (this.isLife()) this.park();
    else this.armIdleTimer();
  }

  matchesOptions(opts: RpcSessionOpts): boolean {
    return (
      this.matchesOwnership(opts) &&
      this.opts.model === opts.model &&
      this.opts.thinking === opts.thinking
    );
  }

  matchesOwnership(opts: RpcSessionOpts): boolean {
    return (
      this.opts.channelJid === opts.channelJid &&
      this.opts.channelStorageToken === opts.channelStorageToken &&
      this.opts.channelOwnershipEpoch === opts.channelOwnershipEpoch &&
      this.opts.cwd === opts.cwd
    );
  }

  /** Reconfigure only the parent in-place; children keep their own processes. */
  async updateLiveSettings(opts: RpcSessionOpts): Promise<void> {
    if (
      !this.isAlive ||
      !this.hasLiveSubagents ||
      !this.matchesOwnership(opts) ||
      this.isStreaming ||
      !opts.model ||
      (this.opts.thinking && !opts.thinking)
    )
      throw new Error('Wait for this parent’s subagents before changing its RPC settings.');
    const modelChanged = this.opts.model !== opts.model;
    if (modelChanged) {
      const slash = opts.model.indexOf('/');
      if (slash < 1 || slash === opts.model.length - 1)
        throw new Error('Invalid Pi model reference');
      const response = await this.request(
        {
          type: 'set_model',
          provider: opts.model.slice(0, slash),
          modelId: opts.model.slice(slash + 1),
        },
        15_000,
      );
      if (!response.success) throw new Error(response.error || 'Pi could not switch model');
      this.opts = { ...this.opts, model: opts.model };
    }
    if (opts.thinking && (modelChanged || this.opts.thinking !== opts.thinking)) {
      const response = await this.request(
        { type: 'set_thinking_level', level: opts.thinking },
        15_000,
      );
      if (!response.success)
        throw new Error(response.error || 'Pi could not switch thinking level');
      this.opts = { ...this.opts, thinking: opts.thinking };
    }
  }

  private acquireOwnership(): void {
    if (!this.opts.channelJid || this.ownershipOperationId) return;
    const operationId = beginChannelOperation(
      this.opts.channelJid,
      this.folder,
      this.opts.channelStorageToken,
      this.opts.channelOwnershipEpoch,
    );
    if (!operationId) {
      throw new Error('RPC session channel ownership changed before process start');
    }
    this.ownershipOperationId = operationId;
    this.ownershipTimer = setInterval(() => {
      if (this.renewOwnership()) return;
      logger.warn(
        { folder: this.folder, jid: this.opts.channelJid },
        'RPC session lost durable channel ownership — shutting down',
      );
      void retireSession(this).then(() => {
        if (sessions.get(keyFor(this.folder)) === this) {
          sessions.delete(keyFor(this.folder));
        }
      });
    }, 1000);
    this.ownershipTimer.unref?.();
  }

  /** The durable lease this process holds right now, if any. */
  get leaseId(): string | undefined {
    return this.ownershipOperationId;
  }

  /** Revalidate before every reuse, not only on the heartbeat timer. */
  renewOwnership(): boolean {
    if (!this.opts.channelJid) return true;
    if (!this.ownershipOperationId) return false;
    try {
      return touchChannelOperation(this.ownershipOperationId);
    } catch {
      return false;
    }
  }

  private releaseOwnership(): void {
    if (this.ownershipTimer) {
      clearInterval(this.ownershipTimer);
      this.ownershipTimer = undefined;
    }
    const operationId = this.ownershipOperationId;
    this.ownershipOperationId = undefined;
    if (!operationId) return;
    try {
      finishChannelOperation(operationId);
    } catch {
      // DB shutdown or a purge fence may already have removed the lease.
    }
  }

  private async ensureProc(): Promise<void> {
    if (this.closed) throw new Error('RPC session closed before process start');
    if (this.startBarrier) {
      const barrier = this.startBarrier;
      this.startBarrier = undefined;
      await barrier;
    }
    if (this.closingPromise) await this.closingPromise;
    if (this.closed) throw new Error('RPC session closed before process start');
    if (this.isAlive) {
      if (this.parked ? this.unpark() : this.renewOwnership()) return;
      await retireSession(this);
      throw new Error('RPC session channel ownership changed before reuse');
    }
    this.acquireOwnership();
    try {
      const dir = resolveChannelSessionDir(this.folder);
      mkdirSync(dir, { recursive: true });
      // Heal a session left non-continuable by an interrupted run (see
      // repairSessionForContinue). No pi is writing this folder at spawn time.
      repairSessionForContinue(this.folder);
      if (this.opts.channelStorageToken)
        this.publication = publishParent(
          dir,
          `${this.opts.channelStorageToken}:${this.folder}:${this.opts.channelOwnershipEpoch}`,
          this.opts.cwd || config.piCwd,
        );
      const secretSpawn = piSecretSpawn(this.folder);
      const formatSpawn = piReplyFormatSpawn();
      const lifeMemorySpawn = piLifeMemorySpawn(this.isLife());
      const args = [
        '--mode',
        'rpc',
        '--session-dir',
        dir,
        '--continue',
        ...secretSpawn.args,
        ...formatSpawn.args,
        ...lifeMemorySpawn.args,
      ];
      if (this.opts.model) args.push('--model', this.opts.model);
      if (this.opts.thinking) args.push('--thinking', this.opts.thinking);
      if (config.piExtraFlags) args.push(...config.piExtraFlags.split(/\s+/).filter(Boolean));
      const { bin, args: spawnArgs } = resolvePiSpawn(config.piBin, args);
      const proc = spawn(bin, spawnArgs, {
        cwd: this.opts.cwd || config.piCwd,
        env: {
          ...process.env,
          PIWEB_CHANNEL_JID: this.opts.channelJid ?? '',
          PIWEB_CHANNEL_FOLDER: this.folder,
          ...secretSpawn.env,
          ...formatSpawn.env,
          ...lifeMemorySpawn.env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = proc;
      this.procExit = new Promise<void>((resolveExit) => {
        this.resolveProcExit = resolveExit;
      });
      this.ready = new Promise<void>((resolveReady) => {
        this.resolveReady = resolveReady;
      });
      this.stdoutBuf = '';
      this.streaming = false;
      this.subagentsLive = false;
      this.asyncBashLive = false;
      proc.stdout!.on('data', (d: Buffer) => this.onData(d));
      proc.stderr!.on('data', (d: Buffer) =>
        logger.debug({ folder: this.folder, stderr: d.toString().slice(0, 200) }, 'rpc stderr'),
      );
      proc.once('exit', (code) => this.onExit(proc, code));
      proc.on('error', (err) => {
        logger.error({ folder: this.folder, err: err.message }, 'RPC child process error');
        // Node reports an unspawnable executable with no pid and no process whose
        // exit can be observed. Only that demonstrable pre-spawn failure may
        // release ownership here. Errors after a pid existed are not proof of
        // exit: keep the durable lease until the actual `exit` event.
        if (proc.pid === undefined) this.onExit(proc, null);
      });
      // Capture Pi's actual selected session; a warm RPC can differ from the
      // cold --continue candidate and session files are persisted lazily.
      this.send({ type: 'get_state', id: 'piweb-current-parent' });
      logger.info({ folder: this.folder }, 'Started persistent RPC session');
    } catch (error) {
      this.publication?.close();
      this.releaseOwnership();
      throw error;
    }
  }

  private onData(d: Buffer): void {
    this.stdoutBuf += d.toString();
    let nl: number;
    while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
      const line = this.stdoutBuf.slice(0, nl);
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (line.trim()) this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    // The public machine widget is emitted even after the parent turn settles.
    // It is a liveness hint, NOT a complete child-history ledger. Overflow must
    // keep the owner alive rather than treating omitted children as finished.
    if (event.type === 'extension_ui_request') {
      if (event.method === 'notify' && typeof event.message === 'string' &&
          event.message.startsWith('PIWEB_BTW_JSON:')) {
        try {
          const value = JSON.parse(event.message.slice('PIWEB_BTW_JSON:'.length));
          const pending = this.btwRequests.get(value.id);
          if (pending) {
            clearTimeout(pending.timeout);
            this.btwRequests.delete(value.id);
            pending.resolve(value);
          }
        } catch { /* Malformed extension notification is not a completion. */ }
        return;
      }
      if (event.method === 'setWidget' && event.widgetKey === 'subagent-async') {
        const line = event.widgetLines?.find(
          (value: unknown) =>
            typeof value === 'string' && value.startsWith('PI_SUBAGENT_ASYNC_JSON:'),
        );
        if (!line && event.widgetLines === undefined && !this.compacting) {
          // pi-subagents clears the widget (rather than sending an empty JSON
          // snapshot) after the last retained job is removed. Ignoring this
          // leaves the previous running snapshot latched indefinitely.
          this.subagentsLive = false;
        } else if (line) {
          try {
            const snapshot = JSON.parse(line.slice('PI_SUBAGENT_ASYNC_JSON:'.length));
            if (
              snapshot.kind === 'pi-subagents.async-status-snapshot' &&
              snapshot.version === 1 &&
              Array.isArray(snapshot.runs)
            ) {
              const live = (nodes: any[]): boolean =>
                nodes.some(
                  (node) =>
                    ['running', 'queued'].includes(node.state) ||
                    (Array.isArray(node.children) && live(node.children)),
                );
              this.subagentsLive =
                live(snapshot.runs) ||
                Boolean(
                  snapshot.omitted?.runs ||
                  snapshot.omitted?.children ||
                  snapshot.omitted?.byteLimitExceeded,
                );
            }
          } catch {
            /* Malformed/unsupported hints never clear known live work. */
          }
        }
        // The parent's turn may have settled while children still owned it.
        // Revisit retirement when that last owner disappears, even if no new
        // agent_settled event follows the widget clear.
        if (
          !this.hasLiveSubagents &&
          !this.compacting &&
          this.opts.channelJid &&
          getChannel(this.opts.channelJid)?.kind === 'life'
        ) this.armIdleTimer();
      }
      if (event.method === 'setWidget' && event.widgetKey === 'async-bash') {
        const line = event.widgetLines?.find(
          (value: unknown) =>
            typeof value === 'string' && value.startsWith('PI_ASYNC_BASH_JSON:'),
        );
        if (!line && event.widgetLines === undefined && !this.compacting) {
          this.asyncBashLive = false;
        } else if (line) {
          try {
            const snapshot = JSON.parse(line.slice('PI_ASYNC_BASH_JSON:'.length));
            if (snapshot.kind === 'pi-async-bash.status' && snapshot.version === 1) {
              this.asyncBashLive = typeof snapshot.running === 'number' && snapshot.running > 0;
            }
          } catch {
            /* Malformed/unsupported hints never clear known live work. */
          }
        }
        if (
          !this.hasLiveSubagents &&
          !this.compacting &&
          this.opts.channelJid &&
          getChannel(this.opts.channelJid)?.kind === 'life'
        ) this.armIdleTimer();
      }
      // Dialog requests are blocking, unlike widgets. A confirm is posted to the
      // channel and answered by the user's next message (see answerConfirm);
      // other dialogs have no web equivalent, so cancel rather than strand the
      // model on an unsupported terminal UI.
      if (event.method === 'confirm' && typeof event.id === 'string' && this.opts.channelJid) {
        this.openConfirm(event);
      } else if (['select', 'confirm', 'input', 'editor'].includes(event.method)) {
        this.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
      }
      return;
    }
    if (event.type === 'response') {
      const pendingRequest =
        typeof event.id === 'string' ? this.pendingRequests.get(event.id) : undefined;
      if (pendingRequest) {
        clearTimeout(pendingRequest.timeout);
        this.pendingRequests.delete(event.id);
        pendingRequest.resolve(event);
        return;
      }
      if (event.id === 'piweb-current-parent') this.resolveReady?.();
      if (
        event.id === 'piweb-current-parent' &&
        event.success &&
        this.opts.channelStorageToken &&
        this.renewOwnership()
      ) {
        const data = event.data;
        const dir = resolveChannelSessionDir(this.folder);
        if (
          typeof data?.sessionFile === 'string' &&
          dirname(data.sessionFile) === dir &&
          typeof data.sessionId === 'string'
        ) {
          this.publication?.select({ file: basename(data.sessionFile), id: data.sessionId });
        }
      }
      return;
    }

    // An extension may start a turn on its own. A parked process leases again
    // first; if its generation is gone (New Life), it must not keep working.
    if (this.parked && (event.type === 'agent_start' || event.type === 'turn_start')) {
      if (!this.unpark()) {
        logger.warn({ folder: this.folder }, 'Parked RPC session started work after losing its channel');
        this.retireAndForget();
        return;
      }
    }
    if (event.type === 'agent_start' || event.type === 'agent_settled')
      this.send({ type: 'get_state', id: 'piweb-current-parent' });
    const turn = this.pending?.proc === this.proc ? this.pending : undefined;
    if (turn) {
      // Capture in-stream provider errors (e.g. Codex 429) so an empty turn
      // surfaces the error instead of "(empty response)".
      const errMsg = event?.message?.errorMessage ?? event?.errorMessage;
      if (typeof errMsg === 'string' && errMsg) turn.lastError = errMsg;

      if (event.type === 'agent_start') turn.agentStarted = true;
      if (event.type === 'message_end' && event.message?.role === 'custom' && event.message.display) {
        const text =
          typeof event.message.content === 'string'
            ? event.message.content
            : (event.message.content || [])
                .filter((c: any) => c?.type === 'text')
                .map((c: any) => c.text)
                .join('\n');
        if (text) turn.displayedText = turn.displayedText ? `${turn.displayedText}\n\n${text}` : text;
      }

      // Final assistant text — same accumulation as the print path.
      if (event.type === 'message_start' && event.message?.role === 'assistant') {
        turn.inAssistant = true;
        turn.currentAssistantText = '';
      } else if (event.type === 'message_end' && event.message?.role === 'user') {
        turn.userPromptPersisted = true;
        if (turn.abortRequested) this.sendAbort(turn);
      } else if (event.type === 'message_end' && turn.inAssistant) {
        const fromMessage = (event.message?.content ?? [])
          .filter((c: any) => c?.type === 'text')
          .map((c: any) => c.text)
          .join('');
        turn.lastAssistantText = fromMessage || turn.currentAssistantText;
        turn.aborted = turn.aborted || event.message?.stopReason === 'aborted';
        turn.inAssistant = false;
      } else if (event.type === 'message_update' && turn.inAssistant) {
        const ev = event.assistantMessageEvent;
        if (ev?.type === 'text_delta' && typeof ev.delta === 'string') {
          turn.currentAssistantText += ev.delta;
        }
      }

      if (turn.onEvent) Promise.resolve(turn.onEvent(event)).catch(() => {});
    }

    // Completion wakes may start an entire new turn after pending was cleared.
    // Use the RPC's OWN durable lease and a fresh streamer, never the expired
    // queue turn callback. Serialize delivery so history and typing stay ordered.
    // Parked Life sessions have no durable lease so New Life stays unblocked,
    // yet background compaction can finish while parked: deliver that fenced
    // system notice as long as this generation still owns the channel.
    const deliverParkedCompaction =
      this.parked && this.isIdleBackgroundCompactionEvent(event) && this.generationCurrent();
    if (!turn && this.opts.channelJid && (this.renewOwnership() || deliverParkedCompaction)) {
      this.deliverAutonomous(event);
    }

    if (event.type === 'agent_start' || event.type === 'turn_start') this.streaming = true;
    // An extension consumed the prompt (input handler/command): no agent run
    // and therefore no agent_settled will follow for this turn.
    if (event.type === 'input_handled' && turn && !turn.agentStarted) this.finishTurn();
    // agent_end can be followed by retry, compaction, or another low-level run.
    // agent_settled is the durable session-level completion boundary.
    if (event.type === 'agent_settled') {
      this.streaming = false;
      this.dropConfirm();
      if (turn) this.finishTurn();
    }
  }

  private isIdleBackgroundCompactionEvent(event: any): boolean {
    if (
      event?.type === 'background_compaction' &&
      event.phase === 'summarizing' &&
      !event.resumed
    ) {
      return true;
    }
    return (
      event?.type === 'compaction_end' &&
      event.reason !== 'manual' &&
      Boolean(event.result) &&
      !event.aborted
    );
  }

  private deliverAutonomous(event: any): void {
    const proc = this.proc;
    const queueDelivery = this.queueDelivery;
    if (event.type === 'agent_start') this.autonomousActive = true;
    this.autonomousDrain = this.autonomousDrain
      .then(async () => {
        await queueDelivery;
        const allowParkedCompaction =
          this.parked && this.isIdleBackgroundCompactionEvent(event) && this.generationCurrent();
        if (proc !== this.proc || (!this.renewOwnership() && !allowParkedCompaction)) return;
        const jid = this.opts.channelJid!;
        const fence: ChannelWriteFence = {
          expectedFolder: this.folder,
          expectedStorageToken: this.opts.channelStorageToken,
          expectedOwnershipEpoch: this.opts.channelOwnershipEpoch,
        };
        const transport = getTransport();
        if (event.type === 'agent_start') {
          this.autonomousText = '';
          this.autonomousStream = transport.createEventStreamer(jid, fence);
          await transport.setTyping(jid, fence);
        }
        if (
          event.type === 'message_end' &&
          event.message?.role === 'custom' &&
          event.message.display
        ) {
          const text =
            typeof event.message.content === 'string'
              ? event.message.content
              : (event.message.content || [])
                  .filter((c: any) => c.type === 'text')
                  .map((c: any) => c.text)
                  .join('\n');
          if (text) await transport.sendNotice?.(jid, text, fence);
        }
        if (this.autonomousStream) {
          await this.autonomousStream(event);
        } else if (this.isIdleBackgroundCompactionEvent(event)) {
          await transport.createEventStreamer(jid, fence)(event);
          if (allowParkedCompaction) this.armIdleTimer();
        }
        if (event.type === 'message_end' && event.message?.role === 'assistant') {
          this.autonomousText = (event.message.content || [])
            .filter((c: any) => c.type === 'text')
            .map((c: any) => c.text)
            .join('');
        }
        if (event.type === 'agent_settled') {
          if (this.renewOwnership() && this.autonomousText) {
            const output = parseOutboxMarkers(this.autonomousText);
            if (output.files.length)
              await transport.sendFilesResponse(
                jid,
                output.rawText || this.autonomousText,
                output.files,
                fence,
              );
            else await transport.sendResponse(jid, output.text, fence);
          }
          if (this.renewOwnership()) await transport.clearTyping(jid, fence);
          this.autonomousStream = undefined;
          this.autonomousActive = false;
          this.armIdleTimer();
        }
      })
      .catch((error) => {
        logger.error({ folder: this.folder, err: String(error) }, 'Autonomous RPC delivery failed');
        this.autonomousActive = false;
      });
  }

  private finishTurn(): void {
    const turn = this.pending;
    if (!turn) return;
    this.pending = undefined;
    if (turn.abortRequested || turn.aborted) {
      turn.resolve({ ok: false, text: '', error: 'Agent invocation aborted', aborted: true });
    } else if (!turn.lastAssistantText && turn.lastError) {
      turn.resolve({ ok: false, text: '', error: formatStreamError(turn.lastError) });
    } else {
      turn.resolve({ ok: true, text: turn.lastAssistantText || turn.displayedText || '(empty response)' });
    }
    this.armIdleTimer();
  }

  private onExit(proc: ChildProcess, code: number | null): void {
    if (this.proc !== proc) return;
    logger.info({ folder: this.folder, code }, 'RPC session exited');
    this.dropConfirm();
    this.publication?.close();
    this.publication = undefined;
    this.proc = undefined;
    this.streaming = false;
    this.subagentsLive = false;
    this.asyncBashLive = false;
    this.parked = false;
    this.clearParkWatch();
    this.resolveReady?.();
    this.resolveReady = undefined;
    this.clearIdleTimer();
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = undefined;
    }
    this.releaseOwnership();
    // A turn in flight when the process died resolves as an error so the caller
    // isn't left hanging; the next prompt respawns the session.
    if (this.pending?.proc === proc) {
      const turn = this.pending;
      this.pending = undefined;
      turn.resolve({ ok: false, text: '', error: `pi rpc session exited (code ${code})` });
    }
    const resolveExit = this.resolveProcExit;
    this.resolveProcExit = undefined;
    this.procExit = undefined;
    for (const [id, request] of this.pendingRequests) {
      clearTimeout(request.timeout);
      request.reject(new Error(`pi rpc session exited before ${id} completed (code ${code})`));
    }
    this.pendingRequests.clear();
    for (const [id, request] of this.btwRequests) {
      clearTimeout(request.timeout);
      request.reject(new Error(`Pi RPC session exited before BTW ${id} completed (code ${code})`));
    }
    this.btwRequests.clear();
    resolveExit?.();
  }

  private send(cmd: object): void {
    this.proc?.stdin?.write(JSON.stringify(cmd) + '\n');
  }

  private request(command: object, timeoutMs = 600_000): Promise<any> {
    if (!this.isAlive) return Promise.reject(new Error('Pi RPC session is not running'));
    const id = `piweb-request-${++this.requestSequence}`;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error('Timed out waiting for Pi RPC response'));
      }, timeoutMs);
      timeout.unref?.();
      this.pendingRequests.set(id, { resolve, reject, timeout });
      this.send({ ...command, id });
    });
  }

  /** Execute only the installed pi-btw extension on this persistent parent. */
  async btw(action: 'snapshot' | 'send' | 'clear', text?: string): Promise<any> {
    await this.ensureProc();
    if (!this.renewOwnership()) throw new Error('Session ownership changed');
    // Never fall back to an ordinary prompt if the extension is absent.
    const commands = await this.request({ type: 'get_commands' }, 15_000);
    if (!commands.success || !commands.data?.commands?.some((cmd: any) =>
      cmd.name === 'btw:web' && cmd.source === 'extension' &&
      [cmd.path, cmd.sourceInfo?.path].some((path) =>
        typeof path === 'string' && /(?:^|\/)pi-btw\/extensions\/btw\.ts$/.test(path))))
      throw new Error('pi-btw extension is not loaded in this Pi RPC session');
    if (action === 'clear') {
      if (this.btwRequests.size) throw new Error('Wait for the BTW answer before clearing');
      const installedClear = commands.data.commands.some((cmd: any) =>
        cmd.name === 'btw:clear' && cmd.source === 'extension' &&
        [cmd.path, cmd.sourceInfo?.path].some((path: unknown) =>
          typeof path === 'string' && /(?:^|\/)pi-btw\/extensions\/btw\.ts$/.test(path)));
      if (!installedClear) throw new Error('Native BTW clear command is not loaded');
      const cleared = await this.request({ type: 'prompt', message: '/btw:clear' }, 30_000);
      if (!cleared.success) throw new Error(cleared.error || 'BTW clear failed');
      const snapshot = await this.btw('snapshot');
      if (!Array.isArray(snapshot.messages) || snapshot.messages.length) throw new Error('BTW clear was not confirmed');
      return snapshot;
    }
    const id = randomUUID();
    const encoded = Buffer.from(JSON.stringify({ id, action, text }), 'utf8').toString('base64url');
    if (action === 'send' && text) this.btwPendingSends.set(id, text);
    let rejectResult!: (error: Error) => void;
    const result = new Promise<any>((resolve, reject) => {
      rejectResult = reject;
      const timeout = setTimeout(() => {
        this.btwRequests.delete(id);
        reject(new Error('Timed out waiting for BTW; reopen to inspect the thread before retrying'));
      }, 600_000);
      this.btwRequests.set(id, { resolve, reject, timeout });
    });
    try {
      // Pi may not acknowledge an extension prompt until its side model run
      // completes; a short preflight timeout would report failure while it is
      // still running, inviting an unsafe duplicate retry.
      const response = await this.request({ type: 'prompt', message: `/btw:web ${encoded}` }, 600_000);
      if (!response.success) throw new Error(response.error || 'BTW command was rejected');
    } catch (error) {
      const pending = this.btwRequests.get(id);
      if (pending) { clearTimeout(pending.timeout); this.btwRequests.delete(id); }
      rejectResult(error instanceof Error ? error : new Error(String(error)));
    }
    let value;
    try {
      value = await result;
    } finally {
      this.btwPendingSends.delete(id);
    }
    if (!value.ok) throw new Error(value.error || 'BTW request failed');
    // A snapshot taken while a send is still running (page reload, session
    // switch) reports that question so the client can show it as pending.
    return action === 'snapshot' ? { ...value, pending: [...this.btwPendingSends.values()] } : value;
  }

  async compact(customInstructions?: string): Promise<any> {
    if (this.isStreaming)
      throw new Error('Wait for the current Pi turn to finish before compacting.');
    if (this.parked && !this.unpark()) {
      this.retireAndForget();
      throw new Error('RPC session channel ownership changed before compaction');
    }
    this.clearIdleTimer();
    this.compacting = true;
    try {
      const response = await this.request({
        type: 'compact',
        ...(customInstructions ? { customInstructions } : {}),
      });
      if (!response.success) throw new Error(response.error || 'Pi could not compact this session');
      return response.data;
    } finally {
      this.compacting = false;
      // Compaction may outlast Life's retirement grace, consuming its check.
      // Re-arm on success or failure; streaming/children/delivery still gate it.
      if (this.isAlive && this.isLife()) this.armIdleTimer();
    }
  }

  async getSessionStats(): Promise<any> {
    const response = await this.request({ type: 'get_session_stats' }, 15_000);
    if (!response.success) throw new Error(response.error || 'Pi could not report session stats');
    return response.data;
  }

  private sendAbort(turn: PendingTurn): void {
    if (turn.abortSent) return;
    turn.abortSent = true;
    this.send({ type: 'abort' });
  }

  /**
   * Stop on Life: release the archive-blocking lease as soon as Pi settles,
   * even while async children are still live, so New Life is not held up by
   * a turn the user has already stopped.
   */
  retireWhenSettled(): void {
    this.retireRequested = true;
    this.retireIfRequested();
  }

  private retireIfRequested(): void {
    if (!this.retireRequested || this.closed || this.isStreaming || this.compacting) return;
    this.clearIdleTimer();
    void this.queueDelivery.then(() => {
      if (this.closed || this.isStreaming || this.compacting) return;
      logger.info({ folder: this.folder }, 'Retiring stopped Life RPC session');
      void retireSession(this).then(() => {
        if (sessions.get(keyFor(this.folder)) === this) sessions.delete(keyFor(this.folder));
      });
    });
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.retireRequested) return this.retireIfRequested();
    const life = this.isLife();
    const resident = life && config.lifeRpcResident;
    if (this.parked) {
      // Parked Life: recycle after the standard idle time; the queue starts a
      // fresh one, which also picks up a rebuilt Pi.
      this.idleTimer = setTimeout(() => {
        if (!this.parked || this.isStreaming) return;
        logger.info({ folder: this.folder }, 'Parked RPC session idle timeout — recycling');
        this.retireAndForget();
      }, config.rpcIdleTimeoutMs);
      this.idleTimer.unref?.();
      return;
    }
    const retireIfIdle = () => {
      // An earlier grace's check may already have parked or closed it: each
      // re-arm leaves its own queueDelivery continuation behind.
      if (this.parked || this.closed) return;
      if (this.isAlive && !this.isStreaming && !this.compacting) {
        if (this.hasLiveSubagents) {
          // Life will re-arm when its child/async-bash widget becomes terminal.
          // Standard sessions retain their existing warm-process timeout policy.
          if (!life) this.armIdleTimer();
          return;
        }
        // Resident Life keeps the process and only releases its lease.
        if (resident && this.park()) return;
        logger.info({ folder: this.folder }, 'RPC session idle timeout — shutting down');
        this.retireAndForget();
      }
    };
    this.idleTimer = setTimeout(() => {
      // Life can remain warm past queue completion if an extension starts a
      // follow-up or children are live. Once those settle it must release its
      // archive-blocking lease, not wait the standard ten-minute timeout.
      // Give queued completion wakes a short grace period and never retire
      // before the queue's response/typing cleanup has handed ownership back.
      if (life) void this.queueDelivery.then(retireIfIdle);
      else retireIfIdle();
    }, life ? 1000 : config.rpcIdleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  /** Run a new turn. Must only be called when not already streaming. */
  prompt(
    message: string,
    onEvent?: (event: any) => void | Promise<void>,
    delivered: Promise<void> = Promise.resolve(),
    images?: RpcImageAttachment[],
  ): Promise<AgentResult> {
    // The queue owns final file/text delivery AND typing cleanup after Pi settles.
    // Autonomous events may arrive immediately, but cannot reuse its live buffer
    // until that entire delivery lifecycle hands ownership back.
    this.queueDelivery = delivered;
    // ensureProc starts the common no-barrier process path synchronously. Install
    // pending before its resolved promise yields so an immediate /pi stop can
    // mark this prompt for abort before Pi persists the user message.
    const ready = this.ensureProc();
    this.clearIdleTimer();
    return new Promise<AgentResult>((resolve, reject) => {
      const turn: PendingTurn = {
        onEvent,
        inAssistant: false,
        currentAssistantText: '',
        lastAssistantText: '',
        displayedText: '',
        agentStarted: false,
        lastError: '',
        userPromptPersisted: false,
        abortRequested: false,
        abortSent: false,
        aborted: false,
        resolve,
      };
      this.pending = turn;
      void ready.then(
        () => {
          if (this.pending !== turn) return;
          turn.proc = this.proc;
          this.send({
            type: 'prompt',
            message,
            ...(images && images.length > 0 ? { images } : {}),
          });
        },
        (error) => {
          if (this.pending === turn) this.pending = undefined;
          reject(error);
        },
      );
    });
  }

  get hasPendingConfirm(): boolean {
    return Boolean(this.pendingConfirm) && this.isAlive;
  }

  private notice(text: string): void {
    if (!this.opts.channelJid || !this.renewOwnership()) return;
    void getTransport().sendNotice?.(this.opts.channelJid, text, {
      expectedFolder: this.folder,
      expectedStorageToken: this.opts.channelStorageToken,
      expectedOwnershipEpoch: this.opts.channelOwnershipEpoch,
    });
  }

  private openConfirm(event: any): void {
    // Only one dialog can block a turn; a newer request supersedes the old one.
    if (this.pendingConfirm) this.answerConfirm(false, 'superseded');
    const title = String(event.title || 'Confirm');
    const confirm: PendingConfirm = { id: event.id, title };
    // Pi resolves the dialog to false on its own timeout; mirror it here so a
    // late reply is not consumed as an answer.
    if (typeof event.timeout === 'number' && event.timeout > 0) {
      confirm.timer = setTimeout(() => {
        if (this.pendingConfirm !== confirm) return;
        this.pendingConfirm = undefined;
        this.notice(`⌛ 「${title}」逾時，視為拒絕。`);
      }, event.timeout);
    }
    this.pendingConfirm = confirm;
    const seconds =
      typeof event.timeout === 'number' && event.timeout > 0
        ? `，${Math.round(event.timeout / 1000)} 秒內`
        : '';
    this.notice(
      `🔐 ${title}\n${String(event.message || '')}\n\n回覆「yes／批准」執行，「no／拒絕」取消${seconds}。其他訊息一律視為拒絕。`,
    );
  }

  /** Resolve the pending confirm dialog. Returns false if none is open. */
  answerConfirm(confirmed: boolean, reason?: 'superseded' | 'other-message'): boolean {
    const confirm = this.pendingConfirm;
    if (!confirm) return false;
    this.pendingConfirm = undefined;
    if (confirm.timer) clearTimeout(confirm.timer);
    this.send({ type: 'extension_ui_response', id: confirm.id, confirmed });
    this.notice(
      confirmed
        ? `✅ 已批准：${confirm.title}`
        : reason === 'other-message'
          ? `🚫 收到其他訊息，已拒絕：${confirm.title}`
          : `🚫 已拒絕：${confirm.title}`,
    );
    return true;
  }

  private dropConfirm(): void {
    if (this.pendingConfirm?.timer) clearTimeout(this.pendingConfirm.timer);
    this.pendingConfirm = undefined;
  }

  /** Inject a message into the running turn (redirect the agent in-flight). */
  steer(message: string, images?: RpcImageAttachment[]): boolean {
    if (!this.isAlive || !this.pending) return false;
    this.send({
      type: 'steer',
      message,
      ...(images && images.length > 0 ? { images } : {}),
    });
    return true;
  }

  /** Abort after Pi has persisted the active user prompt in the session. */
  requestAbort(): boolean {
    const turn = this.pending;
    if (!turn && this.streaming) {
      this.send({ type: 'abort' });
      return true;
    }
    if (!turn || turn.abortRequested) return false;
    turn.abortRequested = true;
    if (this.isAlive && turn.userPromptPersisted) this.sendAbort(turn);
    return true;
  }

  close(): Promise<void> {
    this.closed = true;
    this.clearIdleTimer();
    this.clearParkWatch();
    if (this.closingPromise) return this.closingPromise;
    const proc = this.proc;
    if (!proc) {
      const barrier = this.startBarrier;
      this.startBarrier = undefined;
      if (!barrier) {
        this.releaseOwnership();
        return Promise.resolve();
      }
      this.closingPromise = barrier.finally(() => {
        this.releaseOwnership();
        this.closingPromise = undefined;
      });
      return this.closingPromise;
    }

    const exited = this.procExit ?? Promise.resolve();
    this.closingPromise = exited.finally(() => {
      this.closingPromise = undefined;
    });
    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
    this.killTimer = setTimeout(() => {
      // ChildProcess.killed only says a signal was sent. Ownership cannot be
      // released until the process actually reports exit.
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }, 3000);
    this.killTimer.unref?.();
    return this.closingPromise;
  }
}

const sessions = new Map<string, RpcSession>();
const retiringSessions = new Set<Promise<void>>();

/** Keep every confirmed-exit barrier visible even after its session map entry is removed. */
function retireSession(session: RpcSession): Promise<void> {
  const retirement = session.close();
  retiringSessions.add(retirement);
  void retirement.then(
    () => retiringSessions.delete(retirement),
    () => retiringSessions.delete(retirement),
  );
  return retirement;
}

function keyFor(folder: string): string {
  return folder;
}

/** Prepare a parent without replacing it while independent subagents are live. */
export async function prepareRpcSession(folder: string, opts: RpcSessionOpts): Promise<RpcSession> {
  // No override: follow Pi's default as it is now (see pi-default-model.ts).
  if (!opts.model) opts = { ...opts, model: piDefaultModelRef() };
  const session = sessions.get(keyFor(folder));
  if (session?.isAlive && session.hasLiveSubagents && !session.matchesOptions(opts)) {
    await session.updateLiveSettings(opts);
  }
  return getRpcSession(folder, opts);
}

/** Get (or lazily create) the persistent RPC session for a channel folder. */
export function getRpcSession(folder: string, opts: RpcSessionOpts): RpcSession {
  const key = keyFor(folder);
  let session = sessions.get(key);
  let startBarrier: Promise<void> | undefined;
  if (session?.isAlive && session.hasLiveSubagents && !session.matchesOptions(opts)) {
    throw new Error('Wait for this parent’s subagents before changing its RPC settings.');
  }
  if (
    session &&
    (session.isClosed ||
      !session.matchesOptions(opts) ||
      (session.isAlive && !session.stillOwned()))
  ) {
    startBarrier = retireSession(session);
    sessions.delete(key);
    session = undefined;
  }
  if (!session) {
    session = new RpcSession(folder, opts, startBarrier);
    sessions.set(key, session);
  }
  return session;
}

/**
 * Life after a turn: keep the process, release its lease now so New Life is
 * not blocked. False when there is nothing settled to park (no live process,
 * a follow-up or children still running), and the caller decides.
 */
export function parkRpcSession(folder: string): boolean {
  return sessions.get(keyFor(folder))?.park() ?? false;
}

/**
 * Have a process ready for this folder with these settings: 'warm' if one
 * already is, 'busy' if the current one is working, 'replacing' if a stale one
 * was retired (start on a later call), else start it.
 */
export async function warmRpcSession(
  folder: string,
  opts: RpcSessionOpts,
): Promise<'warm' | 'busy' | 'replacing' | 'started'> {
  if (!opts.model) opts = { ...opts, model: piDefaultModelRef() };
  const existing = sessions.get(keyFor(folder));
  if (existing) {
    if (!existing.isClosed) {
      if (existing.isStreaming || existing.hasLiveSubagents || existing.isCompacting) return 'busy';
      if (existing.isAlive && existing.matchesOptions(opts) && existing.stillOwned()) return 'warm';
    }
    if (existing.isClosed || existing.isAlive || !existing.matchesOptions(opts)) {
      // Replace it on a later call, never behind this await: the caller checks
      // the channel is idle right before a start, and the lease is taken in
      // that same synchronous step (a `pi new` control must not find one).
      await closeRpcSession(folder);
      return 'replacing';
    }
  }
  const session = getRpcSession(folder, opts);
  await session.warm();
  return 'started';
}

/** The lease this folder's own RPC process holds (not someone else's). */
export function rpcSessionLeaseId(folder: string): string | undefined {
  return sessions.get(keyFor(folder))?.leaseId;
}

export function activeRpcSessionForBtw(folder: string): RpcSession | undefined {
  const session = sessions.get(keyFor(folder));
  return session?.isAlive && !session.isClosed && session.renewOwnership() ? session : undefined;
}

export function rpcSessionHasLiveSubagents(folder: string): boolean {
  return sessions.get(keyFor(folder))?.hasLiveSubagents ?? false;
}

/** True if a live RPC session for this folder is mid-turn (steer-able). */
export function rpcSessionIsStreaming(folder: string): boolean {
  const session = sessions.get(keyFor(folder));
  return Boolean(session && session.isAlive && session.isStreaming);
}

/** True if the folder's live session is blocked on a web-answerable confirm. */
export function rpcSessionHasPendingConfirm(folder: string): boolean {
  return sessions.get(keyFor(folder))?.hasPendingConfirm ?? false;
}

/** Answer the folder's pending confirm dialog. Returns false if none is open. */
export function answerRpcConfirm(
  folder: string,
  confirmed: boolean,
  reason?: 'other-message',
): boolean {
  const session = sessions.get(keyFor(folder));
  return Boolean(session?.hasPendingConfirm && session.answerConfirm(confirmed, reason));
}

/** Steer a message into the running turn. Returns false if not steer-able. */
export function steerRpcSession(folder: string, message: string): boolean {
  const session = sessions.get(keyFor(folder));
  if (!session || !session.isAlive || !session.isStreaming) return false;
  return session.steer(message);
}

/** Retire a Life parent once its current (stopped) turn settles. */
export function retireRpcSessionWhenSettled(folder: string): boolean {
  const session = sessions.get(keyFor(folder));
  if (!session) return false;
  session.retireWhenSettled();
  return true;
}

/** Abort an active RPC turn without terminating its persistent Pi process. */
export function abortRpcSession(folder: string): boolean {
  const session = sessions.get(keyFor(folder));
  return session?.requestAbort() ?? false;
}

/** Read stats from the process that actually owns the live session. */
export async function getRpcSessionStats(folder: string): Promise<any | undefined> {
  const session = sessions.get(keyFor(folder));
  if (!session || !session.isAlive) return undefined;
  return session.getSessionStats();
}

/** Compact an existing warm RPC session without turning the command into a chat message. */
export async function compactRpcSession(
  folder: string,
  customInstructions?: string,
): Promise<any | undefined> {
  const session = sessions.get(keyFor(folder));
  if (!session || !session.isAlive) return undefined;
  return session.compact(customInstructions);
}

/**
 * Terminate the persistent Pi process for one channel and forget it.
 *
 * Required whenever the channel's session directory changes underneath it.
 * A warm RPC session was started with `--session-dir <dir>` and has already
 * resolved a session file inside it; `/pi new` renames that directory to
 * `<folder>__archived_<ts>`, so the next prompt into the surviving process
 * opens a path that no longer exists and the turn dies with
 * "ENOENT: no such file or directory, open '.../<uuid>.jsonl'".
 */
export async function closeRpcSession(folder: string): Promise<boolean> {
  const key = keyFor(folder);
  const session = sessions.get(key);
  if (!session) return false;
  sessions.delete(key);
  await retireSession(session);
  return true;
}

/**
 * Poll durable ownership independently of message traffic. Soft deletion makes
 * touchChannelOperation fail, so idle children retire before purge can claim
 * and detach their session directories.
 */
export async function sweepRpcSessionOwnership(): Promise<number> {
  const retirements: Promise<void>[] = [];
  let closed = 0;
  for (const [key, session] of sessions) {
    if (!session.isAlive || session.stillOwned()) continue;
    sessions.delete(key);
    retirements.push(retireSession(session));
    closed += 1;
  }
  await Promise.all(retirements);
  return closed;
}

/** Shut down every RPC session and wait for every confirmed child exit. */
export async function closeAllRpcSessions(): Promise<void> {
  const active = [...sessions.values()];
  sessions.clear();
  const activeRetirements = active.map((session) => retireSession(session));
  // Include retirements removed from `sessions` by closeRpcSession, option
  // replacement, ownership loss, idle timeout, or a concurrent sweep.
  await Promise.all([...new Set([...activeRetirements, ...retiringSessions])]);
}
