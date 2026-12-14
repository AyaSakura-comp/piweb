/**
 * Bridge to Google's Antigravity CLI (`agy`), exposing its Gemini models as
 * ordinary Piweb models.
 *
 * Design: agy is a complete agent in its own right — it owns its tools, its
 * permission model, and its conversation store. Piweb does not reimplement any
 * of that. This module only
 *
 *   1. advertises `agy models` as synthetic `agy/<id>` catalog entries so the
 *      existing model picker, `/model` command, and channel overrides work
 *      unchanged, and
 *   2. spawns `agy --output-format stream-json` and translates its event
 *      stream into the pi-shaped events the transports already render.
 *
 * Every action is delegated to the agy CLI; nothing here drives a model.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createAgyCommandTracker } from './agy-commands.js';
import { readAgyTaskTranscript } from './agy-task-transcript.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AttachmentMeta } from '../discord/attachments.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { downloadAttachments } from '../session/media.js';
import { UNTIL_DONE_MARKER } from './invoke.js';
import { resolveChannelSessionDir } from '../session/path.js';
import type { AgentResult, ThinkingLevel } from '../types.js';
import type { AvailableModelInfo } from './model-catalog.js';
import { convertLocalMediaLinks } from './local-media-links.js';
import { snapshotAgySubagents, watchAgySubagents } from './agy-subagents.js';
import { ensureFreshAgyToken } from '../agy-usage.js';
export { convertLocalMediaLinks } from './local-media-links.js';

export const AGY_PROVIDER = 'agy';

/**
 * Run an agy subcommand and collect stdout.
 *
 * stdin **must** be closed: given an open stdin pipe, `agy models` waits on it
 * and never returns, so an execFile-style call only ever ends in a timeout kill.
 */
async function runAgy(args: string[], timeoutMs: number, allowRetry = true): Promise<string> {
  await ensureFreshAgyToken().catch(() => undefined);
  return new Promise((resolve, reject) => {
    const proc = spawn(config.agyBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      reject(new Error(`agy ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    proc.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.on('close', async (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(out).toString('utf8'));
        return;
      }
      const errText = Buffer.concat(err).toString('utf8').trim();
      if (allowRetry && /sign in|not logged in/i.test(errText)) {
        logger.info('agy auth failed; attempting token refresh and retry');
        const refreshed = await ensureFreshAgyToken(true).catch(() => undefined);
        if (refreshed) {
          try {
            const retried = await runAgy(args, timeoutMs, false);
            resolve(retried);
            return;
          } catch (retryErr) {
            reject(retryErr);
            return;
          }
        }
      }
      reject(
        new Error(
          `agy ${args.join(' ')} exited with ${code}: ${errText}`,
        ),
      );
    });
  });
}

/** agy exposes three reasoning efforts; Piweb's six thinking levels fold onto them. */
export const EFFORT_BY_THINKING: Record<ThinkingLevel, 'low' | 'medium' | 'high' | undefined> = {
  off: undefined,
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
};

/**
 * Most agy model ids already encode their reasoning effort as a suffix
 * (`gemini-3.5-flash-low`, `gemini-4-hydrogen-xhigh`). Passing --effort
 * alongside one is rejected outright:
 *   invalid model selection … --model gemini-3.5-flash-low conflicts with --effort=medium
 * so the id wins and the flag is suppressed for those models.
 */
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/;

/** agy's answer when the id already fixes the effort (a suffix we do not know yet). */
const EFFORT_CONFLICT = /conflicts with --effort/i;

export function modelIdEncodesEffort(id: string): boolean {
  return EFFORT_SUFFIX.test(id.trim());
}

const MODEL_CACHE_TTL_MS = 300_000;
/**
 * How soon to ask again after agy gave no list, doubled for each failure in a
 * row up to the normal interval. Right after a boot the network is not up yet
 * and agy answers "Please sign in"; a minute later it lists its models fine.
 */
const MODEL_RETRY_MS = 15_000;
/** One array for "no models", so callers can tell by identity when the list changed. */
const NO_MODELS: AvailableModelInfo[] = [];
const CONVERSATION_FILE = 'agy-conversation.json';

interface AgyModelCache {
  loadedAt: number;
  models: AvailableModelInfo[];
  /** Failed listings in a row; 0 once agy has answered with its models. */
  failures: number;
}

let modelCache: AgyModelCache | undefined;

export function isAgyModelRef(ref: string | undefined): boolean {
  return Boolean(ref && ref.trim().toLowerCase().startsWith(`${AGY_PROVIDER}/`));
}

/** Strip the synthetic `agy/` provider prefix to get the id agy itself expects. */
export function agyModelId(ref: string): string {
  const trimmed = ref.trim();
  return trimmed.slice(trimmed.indexOf('/') + 1);
}

/**
 * `agy models` output is two tab-separated columns: id and display name.
 * A leading "Fetching available models..." status line is ignored.
 */
export function parseAgyModels(stdout: string): AvailableModelInfo[] {
  const models: AvailableModelInfo[] = [];
  for (const line of stdout.split('\n')) {
    const [id, name] = line.split('\t');
    if (!id || !name) continue;
    const trimmedId = id.trim();
    if (!trimmedId || trimmedId.includes(' ')) continue;
    models.push({
      ref: `${AGY_PROVIDER}/${trimmedId}`,
      provider: AGY_PROVIDER,
      id: trimmedId,
      name: name.trim(),
      // agy runs every model as a reasoning agent and accepts --effort for all
      // of them, so thinking stays user-selectable rather than being forced off.
      reasoning: true,
      // agy caps reasoning at "high"; extended Pi levels fold down.
      supportsXhigh: false,
      supportedThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
    });
  }
  return models;
}

export async function listAgyModels(options?: {
  forceRefresh?: boolean;
}): Promise<AvailableModelInfo[]> {
  if (!config.agyEnabled) return [];

  const now = Date.now();
  if (!options?.forceRefresh && modelCache && now - modelCache.loadedAt < modelCacheTtl(modelCache)) {
    return modelCache.models;
  }

  try {
    const stdout = await runAgy(['models'], config.agyModelsTimeoutMs);
    const models = parseAgyModels(stdout);
    // agy always has models when it answers. An empty list is a failed answer
    // and must not wipe the models the picker already shows.
    if (models.length === 0) throw new Error('agy models listed no models');
    modelCache = { loadedAt: now, models, failures: 0 };
    return models;
  } catch (err: any) {
    logger.warn({ err: err.message, bin: config.agyBin }, 'Failed to list agy models');
    // Keep the last list and ask again soon, backing off so a missing binary
    // does not spawn on every model-picker render.
    modelCache = {
      loadedAt: now,
      models: modelCache?.models ?? NO_MODELS,
      failures: (modelCache?.failures ?? 0) + 1,
    };
    return modelCache.models;
  }
}

function modelCacheTtl(cached: AgyModelCache): number {
  if (cached.failures === 0) return MODEL_CACHE_TTL_MS;
  return Math.min(MODEL_CACHE_TTL_MS, MODEL_RETRY_MS * 2 ** (cached.failures - 1));
}

/**
 * Synchronous read of whatever listAgyModels last fetched, for sync catalog
 * callers. The same array is returned until the list changes.
 */
export function cachedAgyModels(): AvailableModelInfo[] {
  return modelCache?.models ?? NO_MODELS;
}

function conversationFile(channelFolder: string): string {
  return join(resolveChannelSessionDir(channelFolder), CONVERSATION_FILE);
}

/**
 * agy owns conversation history; Piweb only remembers which agy conversation
 * belongs to which channel so a channel keeps one continuous thread.
 */
export function readAgyConversationId(channelFolder: string): string | undefined {
  const file = conversationFile(channelFolder);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const id = typeof parsed?.conversationId === 'string' ? parsed.conversationId.trim() : '';
    return id || undefined;
  } catch {
    return undefined;
  }
}

export function writeAgyConversationId(channelFolder: string, conversationId: string): void {
  const dir = resolveChannelSessionDir(channelFolder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, CONVERSATION_FILE),
    `${JSON.stringify({ conversationId }, null, 2)}\n`,
    'utf8',
  );
}

export interface AgyPiEvent {
  type: string;
  [key: string]: unknown;
}

export interface AgySubagentRecord {
  type: string;
  role: string;
  task: string;
  conversationId: string;
  logUri: string;
}

/**
 * Translate one agy stream-json event into the pi-shaped events the Discord and
 * web transports already know how to render. Returns zero or more events plus
 * any side-channel data (conversation id, assistant text, final result) the
 * caller needs to accumulate.
 */
export function translateAgyEvent(raw: any): {
  events: AgyPiEvent[];
  conversationId?: string;
  textDelta?: string;
  finalText?: string;
  status?: string;
  errorText?: string;
  /** agy's result.finished_reason: `print_timeout` when --print-timeout cut the output, absent when the turn finished. */
  finishedReason?: string;
  subagents?: AgySubagentRecord[];
} {
  if (!raw || typeof raw !== 'object') return { events: [] };

  if (raw.event === 'init') {
    const conversationId =
      typeof raw.conversation_id === 'string' ? raw.conversation_id : undefined;
    return { events: [], conversationId };
  }

  if (raw.event === 'result') {
    const result = raw.result ?? {};
    return {
      events: [],
      conversationId:
        typeof result.conversation_id === 'string' ? result.conversation_id : undefined,
      finalText: typeof result.response === 'string' ? result.response : '',
      status: typeof result.status === 'string' ? result.status : 'UNKNOWN',
      // agy explains the failure here; without it the user only ever sees
      // "agy failed (ERROR)", which says nothing actionable.
      errorText: typeof result.error === 'string' ? result.error : undefined,
      finishedReason: typeof result.finished_reason === 'string' ? result.finished_reason : undefined,
    };
  }

  if (raw.event !== 'step_update') return { events: [] };

  const step = raw.step_update ?? {};
  const events: AgyPiEvent[] = [];

  if (step.step_type === 'subagent') {
    const records = Array.isArray(step.subagent_info?.subagents)
      ? step.subagent_info.subagents
      : [];
    const argumentsList = records.map((child: any) => ({
      Type: String(child.type_name || ''),
      Role: String(child.role || 'Subagent'),
      Prompt: String(child.initial_prompt || ''),
    }));
    if (step.state === 'ACTIVE') {
      events.push({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'toolcall_end',
          toolCall: {
            name: String(step.tool_name || 'invoke_subagent'),
            arguments: { Subagents: argumentsList },
          },
        },
      });
      return { events };
    }
    if (step.state === 'DONE') {
      const subagents: AgySubagentRecord[] = records
        .filter(
          (child: any) =>
            typeof child.conversation_id === 'string' && typeof child.log_uri === 'string',
        )
        .map((child: any) => ({
          type: String(child.type_name || ''),
          role: String(child.role || 'Subagent'),
          task: String(child.initial_prompt || ''),
          conversationId: child.conversation_id,
          logUri: child.log_uri,
        }));
      const output = subagents
        .map(
          (child) =>
            `${child.role} · ${child.type || 'agent'}\nConversation: ${child.conversationId}\n` +
            'Transcript connected to PiWeb Subagents.',
        )
        .join('\n\n');
      if (output) {
        events.push({
          type: 'message_end',
          message: { role: 'tool', content: [{ type: 'text', text: output }] },
        });
      }
      return { events, subagents };
    }
    return { events };
  }

  if (step.step_type === 'tool') {
    const info = step.tool_info ?? {};
    const name = String(step.tool_name || info.name || 'tool');

    // ACTIVE announces the call; DONE carries the output. Emit them as pi's
    // toolcall_end / role=tool message_end so both transports render them.
    if (step.state === 'ACTIVE') {
      events.push({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'toolcall_end',
          toolCall: { name, arguments: info.parameters ?? {} },
        },
      });
    } else if (step.state === 'DONE' && info.output !== undefined && info.output !== null) {
      const output = typeof info.output === 'string' ? info.output : JSON.stringify(info.output);
      events.push({
        type: 'message_end',
        message: { role: 'tool', content: [{ type: 'text', text: output }] },
      });
    }
    return { events };
  }

  // agy reports reasoning as its own step type; surface it as a thinking block
  // when it actually carries text.
  if (step.step_type === 'thinking' || step.step_type === 'agent_thinking') {
    const text = String(step.text_delta ?? '').trim();
    if (step.state === 'DONE' && text) {
      events.push({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end', content: text },
      });
    }
    return { events };
  }

  if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
    return { events: [], textDelta: step.text_delta };
  }

  return { events: [] };
}

/**
 * Stateful wrapper over translateAgyEvent that makes a run's narration visible.
 *
 * agy emits no `thinking` steps at all, and its running commentary arrives as
 * `agent_response` steps whose text the bare translator only accumulates. A run
 * whose steps are mostly reasoning therefore showed nothing at all until the
 * final answer landed in one lump.
 *
 * Intermediate narration is surfaced as thinking blocks instead. The catch is
 * that the *last* agent_response is the final answer, which is delivered
 * separately; emitting it here too would print it twice. So each response is
 * held back and only flushed once something else follows it, and whatever is
 * still held when `result` arrives is dropped.
 */
/**
 * agy delivers a finished background task back to the model as a
 * `<SYSTEM_MESSAGE>[Task Completed] … Stdout: …` notice, and records that
 * notice as the *text of an agent_response step* — so it arrives exactly like
 * the model's own narration and is even concatenated into `result.response`.
 * It is not something the model said; the command's output is already shown by
 * the background-command card. A step whose text opens with the marker is
 * therefore dropped from narration and cut out of the final answer.
 */
const AGY_NOTICE_MARKER = '<SYSTEM_MESSAGE>';

export function stripAgyNotices(text: string, notices: readonly string[]): string {
  let out = text;
  for (const notice of notices) {
    const body = notice.trim();
    if (body) out = out.split(body).join('');
  }
  return out === text ? text : out.replace(/\n{3,}/g, '\n\n').trim();
}

export function createAgyEventTranslator() {
  let pending = '';
  // Text per agent_response step, so a notice split across deltas is caught.
  const stepText = new Map<number, string>();
  const noticeSteps = new Set<number>();
  const notices: string[] = [];

  const flushInto = (events: AgyPiEvent[]) => {
    const text = pending.trim();
    pending = '';
    if (text) {
      events.push({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end', content: text },
      });
    }
  };

  return (raw: any) => {
    const translated = translateAgyEvent(raw);

    if (translated.finalText !== undefined) {
      // The held text is the final answer; the caller delivers it.
      pending = '';
      const noticeTexts = [...notices, ...[...noticeSteps].map((i) => stepText.get(i) ?? '')];
      return { ...translated, finalText: stripAgyNotices(translated.finalText, noticeTexts) };
    }

    if (translated.textDelta !== undefined) {
      const index = raw?.step_update?.step_index;
      if (Number.isInteger(index)) {
        const text = (stepText.get(index) ?? '') + translated.textDelta;
        stepText.set(index, text);
        if (noticeSteps.has(index) || text.trimStart().startsWith(AGY_NOTICE_MARKER)) {
          noticeSteps.add(index);
          return { ...translated, textDelta: '' };
        }
      } else if (translated.textDelta.trimStart().startsWith(AGY_NOTICE_MARKER)) {
        notices.push(translated.textDelta);
        return { ...translated, textDelta: '' };
      }
      pending += translated.textDelta;
      return translated;
    }

    if (translated.events.length === 0) return translated;

    // A tool call (or anything else visible) means the narration before it was
    // a step in the run, not the conclusion — show it, ahead of this event.
    const events: AgyPiEvent[] = [];
    flushInto(events);
    events.push(...translated.events);
    return { ...translated, events };
  };
}

const AGY_BRIDGE_GUIDANCE = `
<PIWEB_BRIDGE>
PiWeb can display invoke_subagent children and their saved transcripts, but a detached schedule callback cannot initiate a new PiWeb reply after this CLI turn exits. Prefer invoke_subagent for parallel/background agent work. Before ending, collect or summarize available child results. Do not promise a later update unless you deliver it in this turn.
</PIWEB_BRIDGE>`;

export function addAgyBridgeGuidance(promptText: string): string {
  return `${promptText.trim()}\n\n${AGY_BRIDGE_GUIDANCE.trim()}`;
}

/**
 * `/until goal …` prepends UNTIL_DONE_MARKER to the message. agy has no
 * equivalent of pi's --until-done loop, so rather than leaking the sentinel
 * into the Gemini prompt the goal is unwrapped and restated as an autonomous
 * instruction agy can actually act on.
 */
export function unwrapUntilDoneGoal(promptText: string): string {
  const markerIdx = promptText.indexOf(UNTIL_DONE_MARKER);
  if (markerIdx === -1) return promptText;

  const goal = promptText.slice(markerIdx + UNTIL_DONE_MARKER.length).trim();
  const preamble = promptText.slice(0, markerIdx).trim();
  if (!goal) return preamble;

  return (
    `${preamble}\nGoal: ${goal}\n` +
    'Work autonomously until this goal is done and verified, without pausing to ask ' +
    'for confirmation, then give a brief summary of what you did.'
  ).trim();
}

/** "run_command ./scripts/verify_x.sh" — enough to recognise which call is stuck. */
export function describeToolCall(name: string, args: unknown): string {
  if (!args || typeof args !== 'object') return name;
  const values = Object.values(args as Record<string, unknown>)
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => String(v).replace(/\s+/g, ' ').trim());
  if (values.length === 0) return name;
  return `${name} ${_compactArg(values[0])}`;
}

function _compactArg(value: string): string {
  return value.length <= 80 ? value : `${value.slice(0, 80)}…`;
}

/** "2 分 30 秒" */
export function humanizeDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) return `${seconds} 秒`;
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`;
}

/** Parse Go-style duration strings ('60m', '5m', '30s', '1h') to milliseconds. */
export function parseDurationMs(duration: string | undefined): number | undefined {
  if (!duration) return undefined;
  const match = /^(\d+)(s|m|h|d)?$/.exec(duration.trim());
  if (!match) return undefined;
  const val = Number(match[1]);
  const unit = match[2] || 's';
  switch (unit) {
    case 's':
      return val * 1000;
    case 'm':
      return val * 60 * 1000;
    case 'h':
      return val * 60 * 60 * 1000;
    case 'd':
      return val * 24 * 60 * 60 * 1000;
    default:
      return undefined;
  }
}

let workerShuttingDown = false;
process.on('SIGTERM', () => {
  workerShuttingDown = true;
});
process.on('SIGINT', () => {
  workerShuttingDown = true;
});

export interface FormatAgyErrorOptions {
  elapsedMs?: number;
  printTimeoutMs?: number;
  signal?: NodeJS.Signals | string | null;
  exitCode?: number | null;
  isWorkerStopping?: boolean;
}

/** Turn an agy failure into a message worth showing the user. */
export function formatAgyError(status: string, text: string, opts?: FormatAgyErrorOptions): string {
  // If the process was terminated by SIGTERM / SIGKILL or during worker shutdown
  if (
    opts?.signal === 'SIGTERM' ||
    opts?.signal === 'SIGKILL' ||
    opts?.exitCode === 143 ||
    opts?.exitCode === 137 ||
    opts?.isWorkerStopping
  ) {
    const code = opts?.exitCode ?? (opts?.signal === 'SIGKILL' ? 137 : 143);
    const sig = opts?.signal ?? 'SIGTERM';
    return `exited with code ${code} (${sig})`;
  }

  const combined = `${status} ${text}`;

  // agy's own wording for hitting --print-timeout. On its own it reads like the
  // model stopped responding; in fact the turn was cut off by our own cap, and
  // the conversation survives, so say both.
  // Note: agy also emits "timeout waiting for response" on context cancellation
  // (e.g. premature tool exit, process kill or network drop). Only blame print-timeout
  // if the elapsed time actually approached our timeout budget.
  if (/timeout waiting for response/i.test(combined)) {
    const isRealPrintTimeout =
      opts?.elapsedMs === undefined ||
      opts?.printTimeoutMs === undefined ||
      opts.elapsedMs >= opts.printTimeoutMs * 0.8;

    if (isRealPrintTimeout) {
      return (
        'agy 這一輪超過 print-timeout 被中止（目前上限 ' +
        `${config.agyPrintTimeout}）。對話本身沒有遺失 —— 直接接著問就會從剛才的進度繼續；` +
        '若這類長任務很常見，調高 AGY_PRINT_TIMEOUT。'
      );
    }

    return `agy 執行過程被中斷或連線超時 (timeout waiting for response, exit ${opts?.exitCode ?? 1})`;
  }

  if (/^stalled-tool:/.test(text)) {
    return text.slice('stalled-tool:'.length).trim();
  }
  if (/RESOURCE_EXHAUSTED|quota|429/i.test(combined)) {
    const resets = /Resets in ([0-9hms]+)/i.exec(combined)?.[1];
    return resets
      ? `agy (Gemini) quota exhausted — resets in ${resets}.`
      : 'agy (Gemini) quota exhausted; try again later or switch models.';
  }
  if (
    /(?:502|503|504|Bad Gateway|Server Error)/i.test(combined) &&
    /(?:Eligibility check failed|request failed)/i.test(combined)
  ) {
    return 'Google 雲端伺服器暫時性異常 (HTTP 502/503 Server Error)，請稍候直接重新發送訊息即可。';
  }
  const cleanText = text
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleanText ? `agy failed (${status}): ${cleanText}` : `agy failed (${status})`;
}

export interface AgyInvokeOptions {
  channelJid?: string;
  model?: string;
  thinking?: ThinkingLevel;
  cwd?: string;
  signal?: AbortSignal;
  /** Synchronous queue generation/lease fence; checked before each snapshot. */
  isCurrent?: () => boolean;
  /** Serialized AttachmentMeta[], same contract as invokeAgent. */
  attachments?: string | null;
  onEvent?: (event: any) => void | Promise<void>;
}

/**
 * Failures of Google's model servers that pass by themselves: no capacity
 * (`UNAVAILABLE (code 503): No capacity available for model … please try
 * again in a minute`), a gateway error, a stream that went idle. Pi and Claude
 * Code retry these on their own; agy gives up on the first one.
 */
const PASSING_SERVER_FAILURE =
  /\bUNAVAILABLE\b|No capacity available|high traffic|try again in a minute|overloaded|\b50[0234]\b|Bad Gateway|Service Unavailable|Gateway Time-?out|stream idle timeout/i;
/** Waiting a minute does not fix these: quota, sign-in, a bad request. */
const LASTING_FAILURE =
  /RESOURCE_EXHAUSTED|quota|\b429\b|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT|sign in|not logged in/i;

/** Whether agy's own error text (never the model's reply) says the server will be back. */
export function isPassingAgyServerFailure(failure: string): boolean {
  return PASSING_SERVER_FAILURE.test(failure) && !LASTING_FAILURE.test(failure);
}

/**
 * agy checks --model against the model list it fetches when it starts. Right
 * after a boot that fetch times out (`agy models`: "timed out waiting for
 * available models"), the list is empty, and every model is refused:
 *   invalid model selection (--model "gemini-4-neon-high" --effort ""): model
 *   gemini-4-neon-high is not recognized as a known model or custom model in settings
 */
const UNKNOWN_MODEL = /is not recognized as a known model/i;

/**
 * Whether agy still offers this model, from a fresh `agy models`: undefined
 * when the list cannot be fetched (or comes back empty), which says agy is
 * not ready yet rather than that the model is gone.
 */
async function agyOffersModel(modelId: string): Promise<boolean | undefined> {
  if (!modelId) return undefined;
  try {
    const models = parseAgyModels(await runAgy(['models'], config.agyModelsTimeoutMs));
    if (!models.length) return undefined;
    modelCache = { loadedAt: Date.now(), models, failures: 0 };
    return models.some((model) => model.id === modelId);
  } catch (err: any) {
    logger.warn({ err: err.message }, 'agy model list still unavailable');
    return undefined;
  }
}

function describePassingFailure(failure: string): string {
  if (UNKNOWN_MODEL.test(failure)) return 'agy 還沒拿到模型清單（多半是剛開機、網路還沒好）';
  if (/No capacity available|high traffic|overloaded/i.test(failure)) return 'Google 的模型伺服器目前滿載';
  if (/stream idle timeout/i.test(failure)) return 'Google 的模型伺服器沒有回應';
  const code = /\b(50[0234])\b/.exec(failure)?.[1];
  return code ? `Google 的模型伺服器暫時出錯（${code}）` : 'Google 的模型伺服器暫時出錯';
}

/**
 * What a retry sends when agy already recorded the user's message before the
 * failure (it writes USER_INPUT first): sending the message again would put it
 * in the conversation twice.
 */
export const AGY_RETRY_CONTINUE =
  'PiWeb: your last attempt at the message above stopped on a temporary error from the model server, ' +
  'not because of anything you did. Carry on with that message now, from where it stopped; ' +
  'do not redo steps that already finished.';

/**
 * What PiWeb sends when agy's --print-timeout ends its output while the turn
 * is still running. Since agy 1.5.24 that timeout no longer stops the turn: it
 * reports `status: SUCCESS, finished_reason: print_timeout` with whatever text
 * the model had written so far ("Now I'll rebuild…"), stops printing, and
 * exits when stdin closes. Taking that as the reply ended a two-hour turn on a
 * sentence promising more work. A message on the still-open stdin joins the
 * running turn and agy prints again, through to the real result.
 */
export const AGY_KEEP_GOING =
  'PiWeb: this is not a new request. PiWeb\'s output window ended while you were still working on the request above, ' +
  'so it is checking in. Keep working on that request from where you are; do not restart steps that already finished, ' +
  'and do not answer this note.';

/** Whether agy's --print-timeout, not the end of the turn, produced this result. */
export function isPrintTimeoutResult(result: { finishedReason?: string; errorText?: string }): boolean {
  return result.finishedReason === 'print_timeout' || /\bprint timeout\b/i.test(result.errorText ?? '');
}

/** Whether agy recorded a message of this attempt in the conversation. */
function messageRecorded(conversationId: string | undefined, since: number): boolean {
  if (!conversationId) return false;
  // agy stamps steps to the second.
  const floor = Math.floor(since / 1000) * 1000 - 1000;
  const steps = readAgyTaskTranscript(conversationId);
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]?.type !== 'USER_INPUT') continue;
    const at = Date.parse(String(steps[i].created_at ?? ''));
    return Number.isFinite(at) && at >= floor;
  }
  return false;
}

/** Wait out a retry delay; false once the turn is stopped (a newer message, /pi stop) or lost. */
function waitToRetry(ms: number, opts: AgyInvokeOptions | undefined): Promise<boolean> {
  const stopped = () => Boolean(opts?.signal?.aborted || (opts?.isCurrent && !opts.isCurrent()));
  if (stopped()) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      clearInterval(watch);
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(!stopped()), ms);
    const watch = setInterval(() => {
      if (stopped()) finish(false);
    }, 5_000);
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run one turn through the agy CLI.
 *
 * Mirrors invokeAgent's contract (same AgentResult, same onEvent stream) so the
 * queue can swap between them on the model ref alone. A turn that fails on a
 * passing server error (503 no capacity) runs again after each of
 * AGY_RETRY_DELAYS, saying so in the transcript while it waits.
 */
export async function invokeAgy(
  channelFolder: string,
  userText: string,
  opts?: AgyInvokeOptions,
): Promise<AgentResult> {
  if (opts?.signal?.aborted || (opts?.isCurrent && !opts.isCurrent())) return { ok: false, text: '', aborted: true };

  // agy has its own file tools, so every upload — images included — is handed
  // over by absolute path rather than inlined into the prompt.
  let promptText = addAgyBridgeGuidance(unwrapUntilDoneGoal(userText));
  if (opts?.attachments) {
    try {
      const metas: AttachmentMeta[] = JSON.parse(opts.attachments);
      const messageId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const downloaded = await downloadAttachments(metas, channelFolder, messageId, opts.signal);
      for (const file of downloaded) {
        promptText += `\n[Uploaded file: ${file.filePath}]`;
      }
      if (downloaded.length > 0) {
        logger.info({ channelFolder, count: downloaded.length }, 'Attached files for agy');
      }
    } catch (err: any) {
      logger.warn({ err: err.message }, 'Failed to process attachments for agy');
    }
  }

  const delays = config.agyRetryDelaysMs;
  let recorded = false;
  let withoutEffort = false;
  for (let retry = 0; ; retry++) {
    const startedAt = Date.now();
    const attempt = await runAgyAttempt(
      channelFolder,
      recorded ? AGY_RETRY_CONTINUE : promptText,
      opts,
      withoutEffort,
    );
    const { result } = attempt;
    // A new model whose id fixes its effort in a way modelIdEncodesEffort does
    // not know yet: agy refuses the flags before it starts, so run it once more
    // without --effort rather than failing every turn on that model.
    if (!result.ok && !result.aborted && attempt.sentEffort && EFFORT_CONFLICT.test(attempt.failure)) {
      logger.warn({ channelFolder, model: opts?.model }, 'agy refused --effort for this model; running without it');
      withoutEffort = true;
      retry--;
      continue;
    }
    // A refused model id is only a lasting failure when agy's own list, read
    // now, lacks it; otherwise agy started before it could load the list.
    let listNotLoaded = false;
    if (!result.ok && !result.aborted && UNKNOWN_MODEL.test(attempt.failure)) {
      const modelId = opts?.model ? agyModelId(opts.model) : '';
      if ((await agyOffersModel(modelId)) === false) {
        return { ...result, error: `agy 已經沒有 ${modelId} 這個模型了，用 /model 換一個。` };
      }
      listNotLoaded = true;
    }
    if (result.ok || result.aborted || !(listNotLoaded || isPassingAgyServerFailure(attempt.failure))) return result;
    if (retry >= delays.length) {
      if (retry === 0) return result;
      return { ...result, error: `${result.error ?? ''}\n\n已自動重試 ${retry} 次，伺服器還是沒有恢復。`.trim() };
    }
    recorded = recorded || messageRecorded(attempt.conversationId, startedAt);
    const delayMs = delays[retry];
    logger.warn(
      { channelFolder, retry: retry + 1, of: delays.length, delayMs, failure: attempt.failure.slice(0, 300) },
      'agy hit a passing server error; retrying',
    );
    try {
      void opts?.onEvent?.({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_end',
          content:
            `⏳ ${describePassingFailure(attempt.failure)}，${humanizeDuration(delayMs)}後自動重試` +
            `（第 ${retry + 1}/${delays.length} 次）。\n` +
            '傳新訊息或 /pi stop 會取消重試。',
        },
      });
    } catch (err: any) {
      logger.warn({ err: err.message }, 'agy event handler failed');
    }
    if (!(await waitToRetry(delayMs, opts))) return { ok: false, text: '', aborted: true };
  }
}

interface AgyAttempt {
  result: AgentResult;
  /** agy's own error text, else its stderr — never the model's reply. Empty when killed. */
  failure: string;
  conversationId?: string;
  /** Whether this run passed --effort. */
  sentEffort: boolean;
}

/** One agy process for one message (plus its task reconciliation turns). */
async function runAgyAttempt(
  channelFolder: string,
  promptText: string,
  opts: AgyInvokeOptions | undefined,
  withoutEffort = false,
): Promise<AgyAttempt> {
  const modelRef = opts?.model || '';
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];

  const modelId = modelRef ? agyModelId(modelRef) : '';
  if (modelId) args.push('--model', modelId);

  const effort = opts?.thinking ? EFFORT_BY_THINKING[opts.thinking] : undefined;
  const sentEffort = Boolean(effort && !withoutEffort && !modelIdEncodesEffort(modelId));
  if (sentEffort) args.push('--effort', effort!);

  // Piweb has no UI for agy's interactive permission prompts; without this the
  // subprocess blocks forever on the first tool call.
  if (config.agySkipPermissions) args.push('--dangerously-skip-permissions');

  // Read per attempt: a first attempt that failed may have started the conversation.
  const conversationId = readAgyConversationId(channelFolder);
  if (conversationId) args.push('--conversation', conversationId);

  args.push('--print-timeout', config.agyPrintTimeout);

  // Keep stdin open while explicitly disclosed background tasks need reconciliation.
  // Closing print-mode stdin too early can cancel the AGY task executor.

  logger.debug(
    { bin: config.agyBin, model: modelRef, conversationId, channelFolder },
    'Spawning agy',
  );

  const turnStartedAt = Date.now();
  const printTimeoutMs = parseDurationMs(config.agyPrintTimeout) ?? 3_600_000;
  // Measured: each window's result came 30.0–30.1 s after the message for a 30s window.
  const printWindowSlackMs = Math.min(5_000, printTimeoutMs / 10);
  const turnLimitMs = parseDurationMs(config.agyTurnLimit) ?? 6 * 3_600_000;
  const attempt: AgyAttempt = { result: { ok: false, text: '' }, failure: '', sentEffort };

  await ensureFreshAgyToken().catch(() => undefined);

  attempt.result = await new Promise<AgentResult>((resolve) => {
    // detached makes agy a process-group leader so the whole group can be
    // signalled. agy's tools freely spawn long-lived grandchildren (it was seen
    // starting the nodriver browser daemon in the foreground); killing only agy
    // leaves those running, and they inherit its stdout.
    const proc = spawn(config.agyBin, args, {
      cwd: opts?.cwd || config.piCwd,
      env: {
        ...process.env,
        PIWEB_CHANNEL_JID: opts?.channelJid ?? '',
        PIWEB_CHANNEL_FOLDER: channelFolder,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });

    /** Signal the whole process group, falling back to the child alone. */
    const killTree = (signal: NodeJS.Signals) => {
      try {
        if (proc.pid) process.kill(-proc.pid, signal);
      } catch {
        try {
          proc.kill(signal);
        } catch {
          /* already gone */
        }
      }
    };

    const translate = createAgyEventTranslator();
    const commandTracker = createAgyCommandTracker(randomUUID());
    let reconciliationTurns = 0;
    const publishCommands = (commands: ReturnType<typeof commandTracker.consume>) => {
      for (const command of commands) emit({ type: 'agy_command_update', command });
    };
    // Which tool call is currently outstanding (ACTIVE with no DONE yet). A
    // wedged command is otherwise invisible — the row is already on screen with
    // no result, and nothing tells "slow" apart from "hung".
    let outstanding: { label: string; startedAt: number } | null = null;
    let stallWarned = false;
    let lineBuf = '';
    let assistantText = '';
    let finalText: string | undefined;
    let status = 'UNKNOWN';
    let agyErrorText = '';
    let seenConversationId = conversationId;
    let aborted = false;
    const errChunks: Buffer[] = [];
    const childWatchAbort = new AbortController();
    const watchedChildren = new Map<string, AgySubagentRecord>();
    const ownsTurn = () => !opts?.signal?.aborted && !childWatchAbort.signal.aborted && (opts?.isCurrent?.() ?? true);

    // The last result agy printed came from --print-timeout, not the end of the
    // turn: its text is partial. Cleared when a later result arrives.
    let cutOff = false;
    let keptGoing = 0;
    // The last result's finished_reason (absent when the turn ended normally).
    let finishedReason: string | undefined;
    // agy's print window runs from PiWeb's last message on its stdin. A window
    // that saw a model error (503, agy retrying it) ends labelled `error` with
    // that error's text, not `print_timeout`, and agy's stderr note for it is
    // not always written; when it ended still tells it from a failed turn.
    let lastInputAt = Date.now();
    const sendInput = (content: string) => {
      lastInputAt = Date.now();
      proc.stdin.write(JSON.stringify({ event: 'user', message: { content } }) + '\n');
    };
    // PiWeb's own cap on one turn ran out (AGY_TURN_LIMIT); said in the reply.
    let overTurnLimit = false;

    const stopTree = () => {
      childWatchAbort.abort();
      killTree('SIGTERM');
      // A grandchild that ignores SIGTERM would otherwise keep the group alive.
      setTimeout(() => killTree('SIGKILL'), 5_000).unref();
    };
    const onAbort = () => {
      aborted = true;
      stopTree();
    };
    opts?.signal?.addEventListener('abort', onAbort, { once: true });
    const lifetimeTimer = setTimeout(() => {
      overTurnLimit = true;
      stopTree();
    }, Math.max(turnLimitMs, printTimeoutMs));
    lifetimeTimer.unref();

    const emit = (event: AgyPiEvent) => {
      if (!opts?.onEvent) return;
      try {
        void opts.onEvent(event);
      } catch (err: any) {
        logger.warn({ err: err.message }, 'agy event handler failed');
      }
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let parsed: any;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }

      publishCommands(commandTracker.consume(parsed));
      const step = parsed?.step_update;
      if (step?.step_type === 'tool') {
        if (step.state === 'ACTIVE') {
          outstanding = {
            label: describeToolCall(
              String(step.tool_name || step.tool_info?.name || 'tool'),
              step.tool_info?.parameters,
            ),
            startedAt: Date.now(),
          };
          stallWarned = false;
        } else if (step.state === 'DONE') {
          outstanding = null;
        }
      }

      const translated = translate(parsed);
      for (const event of translated.events) emit(event);
      if (translated.conversationId) seenConversationId = translated.conversationId;
      if (translated.subagents?.length && ownsTurn()) {
        const children = translated.subagents.filter((child) => !watchedChildren.has(child.conversationId));
        for (const child of children) watchedChildren.set(child.conversationId, child);
        if (children.length) void watchAgySubagents(
          resolveChannelSessionDir(channelFolder),
          seenConversationId || String(step?.conversation_id || ''),
          children,
          { signal: childWatchAbort.signal, isCurrent: ownsTurn },
        ).catch((err: any) => {
          logger.warn(
            { err: err.message, channelFolder },
            'Failed to watch agy subagent transcript',
          );
        });
      }
      if (translated.textDelta) assistantText += translated.textDelta;
      if (translated.finalText !== undefined) finalText = translated.finalText;
      if (translated.status) status = translated.status;
      if (translated.errorText) agyErrorText = translated.errorText;
      if (parsed.event === 'result') {
        finishedReason = translated.finishedReason;
        // Each result speaks for its own window; an earlier window's error is history.
        agyErrorText = translated.errorText ?? '';
        const windowRanOut =
          finishedReason === 'error' && Date.now() - lastInputAt >= printTimeoutMs - printWindowSlackMs;
        cutOff = isPrintTimeoutResult(translated) || windowRanOut;
        answerResult();
      }
    };
    /** Keep the turn going, reconcile background tasks, or close stdin so agy exits. */
    const answerResult = () => {
      if (seenConversationId && ownsTurn()) publishCommands(commandTracker.observeTranscript(readAgyTaskTranscript(seenConversationId)));
      const pending = commandTracker.pending();
      // A tool call that has run through a whole print window is wedged (a
      // foreground daemon); keeping that turn going would only hold the
      // channel until AGY_TURN_LIMIT. Anything else is still working.
      const wedged = Boolean(outstanding && Date.now() - outstanding.startedAt >= printTimeoutMs);
      if (cutOff && !wedged && ownsTurn()) {
        keptGoing++;
        logger.info(
          { channelFolder, keptGoing, finishedReason, elapsedMs: Date.now() - turnStartedAt },
          'agy print window ended mid-turn; keeping the turn going',
        );
        sendInput(AGY_KEEP_GOING);
      } else if (!cutOff && status === 'SUCCESS' && pending.length && reconciliationTurns < 2 && ownsTurn()) {
        reconciliationTurns++;
        sendInput(
          'PiWeb completion reconciliation. Inspect existing tasks ' + pending.join(', ') +
          ' using manage_task Action=status. Do not rerun or relaunch any command. Wait for these existing tasks if still running. Report actual output, exit status or cancellation, then continue the original user request where appropriate. Do not promise a later reply.',
        );
      } else proc.stdin.end();
    };
    proc.stdin.on('error', (error) => {
      logger.warn({ error: error.message }, 'AGY input stream closed');
    });
    if (opts?.signal?.aborted) onAbort();
    else sendInput(promptText);

    proc.stdout.on('data', (chunk: Buffer) => {
      lineBuf += chunk.toString('utf8');
      let idx: number;
      while ((idx = lineBuf.indexOf('\n')) !== -1) {
        handleLine(lineBuf.slice(0, idx));
        lineBuf = lineBuf.slice(idx + 1);
      }
    });

    // Say so in the transcript while it is still happening, not only at the end.
    const stallTimer = setInterval(() => {
      if (!outstanding || stallWarned) return;
      const elapsed = Date.now() - outstanding.startedAt;
      if (elapsed < config.agyToolStallWarnMs) return;
      stallWarned = true;
      emit({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_end',
          content:
            `⏳ 這個工具呼叫已經執行 ${humanizeDuration(elapsed)} 還沒回應：\n` +
            `${outstanding.label}\n` +
            '常見原因是它啟動了不會自己結束的程式（例如前景啟動 daemon）。' +
            '可以用 /pi stop 中止這一輪。',
        },
      });
    }, 15_000);

    proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));

    proc.on('error', (err: any) => {
      clearTimeout(lifetimeTimer);
      publishCommands(commandTracker.finish());
      childWatchAbort.abort();
      clearInterval(stallTimer);
      opts?.signal?.removeEventListener('abort', onAbort);
      resolve({ ok: false, text: '', error: `Failed to spawn agy: ${err.message}` });
    });

    // `close` waits for every stdio pipe to close, and a surviving grandchild
    // holds agy's stdout open — that wedged a channel in "processing" for two
    // hours with no agy process left alive. `exit` fires on process exit
    // regardless, so settle on that and give trailing output a bounded window.
    let settled = false;
    proc.on('exit', (code, signal) => {
      if (settled) return;
      const finish = () => {
        if (settled) return;
        settled = true;
        finalize(code, signal);
      };
      // stdout usually ends before `exit`; a listener added now would never fire.
      if (proc.stdout.readableEnded) {
        finish();
        return;
      }
      let drained = false;
      proc.stdout.once('end', () => {
        drained = true;
        finish();
      });
      setTimeout(() => {
        if (!drained) {
          logger.warn(
            { channelFolder },
            'agy exited but stdout stayed open; a grandchild still holds it',
          );
        }
        finish();
      }, 2_000).unref();
    });

    const finalize = (code: number | null, signal: NodeJS.Signals | null = null) => {
      clearTimeout(lifetimeTimer);
      clearInterval(stallTimer);
      opts?.signal?.removeEventListener('abort', onAbort);
      if (lineBuf.trim()) handleLine(lineBuf);
      if (seenConversationId && ownsTurn()) publishCommands(commandTracker.observeTranscript(readAgyTaskTranscript(seenConversationId)));
      publishCommands(commandTracker.finish());
      // The queue still owns this turn here. Flush once, then retire every watcher
      // before returning and releasing its operation lease. Never infer lifecycle
      // completion from a child message such as "I will report later".
      try {
        if (ownsTurn() && watchedChildren.size) snapshotAgySubagents(
          resolveChannelSessionDir(channelFolder), seenConversationId || '', [...watchedChildren.values()],
        );
      } catch (err: any) {
        logger.warn({ err: err.message }, 'Final AGY child snapshot unavailable');
      } finally {
        childWatchAbort.abort();
      }

      // Persist the conversation id so the next turn in this channel resumes
      // the same agy thread. A brand-new conversation only becomes known here.
      if (!aborted && !opts?.signal?.aborted && (opts?.isCurrent?.() ?? true) && seenConversationId && seenConversationId !== conversationId) {
        try {
          writeAgyConversationId(channelFolder, seenConversationId);
        } catch (err: any) {
          logger.warn({ err: err.message, channelFolder }, 'Failed to persist agy conversation id');
        }
      }

      if (aborted) {
        resolve({ ok: false, text: '', aborted: true });
        return;
      }
      if (overTurnLimit) {
        // Not "aborted": nobody asked for it, so the reply must say so. Not the
        // SIGTERM wording either, which the queue answers by running the
        // message again from the start.
        let error =
          `agy 這一輪已經跑到 PiWeb 的上限（AGY_TURN_LIMIT=${config.agyTurnLimit}），PiWeb 先停下了它。` +
          '對話沒有遺失 —— 傳「continue」會從剛才的進度接著做。';
        if (outstanding) {
          error +=
            `\n\n最後一個沒有回應的工具呼叫（已執行 ${humanizeDuration(Date.now() - outstanding.startedAt)}）：\n` +
            outstanding.label;
        }
        resolve({ ok: false, text: '', error });
        return;
      }

      const text = convertLocalMediaLinks(
        (finalText ?? assistantText).trim(),
        opts?.cwd || config.piCwd,
      );
      const stderrText = Buffer.concat(errChunks).toString('utf8').trim();

      // A result from --print-timeout says SUCCESS too, but its text stops
      // mid-work ("Now I'll rebuild…"): never deliver it as the answer.
      // So does a turn agy ended early on an error, and its exit code is 0.
      const endedEarly = finishedReason === 'error' || finishedReason === 'interrupted';
      if (!cutOff && !endedEarly && (status === 'SUCCESS' || (code === 0 && text))) {
        resolve({ ok: true, text });
        return;
      }

      attempt.conversationId = seenConversationId;
      // A killed agy is the queue's to handle (it re-queues SIGTERM/SIGKILL).
      // A turn stopped on a wedged tool call is not retried either, even when
      // that window also saw a 503: the retry would start the call again.
      if (!signal && !workerShuttingDown && !cutOff) attempt.failure = agyErrorText || stderrText;
      const elapsedMs = Date.now() - turnStartedAt;
      // Cut off by --print-timeout with a tool call wedged the whole window
      // (the one case that is not kept going). A kill keeps formatAgyError's
      // SIGTERM wording, which the queue re-runs.
      const stoppedAtPrintTimeout = cutOff && !signal && !workerShuttingDown;
      let error = stoppedAtPrintTimeout
        ? `agy 這一輪在 ${config.agyPrintTimeout} 內沒有做完，PiWeb 停下了它` +
          (outstanding ? '：一個工具呼叫跑了整段時間都沒有回應。' : '。') +
          '對話沒有遺失 —— 傳「continue」會從剛才的進度接著做。'
        : formatAgyError(status === 'UNKNOWN' ? `exit ${code}` : status, agyErrorText || stderrText || text, {
            elapsedMs,
            printTimeoutMs,
            signal,
            exitCode: code,
            isWorkerStopping: workerShuttingDown,
          });
      // The single most useful fact about a stalled turn is which call never
      // returned; without it the user is left guessing at a wall of tool rows.
      if (outstanding) {
        error +=
          `\n\n最後一個沒有回應的工具呼叫（已執行 ${humanizeDuration(Date.now() - outstanding.startedAt)}）：\n` +
          outstanding.label;
      }
      resolve({ ok: false, text, error });
    };
  });
  return attempt;
}
