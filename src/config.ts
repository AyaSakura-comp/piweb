import { parse } from 'dotenv';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';

const DEFAULT_CONFIG_PATH = defaultConfigPath();
const DEFAULT_DATA_DIR = defaultDataDir();
const LEGACY_ENV_PATH = resolve(process.cwd(), '.env');
const CONFIG_SOURCE = buildConfigSource();

function defaultConfigPath(): string {
  switch (process.platform) {
    case 'win32':
      return resolve(
        process.env.APPDATA || resolve(homedir(), 'AppData/Roaming'),
        'piweb/config.env',
      );
    case 'darwin':
      return resolve(homedir(), 'Library/Application Support/piweb/config.env');
    default:
      return resolve(homedir(), '.config', 'piweb', 'config.env');
  }
}

export function defaultDataDir(): string {
  switch (process.platform) {
    case 'win32':
      return resolve(process.env.LOCALAPPDATA || resolve(homedir(), 'AppData/Local'), 'piweb');
    case 'darwin':
      return resolve(homedir(), 'Library/Application Support/piweb');
    default:
      return resolve(homedir(), '.local/share', 'piweb');
  }
}

/**
 * Defaults that differ between the two hosts this checkout runs on. An explicit
 * value in config.env or the environment always wins; these only fill gaps.
 *
 * - Linux (the original host): web tier in Docker + worker under systemd,
 *   Tailscale identity headers from the sidecar, Breeze ASR and agy installed.
 * - macOS (Mac mini): `piweb.js all` under launchd (SQLite locks do not cross
 *   Docker Desktop/OrbStack's VM bind mount, so web and worker must be one host
 *   process), Tailscale in a container that proxies in without identity
 *   headers, no Breeze ASR, Homebrew binaries that launchd's PATH lacks, and
 *   the Mac mini home-screen icon. agy (Homebrew cask or ~/.local/bin) is
 *   offered whenever its binary is installed.
 */
export interface PlatformDefaults {
  embeddedWorker: boolean;
  trustTailscaleIdentity: boolean;
  voiceAsrEnabled: boolean;
  agyEnabled: boolean;
  iconSet: string;
  tmuxBin: string;
  claudeBin: string;
  agyBin: string;
  /** Where agy keeps its Google sign-in: a token file (Linux) or the login Keychain (macOS). */
  agyCredentialStore: 'file' | 'keychain';
  /** macmon (Apple Silicon, no root) for the Neural Engine's power; '' = not read. */
  macmonBin: string;
}

/** First candidate that exists, else the bare name (resolved through PATH). */
function firstExisting(
  candidates: string[],
  fallback: string,
  exists: (path: string) => boolean,
): string {
  return candidates.find((candidate) => exists(candidate)) ?? fallback;
}

export function platformDefaults(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  exists: (path: string) => boolean = existsSync,
): PlatformDefaults {
  // systemd and launchd both start without ~/.local/bin, where the Claude Code
  // and agy installers put their binaries.
  const claudeBin = firstExisting([resolve(home, '.local/bin/claude')], 'claude', exists);
  if (platform === 'darwin') {
    const macAgyCandidates = [
      resolve(home, '.local/bin/agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    ];
    const macAgy = macAgyCandidates.find((candidate) => exists(candidate));
    return {
      embeddedWorker: true,
      trustTailscaleIdentity: false,
      voiceAsrEnabled: false,
      agyEnabled: macAgy !== undefined,
      iconSet: 'piweb-mini',
      tmuxBin: firstExisting(['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux'], 'tmux', exists),
      claudeBin,
      agyBin: macAgy ?? 'agy',
      agyCredentialStore: 'keychain',
      macmonBin: firstExisting(['/opt/homebrew/bin/macmon', '/usr/local/bin/macmon'], '', exists),
    };
  }
  const agyBin = firstExisting([resolve(home, '.local/bin/agy')], 'agy', exists);
  return {
    embeddedWorker: false,
    trustTailscaleIdentity: true,
    voiceAsrEnabled: true,
    agyEnabled: true,
    iconSet: '',
    tmuxBin: 'tmux',
    claudeBin,
    agyBin,
    agyCredentialStore: 'file',
    macmonBin: '',
  };
}

const PLATFORM = platformDefaults();

export function resolveConfigPath(): string {
  const configuredPath = process.env.PIDG_CONFIG?.trim() ?? '';
  if (configuredPath) {
    return resolveUserPath(configuredPath);
  }

  return DEFAULT_CONFIG_PATH;
}

function resolveUserPath(inputPath: string): string {
  const expanded = expandHome(inputPath.trim());
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

function expandHome(inputPath: string): string {
  if (inputPath === '~') {
    return homedir();
  }

  if (inputPath.startsWith('~/')) {
    return resolve(homedir(), inputPath.slice(2));
  }

  return inputPath;
}

function readEnvValue(key: string): string | undefined {
  return CONFIG_SOURCE[key];
}

function buildConfigSource(): Record<string, string> {
  return {
    ...loadEnvFile(LEGACY_ENV_PATH),
    ...loadEnvFile(resolveConfigPath()),
    ...readProcessEnv(),
  };
}

function loadEnvFile(filePath: string): Record<string, string> {
  try {
    return parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    if (isMissingFileError(error)) {
      return {};
    }

    throw error;
  }
}

function readProcessEnv(): Record<string, string> {
  const values: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      values[key] = value;
    }
  }

  return values;
}

function isMissingFileError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function env(key: string, fallback = ''): string {
  return (readEnvValue(key) ?? '').trim() || fallback;
}

function envInt(key: string, fallback: number, opts: { min?: number } = {}): number {
  const raw = env(key);
  if (!raw) return fallback;

  const v = Number.parseInt(raw, 10);
  if (Number.isNaN(v)) return fallback;
  if (opts.min !== undefined && v < opts.min) return fallback;
  return v;
}

/** "15s,30s,2m" → [15000, 30000, 120000]; "off" → []. Unreadable entries are skipped. */
export function parseRetryDelays(raw: string): number[] {
  if (/^(off|none|no|false|0)$/i.test(raw.trim())) return [];
  const delays: number[] = [];
  for (const part of raw.split(',')) {
    const match = /^(\d+)(ms|s|m)?$/.exec(part.trim());
    if (!match) continue;
    const value = Number(match[1]);
    delays.push(match[2] === 'ms' ? value : match[2] === 'm' ? value * 60_000 : value * 1000);
  }
  return delays.slice(0, 10);
}

function envBool(key: string, fallback: boolean): boolean {
  const v = env(key).toLowerCase();
  if (!v) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v);
}

const VALID_CHANNEL_POLICIES = ['open', 'open-trigger', 'allowlist'] as const;
type ChannelPolicy = (typeof VALID_CHANNEL_POLICIES)[number];

function parseChannelPolicy(value: string): ChannelPolicy {
  if ((VALID_CHANNEL_POLICIES as readonly string[]).includes(value)) {
    return value as ChannelPolicy;
  }
  return 'allowlist';
}

export const config = {
  /** Discord bot token (required) */
  discordToken: env('DISCORD_BOT_TOKEN'),

  /** Pi binary path */
  piBin: env('PI_BIN', 'pi'),

  /**
   * Persistent interactive Claude Code bridge. Disabled by default so adding
   * the adapter cannot alter an existing Pi/Agy deployment until explicitly
   * enabled on the host worker.
   */
  claudeTmuxEnabled: envBool('CLAUDE_TMUX_ENABLED', false),
  claudeTmuxBin: env('CLAUDE_TMUX_BIN', PLATFORM.claudeBin),
  claudeTmuxTmuxBin: env('CLAUDE_TMUX_TMUX_BIN', PLATFORM.tmuxBin),
  claudeTmuxPollMs: envInt('CLAUDE_TMUX_POLL_MS', 150, { min: 10 }),
  claudeTmuxStartupTimeoutMs: envInt('CLAUDE_TMUX_STARTUP_TIMEOUT_MS', 30_000, {
    min: 1_000,
  }),
  claudeTmuxTurnTimeoutMs: envInt('CLAUDE_TMUX_TURN_TIMEOUT_MS', 60 * 60 * 1_000, {
    min: 10_000,
  }),

  /**
   * Google Antigravity (`agy`) bridge. When enabled, `agy models` are offered
   * as `agy/<id>` refs and every turn on such a model is delegated to the agy
   * CLI instead of pi.
   */
  agyEnabled: envBool('AGY_ENABLED', PLATFORM.agyEnabled),

  /** agy binary path */
  agyBin: env('AGY_BIN', PLATFORM.agyBin),
  /** 'file' (~/.gemini/antigravity-cli/antigravity-oauth-token) or 'keychain'
   *  (macOS login Keychain, service gemini / account antigravity). An explicit
   *  AGY_TOKEN_PATH always means the file. */
  agyCredentialStore: (env('AGY_CREDENTIAL_STORE', PLATFORM.agyCredentialStore) === 'keychain'
    ? 'keychain'
    : 'file') as 'file' | 'keychain',

  /** macmon, which reads the Apple Neural Engine's power for Host metrics
   *  without root (`brew install macmon`); empty on Linux, which has sysfs. */
  macmonBin: env('MACMON_BIN', PLATFORM.macmonBin),

  /** tmux for agy's own /btw, which only its TUI runs (src/agent/agy-btw.ts) */
  agyTmuxBin: env('AGY_TMUX_BIN', PLATFORM.tmuxBin),

  /** Timeout for the `agy models` catalog probe */
  agyModelsTimeoutMs: envInt('AGY_MODELS_TIMEOUT_MS', 20000, { min: 1000 }),

  /**
   * Passed to agy as --print-timeout (agy's own default is 5m).
   *
   * A deliberate middle ground. 15m was too short: it ended a legitimate
   * multi-step deploy at exactly 900s. But unbounded is worse — agy can launch
   * a foreground daemon that never exits (observed: it started the nodriver
   * browser server without detaching, and run_command waited on it forever), and
   * a long cap turns that into a session locked up for hours. 60m covers real
   * work while still self-healing from a wedged tool.
   *
   * Since agy 1.5.24 it no longer ends the turn: agy prints a partial result
   * (`finished_reason: print_timeout`) and stops printing. PiWeb then keeps the
   * turn going (AGY_KEEP_GOING in src/agent/agy.ts) unless a tool call has run
   * through the whole window, which is the wedged case this cap is for.
   */
  agyPrintTimeout: env('AGY_PRINT_TIMEOUT', '60m'),

  /**
   * The longest one agy turn may run, however many print windows it is kept
   * going through; PiWeb then stops it and says so in the reply ("continue"
   * picks it up). Long optimisation runs here take two hours and more.
   */
  agyTurnLimit: env('AGY_TURN_LIMIT', '6h'),

  /**
   * How long a single agy tool call may run before the transcript says so.
   * Without this a wedged command is invisible: the tool row is already on
   * screen with no result, and nothing distinguishes "slow" from "hung".
   */
  agyToolStallWarnMs: envInt('AGY_TOOL_STALL_WARN_MS', 120_000, { min: 5_000 }),

  /**
   * Waits before running an agy turn again after Google's servers failed it
   * in a way that passes (503 "No capacity available … try again in a
   * minute", 502/504, a stream gone idle): one retry per entry. `off` = none.
   */
  agyRetryDelaysMs: parseRetryDelays(env('AGY_RETRY_DELAYS', '15s,30s,60s,120s')),

  /**
   * agy blocks on interactive tool-permission prompts, and Piweb has no UI to
   * answer them, so auto-approval is on by default. Turning it off makes any
   * tool-using agy turn hang until --print-timeout.
   */
  agySkipPermissions: envBool('AGY_SKIP_PERMISSIONS', true),

  /**
   * Stream the assistant's reply into the UI as it is generated, instead of
   * posting it only when the turn finishes. Costs one small SQLite write per
   * 150ms of output.
   */
  streamPartialText: envBool('STREAM_PARTIAL_TEXT', true),

  /** Default model for pi */
  piModel: env('PI_MODEL'),

  /** Thinking level for pi */
  piThinking: env('PI_THINKING'),

  /** Base directory for per-channel session folders */
  sessionsDir: env('SESSIONS_DIR', resolve(DEFAULT_DATA_DIR, 'sessions')),

  /** Days to retain archived sessions (0 = never clean) */
  archiveRetentionDays: envInt('ARCHIVE_RETENTION_DAYS', 30, { min: 0 }),

  /** SQLite database path */
  dbPath: env('DB_PATH', resolve(DEFAULT_DATA_DIR, 'gateway.db')),

  /**
   * Private key that opens the login details sent from the composer (🔑). Only
   * the host worker reads it; it lives beside config.env, outside the data
   * directory the web container mounts, so the web tier can seal details with
   * the public key but never open them. See docs/login-secrets.md.
   */
  secretKeyPath: env('SECRET_KEY_PATH', resolve(dirname(DEFAULT_CONFIG_PATH), 'secret-key.pem')),

  /**
   * Where a turn's opened login details wait for its agent. Empty = the user's
   * runtime dir ($XDG_RUNTIME_DIR/piweb-secrets, RAM on Linux), else the temp dir.
   */
  secretsRuntimeDir: env('SECRETS_RUNTIME_DIR', ''),

  /** Bot trigger name (default: bot's own display name) */
  triggerName: env('TRIGGER_NAME', 'pi'),

  /** Max concurrent agent invocations */
  maxConcurrency: envInt('MAX_CONCURRENCY', 3, { min: 1 }),

  /** Max scheduled tasks enqueued per scheduler tick */
  maxScheduledConcurrency: envInt('MAX_SCHEDULED_CONCURRENCY', 1, { min: 1 }),

  /**
   * Poll interval for message queue (ms). The web tier only writes a row, so
   * this is how long a sent message can wait before the worker sees it; one
   * poll is three indexed queries (~4 µs), so a short interval costs nothing.
   */
  pollInterval: envInt('POLL_INTERVAL_MS', 100, { min: 1 }),

  /** Graceful shutdown timeout before aborting in-flight tasks (ms) */
  shutdownTimeoutMs: envInt('SHUTDOWN_TIMEOUT_MS', 15_000, { min: 0 }),

  /** Log level */
  logLevel: env('LOG_LEVEL', 'info'),

  /** Working directory for pi agent */
  piCwd: env('PI_CWD', homedir()),

  /** Extra pi flags (space-separated) */
  piExtraFlags: env('PI_EXTRA_FLAGS'),

  /**
   * When a triggering message lands in a top-level guild text channel, spin up
   * a thread off that message and route the conversation into it. Follow-ups
   * inside the thread don't need to re-trigger. DMs are unaffected (no threads).
   */
  autoThread: envBool('AUTO_THREAD', false),

  /**
   * When a new message arrives while pi is still processing an earlier one in
   * the same channel, interrupt the in-flight run (SIGTERM the pi subprocess —
   * "pi stop") and process the new message instead, replying `interrupt` to
   * acknowledge. When false, new messages queue and wait for the current run to
   * finish (the original serial behaviour).
   */
  interruptOnNewMessage: envBool('INTERRUPT_ON_NEW_MESSAGE', true),

  /**
   * Run pi as a persistent `--mode rpc` session per channel instead of a
   * one-shot `pi -p` per message. Lets a new message that arrives mid-turn be
   * *steered* into the running turn (redirect the agent in-flight) rather than
   * killing the process. When false, the gateway uses the original one-shot
   * print-mode path (and INTERRUPT_ON_NEW_MESSAGE's kill-based interrupt).
   */
  rpcSteer: envBool('RPC_STEER', false),

  /**
   * Idle timeout (ms) after which a persistent RPC session is shut down to free
   * memory. The next message respawns it (pi --continue reloads the session).
   */
  rpcIdleTimeoutMs: envInt('RPC_IDLE_TIMEOUT_MS', 600000),

  /**
   * Keep a warm Pi RPC process for Life (with RPC_STEER): started ahead of the
   * first message and kept between turns. When idle it releases its channel
   * lease (so New Life is not blocked) and exits once New Life replaces its
   * folder. After RPC_IDLE_TIMEOUT_MS idle it is recycled and started again.
   * False restores the old behavior: a fresh Pi process for every Life turn.
   */
  lifeRpcResident: envBool('LIFE_RPC_RESIDENT', true),

  /**
   * Also keep a warm Pi RPC process ready for this many standard sessions on
   * a Pi model (the most recently messaged in the last day; agy/Claude Code
   * sessions have their own processes). Each idle Pi is ~190 MB. A warm
   * standard session holds its lease as before and is recycled after
   * RPC_IDLE_TIMEOUT_MS. 0 = only sessions used in the last RPC_IDLE_TIMEOUT_MS
   * stay warm, as before.
   */
  rpcWarmSessions: envInt('RPC_WARM_SESSIONS', 3, { min: 0 }),

  /**
   * Force every channel (including DMs and auto-threads) to require the
   * trigger prefix / @bot mention before pi responds. Overrides each
   * registered channel's per-channel `requiresTrigger` flag.
   */
  alwaysRequireTrigger: envBool('ALWAYS_REQUIRE_TRIGGER', false),

  /**
   * Live-stream pi's intermediate events (thinking, tool calls, tool results)
   * into the channel as separate messages while pi is still running. The
   * final assistant text still flows through the normal outbox/marker path,
   * so attachments keep working. Disable to fall back to the old buffer-then-
   * send-final-text behavior.
   */
  streamThinking: envBool('STREAM_THINKING', true),
  streamTools: envBool('STREAM_TOOLS', true),

  /** Truncate any single streamed event message to this many chars (Discord caps at 2000). */
  maxEventChars: envInt('MAX_EVENT_CHARS', 1800, { min: 200 }),

  /** Auto-transcribe Discord voice/audio attachments with a local Breeze ASR HTTP server. */
  voiceAsrEnabled: envBool('VOICE_ASR_ENABLED', PLATFORM.voiceAsrEnabled),
  voiceAsrUrl: env('VOICE_ASR_URL', 'http://127.0.0.1:8025'),
  voiceAsrTimeoutMs: envInt('VOICE_ASR_TIMEOUT_MS', 30_000, { min: 1000 }),
  voiceAsrRetries: envInt('VOICE_ASR_RETRIES', 1, { min: 0 }),
  voiceAsrRetryDelayMs: envInt('VOICE_ASR_RETRY_DELAY_MS', 10_000, { min: 0 }),

  /** Auto-register DM channels */
  autoRegisterDMs: envBool('AUTO_REGISTER_DMS', true),

  /** Channel access policy: open, open-trigger, or allowlist */
  channelPolicy: parseChannelPolicy(env('CHANNEL_POLICY', 'allowlist')),

  /** Comma-separated channel IDs to exclude from auto-registration */
  excludedChannels: new Set(
    env('EXCLUDED_CHANNELS')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ),

  /** Max size for a single Discord attachment in bytes (0 disables the limit) */
  maxAttachmentBytes: envInt('MAX_ATTACHMENT_BYTES', 25 * 1024 * 1024, { min: 0 }),

  /** Max combined attachment size per Discord message in bytes (0 disables the limit) */
  maxTotalAttachmentBytes: envInt('MAX_TOTAL_ATTACHMENT_BYTES', 50 * 1024 * 1024, { min: 0 }),

  // ── piweb: web server ──

  /**
   * Max size of one file sent from the web UI. Separate from the Discord limit
   * above (whose host config is 10 MB): phone and Mac screen recordings are
   * routinely tens of MB. The request body cap is derived from it.
   */
  webMaxAttachmentBytes: envInt('WEB_MAX_ATTACHMENT_BYTES', 100 * 1024 * 1024, { min: 1 }),

  /** Port the web UI/API listens on */
  webPort: envInt('WEB_PORT', 8099, { min: 1 }),

  /**
   * Bind address. Defaults to loopback: the Tailscale sidecar shares this
   * container's network namespace and proxies to 127.0.0.1, so loopback is
   * enough — and it is what makes the injected identity headers trustworthy
   * (nothing else on the docker network can reach the port to forge them).
   * Only widen this if you are NOT using WEB_TRUST_TAILSCALE_IDENTITY.
   */
  webHost: env('WEB_HOST', '127.0.0.1'),

  /**
   * Shared secret required to use the UI. pi can run arbitrary commands on the
   * host, so an empty token is refused at startup rather than silently serving
   * an unauthenticated remote-code-execution endpoint.
   */
  webAuthToken: env('WEB_AUTH_TOKEN'),

  /**
   * Accept `tailscale serve`'s injected identity headers instead of requiring
   * the token. Trusted ONLY for connections arriving on loopback, because any
   * client that can open the port directly can simply set the header itself.
   */
  webTrustTailscaleIdentity: envBool(
    'WEB_TRUST_TAILSCALE_IDENTITY',
    PLATFORM.trustTailscaleIdentity,
  ),

  /**
   * Comma-separated Tailscale logins allowed in (e.g. "you@github"). Empty =>
   * any tailnet user with an identity. Tagged devices carry no user identity
   * and are always rejected on this path.
   */
  webAllowedLogins: env('WEB_ALLOWED_LOGINS'),

  /**
   * Public origin, e.g. https://piweb.example.ts.net — used to reject
   * cross-site state-changing requests. Identity headers do NOT stop CSRF:
   * serve stamps the device's identity onto ANY request the browser makes,
   * including one triggered by a malicious page, so the Origin check is what
   * actually prevents that. Empty => same-origin is inferred from Host.
   */
  webPublicOrigin: env('WEB_PUBLIC_ORIGIN'),

  /** How long a login cookie stays valid (seconds) */
  webSessionTtlSec: envInt('WEB_SESSION_TTL_SEC', 30 * 24 * 3600, { min: 60 }),

  /** Where agent-produced files are copied so the browser can fetch them */
  webMediaDir: env('WEB_MEDIA_DIR', resolve(DEFAULT_DATA_DIR, 'web-media')),

  /** Where browser uploads are staged before being handed to pi as @file args */
  webUploadDir: env('WEB_UPLOAD_DIR', resolve(DEFAULT_DATA_DIR, 'web-uploads')),

  /**
   * Days a deleted session stays in the trash before it is purged for good
   * (0 disables automatic purging). Purging destroys the transcript AND pi's
   * session directory, which is why deletion is soft by default.
   */
  webTrashRetentionDays: envInt('WEB_TRASH_RETENTION_DAYS', 30, { min: 0 }),

  /**
   * Run the pi worker loop inside the web process. Off by default on Linux:
   * the worker runs on the host (full host access) while the web server runs
   * in Docker. On by default on macOS, where both must be one host process.
   */
  webEmbeddedWorker: envBool('WEB_EMBEDDED_WORKER', PLATFORM.embeddedWorker),

  /**
   * This deployment's home-screen / install icon set. Empty = the default
   * icons (public/apple-touch-icon*.png, public/manifest.webmanifest). A name
   * makes the server answer the apple-touch-icon URLs from
   * public/icons/<name>/apple-<size>.png and /manifest.webmanifest from
   * public/manifest.<name>.webmanifest (src/web/icon-set.ts). Defaults to
   * `piweb-mini` on macOS (the Mac mini), the default icons on Linux.
   */
  webIconSet: env('WEB_ICON_SET', PLATFORM.iconSet),
} as const;

export type Config = typeof config;
