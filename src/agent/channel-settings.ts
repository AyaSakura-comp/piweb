import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.js';
import {
  isThinkingLevel,
  listAvailableModels,
  resolveModelReference,
  resolveThinkingForModel,
  type AvailableModelInfo,
} from './model-catalog.js';
import { resolvePiSpawn } from './invoke.js';
import { getModeModelDefault, getModeThinkingDefault } from '../db.js';
import type { ChannelKind, RegisteredChannel, ThinkingLevel } from '../types.js';

export interface EffectiveChannelSettings {
  rawModelRef: string;
  displayModel: string;
  modelInfo: AvailableModelInfo | undefined;
  modelSource: 'override' | 'default' | 'pi runtime default';
  requestedThinking: ThinkingLevel;
  effectiveThinking: ThinkingLevel;
  hasManagedThinking: boolean;
  thinkingSource: 'override' | 'default' | 'pi runtime default';
  thinkingAdjusted: boolean;
  thinkingAdjustmentMessage?: string;
  effectiveCwd: string;
  cwdSource: 'override' | 'default';
}

export interface PiRuntimeDefaults {
  modelRef: string;
  thinking: ThinkingLevel;
}

/**
 * Resolve a fresh Pi runtime snapshot without creating or continuing history.
 *
 * Life must not trust settings captured by its warm `--continue` process: the
 * configured Pi binary can register providers and alter defaults at startup.
 * This probe uses the same cwd, environment, configured model/thinking and
 * extra flags as a real turn, then asks that runtime for get_state over RPC.
 */
export async function probePiRuntimeDefaults(
  channel: Pick<RegisteredChannel, 'jid' | 'folder'>,
  options: {
    signal?: AbortSignal;
    /** Test override; production probes retain the 15-second limit. */
    timeoutMs?: number;
    /** Test override; production gives Pi one second to honor SIGTERM. */
    terminateGraceMs?: number;
  } = {},
): Promise<PiRuntimeDefaults> {
  if (options.signal?.aborted) throw new Error('Life runtime-default probe aborted');

  const args = ['--mode', 'rpc', '--no-session'];
  if (config.piModel) args.push('--model', config.piModel);
  if (config.piThinking) args.push('--thinking', config.piThinking);
  if (config.piExtraFlags) args.push(...config.piExtraFlags.split(/\s+/).filter(Boolean));

  const timeoutMs = options.timeoutMs ?? 15_000;
  const terminateGraceMs = options.terminateGraceMs ?? 1_000;
  const { bin, args: spawnArgs } = resolvePiSpawn(config.piBin, args);
  return new Promise<PiRuntimeDefaults>((resolve, reject) => {
    const proc = spawn(bin, spawnArgs, {
      cwd: config.piCwd,
      env: {
        ...process.env,
        PIWEB_CHANNEL_JID: channel.jid,
        PIWEB_CHANNEL_FOLDER: channel.folder,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let closed = false;
    let killTimer: NodeJS.Timeout | undefined;
    let outcome: { error?: Error; value?: PiRuntimeDefaults } | undefined;

    const onAbort = () => {
      const error = new Error('Life runtime-default probe aborted');
      // A valid response only becomes success after the child closes. Abort
      // retains ownership through that teardown window and overrides the
      // pending success without starting a second termination sequence.
      if (outcome && !outcome.error && !closed) {
        outcome = { error };
        return;
      }
      requestCompletion(error);
    };
    const timer = setTimeout(
      () => requestCompletion(new Error('Timed out while resolving Life runtime defaults from Pi')),
      timeoutMs,
    );
    timer.unref();

    function settleAfterClose(): void {
      if (!closed || !outcome) return;
      if (killTimer) clearTimeout(killTimer);
      if (outcome.error) reject(outcome.error);
      else resolve(outcome.value!);
    }

    function requestCompletion(error?: Error, value?: PiRuntimeDefaults): void {
      if (outcome) return;
      outcome = { error, value };
      clearTimeout(timer);

      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill('SIGTERM');
        } catch {
          // A concurrent exit is observed by `close` below.
        }
        killTimer = setTimeout(() => {
          if (proc.exitCode !== null || proc.signalCode !== null) return;
          try {
            proc.kill('SIGKILL');
          } catch {
            // A concurrent exit is observed by `close` below.
          }
        }, Math.max(0, terminateGraceMs));
        killTimer.unref();
      }
      settleAfterClose();
    }

    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      let newline: number;
      while ((newline = stdout.indexOf('\n')) >= 0) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        if (!line) continue;

        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          message.type !== 'response' ||
          message.command !== 'get_state' ||
          message.id !== 'life-defaults'
        ) {
          continue;
        }
        if (!message.success) {
          requestCompletion(new Error(message.error || 'Pi could not resolve Life runtime defaults'));
          return;
        }

        const provider = message.data?.model?.provider;
        const model = message.data?.model?.id;
        const thinking = message.data?.thinkingLevel;
        if (
          typeof provider !== 'string' ||
          !provider.trim() ||
          typeof model !== 'string' ||
          !model.trim() ||
          !isThinkingLevel(thinking)
        ) {
          requestCompletion(new Error('Pi returned no authenticated default model for Life'));
          return;
        }
        requestCompletion(undefined, { modelRef: `${provider}/${model}`, thinking });
        return;
      }
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.stdin.on('error', (error) => requestCompletion(error));
    proc.on('error', (error) => requestCompletion(error));
    proc.on('close', (code, signal) => {
      closed = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (!outcome) {
        const detail = stderr.trim();
        outcome = {
          error: new Error(
            `Pi default probe exited with ${code ?? signal ?? 'unknown status'}${
              detail ? `: ${detail}` : ''
            }`,
          ),
        };
      }
      settleAfterClose();
    });

    if (!outcome) {
      proc.stdin.end(`${JSON.stringify({ id: 'life-defaults', type: 'get_state' })}\n`);
    }
  });
}

/** A probe result older than this is still used, but refreshed in the background. */
const LIFE_DEFAULTS_REFRESH_MS = 10 * 60_000;

let lifeDefaultsCache: { key: string; value: PiRuntimeDefaults; at: number } | undefined;
let lifeDefaultsRefreshing = false;

/**
 * What a probe's answer depends on that piweb can see: the Pi invocation and
 * Pi's own settings, model and sign-in files (mtime + size). Any change makes
 * the next Life turn probe again before it starts.
 */
function lifeDefaultsKey(): string {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  const stamp = (name: string): string => {
    try {
      const stats = statSync(join(dir, name));
      return `${stats.mtimeMs}:${stats.size}`;
    } catch {
      return '-';
    }
  };
  return JSON.stringify([
    config.piBin,
    config.piModel,
    config.piThinking,
    config.piExtraFlags,
    config.piCwd,
    dir,
    stamp('settings.json'),
    stamp('models.json'),
    stamp('auth.json'),
  ]);
}

/** Test hook: forget the cached Life defaults. */
export function clearLifeRuntimeDefaultsCache(): void {
  lifeDefaultsCache = undefined;
}

/**
 * Pi's runtime defaults for Life without a probe on every turn: the last
 * answer is reused while the files and settings it came from are unchanged
 * (a probe starts a whole Pi, ~0.7 s). After LIFE_DEFAULTS_REFRESH_MS it is
 * still used once more while a background probe refreshes it, so an extension
 * that changes Pi's defaults on its own is noticed within minutes.
 */
export async function resolveLifeRuntimeDefaults(
  channel: Pick<RegisteredChannel, 'jid' | 'folder'>,
  options: { signal?: AbortSignal; forceRefresh?: boolean } = {},
): Promise<PiRuntimeDefaults> {
  const key = lifeDefaultsKey();
  const cached = lifeDefaultsCache;
  if (!options.forceRefresh && cached?.key === key) {
    if (Date.now() - cached.at >= LIFE_DEFAULTS_REFRESH_MS && !lifeDefaultsRefreshing) {
      lifeDefaultsRefreshing = true;
      void probePiRuntimeDefaults(channel)
        .then((value) => {
          if (lifeDefaultsCache?.key === key) lifeDefaultsCache = { key, value, at: Date.now() };
        })
        .catch(() => {
          // A failed refresh drops the stale answer: the next turn probes and
          // fails closed itself instead of reusing what Pi no longer offers.
          if (lifeDefaultsCache?.key === key) lifeDefaultsCache = undefined;
        })
        .finally(() => {
          lifeDefaultsRefreshing = false;
        });
    }
    return cached.value;
  }
  const value = await probePiRuntimeDefaults(channel, { signal: options.signal });
  // Keyed by the files as they were before the probe: one that changed while
  // it ran makes the next turn probe again.
  lifeDefaultsCache = { key, value, at: Date.now() };
  return value;
}

export const LIFE_DEFAULT_THINKING: ThinkingLevel = 'low';

/**
 * A mode's level when neither the session nor Settings picked one: Life runs
 * low (quick everyday chat) rather than Pi's runtime default; ordinary
 * sessions run PI_THINKING, '' (Pi's own default) when it is unset.
 */
export function builtinModeThinking(kind: ChannelKind): ThinkingLevel | '' {
  if (kind === 'life') return LIFE_DEFAULT_THINKING;
  return config.piThinking && isThinkingLevel(config.piThinking) ? config.piThinking : '';
}

/** The level a session with none of its own runs with: Settings' default for its mode, else the built-in one. */
export function modeDefaultThinking(kind: ChannelKind): ThinkingLevel | '' {
  return getModeThinkingDefault(kind) || builtinModeThinking(kind);
}

export function getDesiredThinkingLevel(channel: RegisteredChannel): ThinkingLevel {
  if (channel.thinkingOverride) return channel.thinkingOverride;
  return modeDefaultThinking(channel.kind ?? 'standard') || 'off';
}

/**
 * Settings' default model for a mode, while the worker's catalog still offers
 * it: a model that went away (a signed-out subscription, a removed provider)
 * falls back to Pi's default instead of failing every turn. An empty catalog
 * (the worker still starting) cannot tell, so the choice stands.
 */
export function modeDefaultModel(
  kind: ChannelKind,
  models: AvailableModelInfo[] = listAvailableModels(),
): string {
  const ref = getModeModelDefault(kind);
  if (!ref || (models.length > 0 && !resolveModelReference(ref, models))) return '';
  return ref;
}

/**
 * The model a session is set to: its own pick, else its mode's default
 * (Settings), else PI_MODEL. '' = Pi's runtime default, which Life resolves
 * with probePiRuntimeDefaults. Life has no model of its own.
 */
export function configuredModelRef(
  channel: RegisteredChannel,
  models?: AvailableModelInfo[],
): string {
  if (channel.kind === 'life') return modeDefaultModel('life', models);
  return channel.modelOverride || modeDefaultModel('standard', models) || config.piModel || '';
}

export async function computeEffectiveChannelSettings(
  channel: RegisteredChannel,
  options: {
    forceRefresh?: boolean;
    lifeDefaults?: PiRuntimeDefaults;
    signal?: AbortSignal;
  } = {},
): Promise<EffectiveChannelSettings> {
  const models = listAvailableModels({ forceRefresh: options.forceRefresh ?? false });
  const configuredModel = configuredModelRef(channel, models);
  // Life with no Settings model asks Pi which model its default is now.
  const lifeDefaults =
    channel.kind === 'life' && !configuredModel
      ? (options.lifeDefaults ??
        (await resolveLifeRuntimeDefaults(channel, {
          signal: options.signal,
          forceRefresh: options.forceRefresh,
        })))
      : undefined;

  const rawModelRef = configuredModel || lifeDefaults?.modelRef || '';
  const modelInfo = rawModelRef ? resolveModelReference(rawModelRef, models) : undefined;
  const modeDefault = modeDefaultThinking(channel.kind ?? 'standard');
  const hasManagedThinking = Boolean(channel.thinkingOverride || modeDefault);
  // Both a mode's default and an explicit override are clamped to what the
  // resolved model supports.
  const desiredThinking = getDesiredThinkingLevel(channel);
  const thinkingResolution = resolveThinkingForModel(modelInfo, desiredThinking);
  const effectiveCwd = channel.kind === 'life' ? config.piCwd : channel.cwdOverride || config.piCwd;
  const cwdSource: EffectiveChannelSettings['cwdSource'] =
    channel.kind !== 'life' && channel.cwdOverride ? 'override' : 'default';

  let modelSource: EffectiveChannelSettings['modelSource'];
  if (channel.kind === 'life') modelSource = 'default';
  else if (channel.modelOverride) modelSource = 'override';
  else if (configuredModel) modelSource = 'default';
  else modelSource = 'pi runtime default';

  let thinkingSource: EffectiveChannelSettings['thinkingSource'];
  if (channel.thinkingOverride) thinkingSource = 'override';
  else if (modeDefault) thinkingSource = 'default';
  else thinkingSource = 'pi runtime default';

  return {
    rawModelRef,
    displayModel: modelInfo?.ref || rawModelRef || '(pi runtime default)',
    modelInfo,
    modelSource,
    requestedThinking: thinkingResolution.requested,
    effectiveThinking: thinkingResolution.effective,
    hasManagedThinking,
    thinkingSource,
    thinkingAdjusted: thinkingResolution.adjusted,
    thinkingAdjustmentMessage: thinkingResolution.adjusted
      ? buildThinkingAdjustmentMessage(
          thinkingResolution.requested,
          thinkingResolution.effective,
          modelInfo,
        )
      : undefined,
    effectiveCwd,
    cwdSource,
  };
}

export function buildThinkingAdjustmentMessage(
  requested: ThinkingLevel,
  effective: ThinkingLevel,
  model: AvailableModelInfo | undefined,
): string {
  if (!model) {
    return `Requested ${requested}, but the current model could not be resolved. Effective level is ${effective}.`;
  }
  if (!model.reasoning && requested !== 'off') {
    return `${model.ref} does not support reasoning, so thinking was reduced from ${requested} to off.`;
  }
  if (requested === 'xhigh' && effective === 'high') {
    return `${model.ref} does not support xhigh, so thinking was reduced from xhigh to high.`;
  }
  return `Thinking was adjusted from ${requested} to ${effective}.`;
}
