/**
 * piweb HTTP server — mobile web UI + JSON API + SSE.
 *
 * Deliberately built on node:http with no framework. The surface is small
 * (a dozen JSON routes, one SSE stream, two static trees) and the container
 * image stays dependency-free apart from what the agent core already needs.
 *
 * It never runs pi. Everything that needs a pi subprocess or the worker's
 * in-memory state goes through the control queue in SQLite; see
 * src/worker/control.ts.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdir, rmdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { extractSessionTitle } from '../agent/session-title.js';
import { readOutputTail } from '../agent/claude-commands.js';
import {
  readSubagents,
  hasRunningSubagents,
  subagentParentScope,
  SubagentReadError,
} from '../session/subagents.js';
import { resolveChannelSessionDir } from '../session/path.js';
import { config } from '../config.js';
import { iconSetTarget } from './icon-set.js';
import { logger } from '../logger.js';
import { parseUploadMetrics } from './upload-metrics.js';
import { sampleSystemMetrics } from './system-metrics.js';
import { createPlaceInfoLookup, placeInfoQuery } from './place-info.js';
import { createLinkViewer, linkViewUrl } from './link-view.js';
import { buildQuotedDisplay, buildQuotedPrompt, normalizeQuote } from '../quoted-message.js';
import {
  normalizeSecretInputs,
  sealSecret,
  SECRET_PUBLIC_KEY_META,
  SecretInputError,
  type SealedSecret,
} from '../secrets.js';
import {
  archiveLifeSessionAndStartNew,
  lifeArchiveModel,
  beginChannelOperation,
  CHANNEL_GENERATION_CHANGED_ERROR,
  claimDeletedSessionsForPurge,
  clearChannelSession,
  commitLifeControlOperation,
  commitWebMessageOperation,
  deletePushSubscription,
  enqueueControl,
  cancelSubscriptionJob,
  enqueueSubscriptionJob,
  getChannel,
  getControl,
  getFirstUserMessageContent,
  getMeta,
  setMeta,
  effectiveModeModelDefault,
  getModelDefaults,
  getThinkingDefaults,
  setModeModelDefault,
  setModeThinkingDefault,
  getLatestSubscriptionJob,
  isSubscriptionProvider,
  submitSubscriptionJobCode,
  getOrCreateLifeChannel,
  getRecentWebEvents,
  getSessionTitleJob,
  getWebEventsAround,
  getWebEventsBefore,
  getWebEventsSince,
  getWebStreamSnapshot,
  finishChannelOperation,
  hasWebEventsAfter,
  hasWebEventsBefore,
  searchWebEvents,
  isChannelBusy,
  isChannelDeleted,
  isChannelPurgePending,
  isChannelQuarantinedForLifeArchive,
  isLifeArchiveMediaDirQuarantined,
  LIFE_ARCHIVE_QUARANTINE_ERROR,
  SESSION_PURGE_CONFLICT_ERROR,
  SESSION_PURGE_IN_PROGRESS_ERROR,
  listDeletedWebSessions,
  listWebSessions,
  renameChannel,
  restoreChannel,
  softDeleteChannel,
  registerChannel,
  savePushSubscription,
  touchChannelOperation,
  type WebEventRow,
  listSessionMedia,
  getLiveOutput,
} from '../db.js';
import { COMMANDS, type CommandSpec } from '../commands/catalog.js';
import { resolveWebUsageCommand } from '../commands/usage-routing.js';
import {
  mediaDirName,
  mediaFileName,
  mediaUrl,
  standardUploadOwnerDirName,
} from '../media-path.js';
import { rm } from 'node:fs/promises';
import {
  purgeSessionBatch,
  recoverPendingSessionPurges,
  SessionPurgePendingError,
} from '../session/purge.js';
import {
  getSessionModel,
  modelIdFromRef,
  providerBadge,
  providerFromRef,
} from '../session/model-info.js';
import { getPushPublicKey, startPush } from './push.js';
import { buildSessionTitleSource, resolveSessionCreationTitle } from './session-title-source.js';
import {
  buildSetCookie,
  COOKIE_NAME,
  cookieIsValid,
  isFunnelRequest,
  isSameOriginRequest,
  issueCookie,
  parseCookies,
  tailscaleIdentity,
  tokenMatches,
} from './auth.js';

export const PUBLIC_DIR = resolve(fileURLToPath(new URL('../../public', import.meta.url)));

/** Body cap. Phone photos arrive base64-inflated, so allow generous headroom. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

/**
 * Body cap for a message with attachments: one maximum-size file after base64
 * (+33%) plus room for the JSON around it. Only the authenticated message
 * route reads bodies this large; everything else keeps MAX_BODY_BYTES.
 */
const MAX_MESSAGE_BODY_BYTES = Math.max(
  MAX_BODY_BYTES,
  Math.ceil(config.webMaxAttachmentBytes / 3) * 4 + 4 * 1024 * 1024,
);

const megabytes = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;

/** Google Maps' card for a place, kept a while (place-info.ts). */
const placeInfo = createPlaceInfoLookup();
/** What a link is, for the viewer that opens it inside the app (link-view.ts). */
const linkView = createLinkViewer();

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  // KaTeX fonts: the wrong type makes some browsers refuse the font.
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

/**
 * The user's row in the transcript names the login details a message brought
 * (🔑 GitHub), never their values.
 */
function withSecretNames(display: string, secrets: SealedSecret[]): string {
  if (secrets.length === 0) return display;
  const names = `🔑 ${secrets.map((secret) => secret.name).join('、')}`;
  return display ? `${display}\n${names}` : names;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson<T>(req: IncomingMessage, maxBytes?: number): Promise<T> {
  const raw = await readBody(req, maxBytes);
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function cleanStaticRelativePath(relPath: string): string {
  return normalize(relPath)
    .replace(/^(\.\.[/\\])+/, '')
    .replace(/^[/\\]+/, '');
}

/** Serve a file from `root`, refusing anything that escapes it via `..`. */
export function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  relPath: string,
  cacheControlOverride?: string,
): boolean {
  const cleanRel = cleanStaticRelativePath(relPath);
  const target = join(root, cleanRel);
  if (!target.startsWith(root)) return false;
  if (!existsSync(target)) return false;
  const stat = statSync(target);
  if (!stat.isFile()) return false;

  const isImmutable =
    root !== PUBLIC_DIR ||
    cleanRel.startsWith('vendor/') ||
    cleanRel.startsWith('icons/') ||
    cleanRel.startsWith('favicon');

  const cacheControl =
    cacheControlOverride ?? (isImmutable ? 'public, max-age=31536000, immutable' : 'no-cache');

  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();

  const headers: Record<string, string | number> = {
    'content-type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': cacheControl,
    'accept-ranges': 'bytes',
    etag,
    'last-modified': lastModified,
  };

  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch) {
    if (ifNoneMatch === etag || ifNoneMatch === etag.replace(/^W\//, '') || ifNoneMatch === '*') {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
  } else if (req.headers['if-modified-since']) {
    const ifModifiedSince = new Date(req.headers['if-modified-since']).getTime();
    if (
      Number.isFinite(ifModifiedSince) &&
      Math.floor(stat.mtimeMs / 1000) <= Math.floor(ifModifiedSince / 1000)
    ) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
  }

  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    const suffixLength = range[1] ? undefined : Number(range[2]);
    const start =
      suffixLength === undefined ? Number(range[1]) : Math.max(0, stat.size - suffixLength);
    const requestedEnd = range[2] && range[1] ? Number(range[2]) : stat.size - 1;
    const end = Math.min(requestedEnd, stat.size - 1);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end) {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${stat.size}` });
      res.end();
      return true;
    }
    res.writeHead(206, {
      ...headers,
      'content-range': `bytes ${start}-${end}/${stat.size}`,
      'content-length': end - start + 1,
    });
    if (req.method === 'HEAD') res.end();
    else createReadStream(target, { start, end }).pipe(res);
    return true;
  }

  res.writeHead(200, { ...headers, 'content-length': stat.size });
  if (req.method === 'HEAD') res.end();
  else createReadStream(target).pipe(res);
  return true;
}

// ── login throttling ──
//
// Keyed by forwarded client address where available. Deliberately simple and
// in-memory: a restart clearing the counters is fine, since the point is to
// make online guessing impractical, not to be an audit trail.
const MAX_FAILURES = 8;
const LOCKOUT_MS = 60_000;
const failures = new Map<string, { count: number; until: number }>();

function clientKey(req: IncomingMessage): string {
  const fwd = (req.headers['x-forwarded-for'] as string | undefined) ?? '';
  return fwd.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

function isRateLimited(key: string): boolean {
  const entry = failures.get(key);
  if (!entry) return false;
  if (Date.now() > entry.until) {
    failures.delete(key);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function recordFailure(key: string): void {
  const entry = failures.get(key) ?? { count: 0, until: 0 };
  entry.count += 1;
  entry.until = Date.now() + LOCKOUT_MS;
  failures.set(key, entry);
}

function clearFailures(key: string): void {
  failures.delete(key);
}

function isSecureRequest(req: IncomingMessage): boolean {
  // Behind Tailscale serve / any TLS proxy the hop to us is plain HTTP, so the
  // forwarded header is what decides whether the cookie may be Secure.
  const proto = (req.headers['x-forwarded-proto'] as string | undefined) ?? '';
  return proto.split(',')[0].trim() === 'https';
}

/**
 * Two ways in: a cookie from token login, or a Tailscale identity injected by
 * `tailscale serve`. The identity path is what lets the phone just open the URL
 * with nothing to type; the token remains for local/dev access and for setups
 * that aren't behind serve.
 */
function isAuthed(req: IncomingMessage): boolean {
  if (cookieIsValid(parseCookies(req.headers.cookie)[COOKIE_NAME])) return true;
  return Boolean(tailscaleIdentity(req.headers, req.socket.remoteAddress));
}

function whoami(req: IncomingMessage): string | undefined {
  return tailscaleIdentity(req.headers, req.socket.remoteAddress)?.login;
}

/** A web session is just a channel row with a `web:` jid. */
function webJid(id: string): string {
  return id.startsWith('web:') ? id : `web:${id}`;
}

/** Page size guard: a client asking for 100k events would defeat the point. */
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

function clampLimit(raw: string | null): number {
  const n = Number(raw ?? '');
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_PAGE;
  return Math.min(Math.floor(n), MAX_PAGE);
}

const LIFE_GENERATION_RE = /^web_life_[0-9a-f]{8}$/;

function requireLifeGeneration(res: ServerResponse, raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    sendJson(res, 400, { error: 'Life generation is required' });
    return undefined;
  }
  const generation = raw.trim();
  if (!LIFE_GENERATION_RE.test(generation)) {
    sendJson(res, 400, { error: 'Life generation is malformed' });
    return undefined;
  }
  return generation;
}

function heartbeatChannelOperation(operationId: string | undefined): {
  renew: () => boolean;
  stop: () => void;
} {
  if (!operationId) return { renew: () => true, stop: () => {} };
  let valid = true;
  const renew = () => {
    if (!valid) return false;
    try {
      valid = touchChannelOperation(operationId);
    } catch {
      valid = false;
    }
    return valid;
  };
  const timer = setInterval(renew, 60_000);
  timer.unref?.();
  return {
    renew,
    stop: () => clearInterval(timer),
  };
}

function serializeEvent(row: WebEventRow) {
  return {
    id: row.rowid,
    kind: row.kind,
    role: row.role,
    content: row.content,
    files: row.files ? (JSON.parse(row.files) as string[]) : [],
    createdAt: row.created_at,
  };
}

function getMergedCommands(): CommandSpec[] {
  const raw = getMeta('extension_commands');
  let dynamicCommands: CommandSpec[] = [];
  if (raw) {
    try {
      dynamicCommands = JSON.parse(raw);
    } catch {
      // Ignore parse error
    }
  }
  const seen = new Set(COMMANDS.map((c) => c.name));
  const merged = [...COMMANDS];
  if (Array.isArray(dynamicCommands)) {
    for (const c of dynamicCommands) {
      if (c && typeof c.name === 'string' && !seen.has(c.name)) {
        merged.push(c);
        seen.add(c.name);
      }
    }
  }
  return merged;
}

async function permanentlyPurgeDeletedSessions(
  jids: string[],
  expectedStorageTokens?: string[],
  expectedDeletionTokens?: string[],
  expectedDeletedAts?: string[],
): Promise<number> {
  const batch = claimDeletedSessionsForPurge(
    jids,
    expectedStorageTokens,
    expectedDeletionTokens,
    expectedDeletedAts,
  );
  return purgeSessionBatch(batch.batchId);
}

function sendSessionPurgeError(res: ServerResponse, error: unknown): void {
  const message = (error as Error).message;
  if (error instanceof SessionPurgePendingError) {
    sendJson(res, 503, { error: message, pending: true, purged: 0 });
    return;
  }
  if (message === LIFE_ARCHIVE_QUARANTINE_ERROR) {
    sendJson(res, 503, { error: message });
    return;
  }
  if (message === SESSION_PURGE_CONFLICT_ERROR || message === SESSION_PURGE_IN_PROGRESS_ERROR) {
    sendJson(res, 409, { error: message });
    return;
  }
  throw error;
}

export function startWebServer(): ReturnType<typeof createServer> {
  // One of the two auth paths must exist. This endpoint can run commands on the
  // host, so starting with neither would publish an unauthenticated RCE.
  if (!config.webAuthToken && !config.webTrustTailscaleIdentity) {
    throw new Error(
      'No authentication configured: set WEB_AUTH_TOKEN, or enable WEB_TRUST_TAILSCALE_IDENTITY behind `tailscale serve`. Refusing to start.',
    );
  }

  // Trusting identity headers while listening on a non-loopback address would
  // let anything that can reach the port forge them. tailscaleIdentity() also
  // enforces this per request; warn loudly because the config is a mistake.
  const loopbackOnly = config.webHost === '127.0.0.1' || config.webHost === '::1';
  if (config.webTrustTailscaleIdentity && !loopbackOnly) {
    logger.warn(
      { webHost: config.webHost },
      'WEB_TRUST_TAILSCALE_IDENTITY is on but WEB_HOST is not loopback — identity headers will be ignored for non-loopback connections',
    );
  }

  // A prior process may have exited after claiming owners or deleting only
  // some files. Recovery is idempotent; requests remain fenced by the journal
  // while this asynchronous startup pass runs.
  void recoverPendingSessionPurges();

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      logger.error({ err: err.message, url: req.url }, 'Request failed');
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
      else res.end();
    });
  });

  // Keep slow attachment bodies alive for at least two minutes. Make Node's
  // five-minute receive budget explicit; this is not an SSE/idle-socket timeout.
  server.requestTimeout = 5 * 60 * 1000;

  server.listen(config.webPort, config.webHost, () => {
    logger.info({ host: config.webHost, port: config.webPort }, 'piweb web server listening');
  });

  startPush();

  return server;
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  // ── unauthenticated routes ──
  if (path === '/api/login' && method === 'POST') {
    // With Funnel on, this endpoint faces the internet and the token is the
    // only thing standing in front of host command execution, so throttle
    // guessing rather than letting it run at line rate.
    const who = clientKey(req);
    if (isRateLimited(who)) {
      logger.warn({ who }, 'login: rate limited');
      sendJson(res, 429, { error: 'Too many attempts — wait a minute' });
      return;
    }

    const body = await readJson<{ token?: string }>(req);
    if (!tokenMatches(body.token ?? '')) {
      recordFailure(who);
      // Same delay regardless of outcome would be better, but the token is
      // compared in constant time and there is no user enumeration here.
      sendJson(res, 401, { error: 'Invalid token' });
      return;
    }
    clearFailures(who);
    res.setHeader('set-cookie', buildSetCookie(issueCookie(), isSecureRequest(req)));
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === '/api/logout' && method === 'POST') {
    res.setHeader('set-cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0`);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === '/api/me') {
    const identity = tailscaleIdentity(req.headers, req.socket.remoteAddress);
    sendJson(res, 200, {
      authed: isAuthed(req),
      // Lets the UI show that this visit came in over the public internet.
      funnel: isFunnelRequest(req.headers),
      // Lets the UI skip the login screen entirely and show who serve says you
      // are; also the check used to verify header injection is really working.
      via: identity ? 'tailscale' : isAuthed(req) ? 'token' : null,
      login: identity?.login,
      name: identity?.name,
      // Lets the composer refuse an oversized file before uploading it.
      maxAttachmentBytes: config.webMaxAttachmentBytes,
      maxUploadBodyBytes: MAX_MESSAGE_BODY_BYTES,
      // The composer offers 🔑 only once the worker has published its key.
      secrets: isAuthed(req) && Boolean(getMeta(SECRET_PUBLIC_KEY_META)),
    });
    return;
  }

  // The login screen is part of the SPA, so the shell itself stays public;
  // every route that touches data is gated below.
  if ((method === 'GET' || method === 'HEAD') && (path === '/' || path === '/index.html')) {
    if (serveStatic(req, res, PUBLIC_DIR, 'index.html')) return;
    sendJson(res, 500, { error: 'UI not built' });
    return;
  }

  if (
    (method === 'GET' || method === 'HEAD') &&
    !path.startsWith('/api/') &&
    !path.startsWith('/media/')
  ) {
    // This deployment's own home-screen/install icons (WEB_ICON_SET).
    const iconTarget = iconSetTarget(path, config.webIconSet);
    if (iconTarget && serveStatic(req, res, PUBLIC_DIR, iconTarget, 'no-cache')) return;
    if (serveStatic(req, res, PUBLIC_DIR, path)) return;
  }

  // ── everything below requires auth ──
  if (!isAuthed(req)) {
    sendJson(res, 401, { error: 'Not authenticated' });
    return;
  }

  // CSRF gate. Tailscale identity is attached by serve to whatever the browser
  // sends, including requests a hostile page triggers, so authentication alone
  // does not make a mutation safe — the origin has to match too.
  if (
    method !== 'GET' &&
    method !== 'HEAD' &&
    !isSameOriginRequest(req.headers, req.headers.host)
  ) {
    logger.warn(
      { url: req.url, origin: req.headers.origin, login: whoami(req) },
      'Rejected cross-origin state-changing request',
    );
    sendJson(res, 403, { error: 'Cross-origin request refused' });
    return;
  }

  // What Google Maps says of a place, for the card over its pin on the
  // full-screen map (place-info.ts).
  if (method === 'GET' && path === '/api/place-info') {
    const query = placeInfoQuery(url.searchParams);
    if (!query) {
      sendJson(res, 400, { error: 'Name a place' });
      return;
    }
    try {
      // (Kept here and in the page, not by the browser's cache: sendJson says no-store.)
      sendJson(res, 200, { place: await placeInfo(query) });
    } catch (error) {
      logger.warn({ err: error, name: query.name }, 'Place info lookup failed');
      sendJson(res, 502, { error: 'Google Maps did not answer' });
    }
    return;
  }

  // Where Google puts a place, for its pin on a ```map block's map; null when
  // Google shows no one place there, and the page looks it up itself
  // (place-info.ts locate).
  if (method === 'GET' && path === '/api/place-point') {
    const query = placeInfoQuery(url.searchParams);
    if (!query) {
      sendJson(res, 400, { error: 'Name a place' });
      return;
    }
    try {
      sendJson(res, 200, { point: await placeInfo.locate(query) });
    } catch (error) {
      logger.info({ err: error, name: query.name }, 'Place point lookup failed');
      sendJson(res, 502, { error: 'Google Maps did not answer' });
    }
    return;
  }

  // A link opened inside the app: whether its site can be shown in a frame,
  // else its page without scripts, else only the browser (link-view.ts).
  if (method === 'GET' && path === '/api/link-view') {
    const target = linkViewUrl(url.searchParams);
    if (!target) {
      sendJson(res, 400, { error: 'Not a web address' });
      return;
    }
    try {
      sendJson(res, 200, { view: await linkView(target) });
    } catch (error) {
      logger.info({ err: error }, 'Link view fetch failed');
      sendJson(res, 502, { error: 'The site did not answer' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/system-metrics') {
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, 200, await sampleSystemMetrics());
    return;
  }

  if (method === 'POST' && path === '/api/upload-metrics') {
    const metrics = parseUploadMetrics(await readJson<unknown>(req));
    if (!metrics) {
      sendJson(res, 400, { error: 'Invalid upload metrics' });
      return;
    }
    // Route belongs to this telemetry request; it cannot establish direct vs DERP.
    const route = isFunnelRequest(req.headers)
      ? 'funnel'
      : tailscaleIdentity(req.headers, req.socket.remoteAddress)
        ? 'tailscale'
        : 'unknown';
    logger.info({ ...metrics, route, source: 'browser' }, 'Upload metrics');
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'GET' && path.startsWith('/media/')) {
    const relativePath = cleanStaticRelativePath(decodeURIComponent(path.slice('/media/'.length)));
    const directory = relativePath.split(/[\\/]/, 1)[0] ?? '';
    if (isLifeArchiveMediaDirQuarantined(directory)) {
      sendJson(res, 503, { error: LIFE_ARCHIVE_QUARANTINE_ERROR });
      return;
    }
    if (serveStatic(req, res, config.webMediaDir, relativePath)) return;
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  // ── push ──
  if (path === '/api/push/key' && method === 'GET') {
    sendJson(res, 200, { key: getPushPublicKey() });
    return;
  }

  if (path === '/api/push/subscribe' && method === 'POST') {
    const body = await readJson<{
      endpoint?: string;
      keys?: { p256dh?: string; auth?: string };
    }>(req);
    if (!body.endpoint || !body.keys?.p256dh || !body.keys?.auth) {
      sendJson(res, 400, { error: 'Invalid subscription' });
      return;
    }
    savePushSubscription({
      endpoint: body.endpoint,
      p256dh: body.keys.p256dh,
      auth: body.keys.auth,
    });
    logger.info('push: subscription saved');
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === '/api/push/unsubscribe' && method === 'POST') {
    const body = await readJson<{ endpoint?: string }>(req);
    if (body.endpoint) deletePushSubscription(body.endpoint);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (path === '/api/commands' && method === 'GET') {
    sendJson(res, 200, { commands: getMergedCommands() });
    return;
  }

  if (path === '/api/models' && method === 'GET') {
    const raw = getMeta('models');
    sendJson(res, 200, { models: raw ? JSON.parse(raw) : [] });
    return;
  }

  // ── Multi-session dashboard cross-device cloud layout persistence ──
  if (path === '/api/dashboard-layout') {
    if (method === 'GET') {
      const raw = getMeta('dashboard.layout');
      let layout: unknown = null;
      if (raw) {
        try {
          layout = JSON.parse(raw);
        } catch {
          layout = null;
        }
      }
      sendJson(res, 200, { layout });
      return;
    }
    if (method === 'POST') {
      const body = await readJson<{ layout?: unknown }>(req);
      if (body && typeof body === 'object' && 'layout' in body && body.layout) {
        setMeta('dashboard.layout', JSON.stringify(body.layout));
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 400, { error: 'Invalid dashboard layout payload' });
      return;
    }
  }

  // ── Default thinking per mode (Settings) ──
  // Stored in meta; the worker applies it to every Life or ordinary session
  // that has no level of its own (channel-settings.ts).
  if (path === '/api/thinking-defaults') {
    if (method === 'GET') {
      sendJson(res, 200, { defaults: getThinkingDefaults() });
      return;
    }
    if (method === 'POST') {
      const body = await readJson<{ mode?: unknown; level?: unknown }>(req);
      if (setModeThinkingDefault(body?.mode, body?.level)) {
        sendJson(res, 200, { defaults: getThinkingDefaults() });
        return;
      }
      sendJson(res, 400, { error: 'Invalid thinking default' });
      return;
    }
  }

  // ── Default model per mode (Settings) ──
  // Stored in meta; the worker runs Life, and every ordinary session with no
  // model of its own, on it (channel-settings.ts). '' = Pi's default.
  if (path === '/api/model-defaults') {
    if (method === 'GET') {
      sendJson(res, 200, { defaults: getModelDefaults() });
      return;
    }
    if (method === 'POST') {
      const body = await readJson<{ mode?: unknown; model?: unknown }>(req);
      if (setModeModelDefault(body?.mode, body?.model)) {
        sendJson(res, 200, { defaults: getModelDefaults() });
        return;
      }
      sendJson(res, 400, { error: 'Invalid model default' });
      return;
    }
  }

  // ── Pi provider subscriptions ──
  // The web tier never imports pi or sees auth.json. It only queues a host-side
  // operation and returns the public device code or authorization link emitted
  // by pi's OAuth flow, and relays a pasted authorization code back to it.
  const subscriptionRoute = path.match(/^\/api\/subscriptions\/([a-z-]+)(\/code|\/cancel)?$/);
  const subscriptionProvider =
    subscriptionRoute && isSubscriptionProvider(subscriptionRoute[1]) ? subscriptionRoute[1] : null;
  if (subscriptionProvider && subscriptionRoute?.[2] === '/cancel' && method === 'POST') {
    cancelSubscriptionJob(subscriptionProvider);
    sendJson(res, 200, { job: getLatestSubscriptionJob(subscriptionProvider) ?? null });
    return;
  }
  if (subscriptionProvider && subscriptionRoute?.[2] === '/code' && method === 'POST') {
    const body = await readJson<{ code?: unknown }>(req);
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!code || code.length > 4096) {
      sendJson(res, 400, { error: 'Paste the authorization code' });
      return;
    }
    if (!submitSubscriptionJobCode(subscriptionProvider, code)) {
      sendJson(res, 409, { error: 'No sign-in is waiting for a code; connect again' });
      return;
    }
    sendJson(res, 202, { job: getLatestSubscriptionJob(subscriptionProvider)! });
    return;
  }
  if (subscriptionProvider && !subscriptionRoute?.[2]) {
    if (method === 'GET') {
      const raw = getMeta(`subscription.${subscriptionProvider}`);
      let connected = false;
      try {
        connected = Boolean(raw && JSON.parse(raw).connected);
      } catch {
        // A malformed/old status snapshot is safely treated as disconnected.
      }
      sendJson(res, 200, {
        provider: subscriptionProvider,
        connected,
        job: getLatestSubscriptionJob(subscriptionProvider) ?? null,
      });
      return;
    }
    if (method === 'POST' || method === 'DELETE') {
      try {
        enqueueSubscriptionJob(subscriptionProvider, method === 'POST' ? 'login' : 'logout');
        sendJson(res, 202, { job: getLatestSubscriptionJob(subscriptionProvider)! });
      } catch (error: any) {
        if (error?.message === 'A subscription operation is already active') {
          sendJson(res, 409, { error: error.message });
          return;
        }
        throw error;
      }
      return;
    }
  }

  // ── sessions ──
  // Starting a new Life conversation promotes the current transcript and Pi
  // folder into the ordinary session list, then replaces the singleton with a
  // new empty folder. No worker-side `pi new` is needed or enqueued.
  if (path === '/api/life-session/new' && method === 'POST') {
    const body = await readJson<{ generation?: unknown }>(req);
    const generation = requireLifeGeneration(res, body?.generation);
    if (!generation) return;

    const firstPrompt = getFirstUserMessageContent('web:life')?.trim() ?? '';
    const id = randomUUID().slice(0, 8);
    // It keeps the model it ran on in Life rather than following the 開發模式
    // default, as an ordinary session with no model of its own would.
    const ran = getSessionModel(generation);
    try {
      const { archived, life } = archiveLifeSessionAndStartNew({
        archivedJid: webJid(id),
        archivedName: firstPrompt ? extractSessionTitle(firstPrompt) : 'Life',
        expectedFolder: generation,
        archivedModel: lifeArchiveModel(ran ? `${ran.provider}/${ran.modelId}` : ''),
      });
      sendJson(res, 200, {
        archived: { jid: archived.jid, name: archived.name, kind: 'standard' },
        life: {
          jid: life.jid,
          name: life.name,
          kind: 'life',
          model: '',
          thinking: '',
          generation: life.folder,
          created: true,
        },
      });
    } catch (error) {
      const message = (error as Error).message;
      if (
        message === 'Life session still has active or queued work' ||
        message === 'Life session changed before it could be archived'
      ) {
        sendJson(res, 409, { error: message });
        return;
      }
      if (message === 'Life session does not exist') {
        sendJson(res, 404, { error: message });
        return;
      }
      throw error;
    }
    return;
  }

  // Life is created separately from ordinary sessions: its unique empty folder
  // needs no asynchronous `pi new`, so the first message cannot race a reset.
  if (path === '/api/life-session' && method === 'POST') {
    const { channel, created } = getOrCreateLifeChannel();
    sendJson(res, 200, {
      jid: channel.jid,
      name: channel.name,
      kind: 'life',
      model: '',
      thinking: channel.thinkingOverride,
      generation: channel.folder,
      created,
    });
    return;
  }

  if (path === '/api/sessions' && method === 'GET') {
    const modelDefaults = getModelDefaults();
    // What the worker runs a session with no model of its own on: the default
    // only while its catalog still offers it (else Pi's own, unknown here).
    const standardDefault = effectiveModeModelDefault('standard');
    const sessions = listWebSessions().map((s) => {
      // The badge must track the model the session is *set to*, so picking a
      // model in the sheet is reflected immediately.
      //
      // An override, when set, is passed to pi as `--model` on every run
      // (channel-settings.ts), so it is what the session uses — it wins. The
      // session file only records what the last run happened to use, which goes
      // stale the moment the model is changed and no message has been sent yet.
      // With no override, Settings' default model for ordinary sessions is
      // passed the same way. With neither (following Pi's default) the session
      // file is the only honest source, so fall back to it.
      const running = getSessionModel(s.folder);
      const configured = s.modelOverride || standardDefault;
      const overrideProvider = providerFromRef(configured);
      const provider = overrideProvider || running?.provider || '';
      // For the Codex GPT-5.6 variants the badge is the codename (Terra/Sol/Luna),
      // which needs the model id, not just the provider.
      const badgeModelId = configured || running?.modelId || '';
      return {
        jid: s.jid,
        name: s.name,
        kind: s.kind,
        busy: s.busy,
        model: s.modelOverride,
        thinking: s.thinkingOverride,
        cwd: s.cwdOverride,
        lastActivity: s.lastActivity,
        lastReplyId: s.lastReplyId,
        provider,
        runningModel: badgeModelId,
        // `pending` marks a badge that describes intent rather than a live run:
        // an override chosen but not yet exercised by an actual run. The
        // override is a ref ("openai-codex/gpt-5.6-sol"); modelId is the bare id.
        pending: overrideProvider
          ? modelIdFromRef(configured) !== (running?.modelId ?? '')
          : !running,
        badge: provider ? providerBadge(provider, badgeModelId) : null,
      };
    });
    // Sequential bounded reads avoid saturating the child-inspection admission limit.
    // Keep parent busy separate: child work must not enable parent-only Stop controls.
    const activity = new Map<string, boolean>();
    for (const session of sessions) {
      const channel = getChannel(session.jid);
      if (!channel) continue;
      const owner = `${channel.storageToken}:${channel.folder}:${channel.ownershipEpoch}`;
      const running = await hasRunningSubagents(
        resolveChannelSessionDir(channel.folder),
        owner,
        channel.cwdOverride || config.piCwd,
      ).catch(() => false);
      const current = getChannel(session.jid);
      if (
        current &&
        current.storageToken === channel.storageToken &&
        current.folder === channel.folder &&
        current.ownershipEpoch === channel.ownershipEpoch
      ) {
        activity.set(session.jid, running);
      }
    }
    sendJson(res, 200, {
      sessions: sessions.map((session) => ({
        ...session,
        subagentsBusy: activity.get(session.jid) ?? false,
      })),
      thinkingDefaults: getThinkingDefaults(),
      modelDefaults,
    });
    return;
  }

  if (path === '/api/sessions' && method === 'POST') {
    const body = await readJson<{ name?: string }>(req);
    const { name, prepareSessionTitle } = resolveSessionCreationTitle(body.name);
    const id = randomUUID().slice(0, 8);
    const jid = webJid(id);

    // Existing and explicitly named API sessions are deliberately not auto-renamed.
    // Preparing the row in the same transaction makes only unnamed UI sessions eligible.
    registerChannel(
      {
        jid,
        name,
        // Session files are keyed by folder; keep it filesystem-safe and unique.
        folder: `web_${id}`,
        requiresTrigger: false,
        isMain: false,
        modelOverride: '',
        thinkingOverride: '',
        cwdOverride: '',
      },
      { prepareSessionTitle },
    );

    // Guarantee a clean pi context for every new session. A freshly minted
    // folder has nothing to rotate, so this is usually a no-op — it is here so
    // "new session" can never inherit an agent context, including if a folder
    // name is ever reused or left behind by a deleted session. Silent: the
    // guarantee is implied by creating the session, so it needs no system line
    // in an otherwise empty transcript.
    enqueueControl(jid, 'pi new', { silent: 'true', keepQueue: 'true' });

    sendJson(res, 200, { jid, name });
    return;
  }

  // Before the /:jid matcher, or "deleted" would be treated as a session id.
  if (path === '/api/sessions/deleted' && method === 'GET') {
    sendJson(res, 200, { sessions: listDeletedWebSessions() });
    return;
  }

  if (path === '/api/sessions/deleted/purge' && method === 'POST') {
    const parsedBody = await readJson<unknown>(req);
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      sendJson(res, 400, {
        error: 'Expected jids, storageTokens, deletionTokens, and deletedAts',
      });
      return;
    }
    const body = parsedBody as {
      jids?: unknown;
      storageTokens?: unknown;
      deletionTokens?: unknown;
      deletedAts?: unknown;
    };
    const keys = Object.keys(body);
    const jids = body.jids;
    const storageTokens = body.storageTokens;
    const deletionTokens = body.deletionTokens;
    const deletedAts = body.deletedAts;
    const valid =
      keys.length === 4 &&
      keys.includes('jids') &&
      keys.includes('storageTokens') &&
      keys.includes('deletionTokens') &&
      keys.includes('deletedAts') &&
      Array.isArray(jids) &&
      jids.length > 0 &&
      jids.every(
        (jid) =>
          typeof jid === 'string' &&
          jid.startsWith('web:') &&
          jid.length <= 256 &&
          jid === jid.trim(),
      ) &&
      new Set(jids).size === jids.length &&
      Array.isArray(storageTokens) &&
      storageTokens.length === jids.length &&
      storageTokens.every(
        (token) => typeof token === 'string' && token.length > 0 && token.length <= 256,
      ) &&
      Array.isArray(deletionTokens) &&
      deletionTokens.length === jids.length &&
      deletionTokens.every(
        (token) => typeof token === 'string' && token.length > 0 && token.length <= 256,
      ) &&
      Array.isArray(deletedAts) &&
      deletedAts.length === jids.length &&
      deletedAts.every((at) => typeof at === 'string' && at.length > 0 && at.length <= 64);

    if (!valid) {
      sendJson(res, 400, {
        error: 'Provide aligned JIDs, generation/deletion tokens, and deletion times',
      });
      return;
    }

    try {
      const purged = await permanentlyPurgeDeletedSessions(
        jids as string[],
        storageTokens as string[],
        deletionTokens as string[],
        deletedAts as string[],
      );
      sendJson(res, 200, { ok: true, purged });
    } catch (error) {
      sendSessionPurgeError(res, error);
    }
    return;
  }

  const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)(?:\/(.+))?$/);
  if (sessionMatch) {
    const jid = webJid(decodeURIComponent(sessionMatch[1]));
    const sub = sessionMatch[2];

    // The DB re-key becomes visible before its media/upload renames can finish.
    // Quarantine the archived owner before reading a body, staging files, or
    // touching its Pi/transcript state; recovery is the only allowed writer.
    if (isChannelQuarantinedForLifeArchive(jid)) {
      sendJson(res, 503, { error: LIFE_ARCHIVE_QUARANTINE_ERROR });
      return;
    }

    const channel = getChannel(jid);
    if (!channel) {
      sendJson(res, 404, { error: 'Session not found' });
      return;
    }

    const retryingPermanentPurge =
      !sub && method === 'DELETE' && url.searchParams.get('permanent') === '1';
    if (isChannelPurgePending(jid) && !retryingPermanentPurge) {
      sendJson(res, 409, { error: SESSION_PURGE_IN_PROGRESS_ERROR });
      return;
    }

    // Life exposes transcript/message/search/stream routes, but is not a
    // manageable session. Enforce this here as well as hiding the controls.
    if (
      channel.kind === 'life' &&
      ((!sub && (method === 'PATCH' || method === 'DELETE')) ||
        (method === 'POST' && ['clear', 'restore'].includes(sub ?? '')))
    ) {
      sendJson(res, 409, { error: 'Life always uses default settings and cannot be managed' });
      return;
    }

    // A trashed session is readable (so it can be previewed) but frozen. This
    // guard must precede clear: clear deletes the transcript before enqueueing.
    if (
      ((method === 'POST' && sub === 'clear') || (method === 'PATCH' && !sub)) &&
      isChannelDeleted(jid)
    ) {
      sendJson(res, 409, { error: 'This session is in the trash — restore it first' });
      return;
    }

    // Default DELETE is a soft delete into the trash. ?permanent=1 destroys
    // the transcript AND pi's session directory, and cannot be undone.
    if (!sub && method === 'DELETE') {
      if (url.searchParams.get('permanent') === '1') {
        try {
          const purged = await permanentlyPurgeDeletedSessions(
            [jid],
            [channel.storageToken || ''],
            [channel.deletionToken || ''],
            [channel.deletedAt || ''],
          );
          sendJson(res, 200, { ok: true, permanent: true, purged });
        } catch (error) {
          sendSessionPurgeError(res, error);
        }
        return;
      }
      try {
        softDeleteChannel(jid, channel.folder, channel.storageToken, channel.ownershipEpoch);
        sendJson(res, 200, { ok: true, permanent: false });
      } catch (error) {
        if ((error as Error).message === CHANNEL_GENERATION_CHANGED_ERROR) {
          sendJson(res, 409, { error: 'Session changed before it could be moved to trash' });
          return;
        }
        throw error;
      }
      return;
    }

    if (sub === 'restore' && method === 'POST') {
      try {
        const restored = restoreChannel(
          jid,
          channel.folder,
          channel.storageToken,
          channel.ownershipEpoch,
        );
        sendJson(res, restored ? 200 : 404, restored ? { ok: true } : { error: 'Not in trash' });
      } catch (error) {
        if ((error as Error).message === CHANNEL_GENERATION_CHANGED_ERROR) {
          sendJson(res, 409, { error: 'Session changed before it could be restored' });
          return;
        }
        throw error;
      }
      return;
    }

    // "Clean session" = wipe the visible transcript AND rotate pi's session
    // dir, so the agent's context is genuinely reset rather than just hidden.
    if (sub === 'clear' && method === 'POST') {
      try {
        const removed = clearChannelSession(
          jid,
          channel.folder,
          channel.storageToken,
          channel.ownershipEpoch,
        );
        sendJson(res, 200, { ok: true, removed });
      } catch (error) {
        if ((error as Error).message === CHANNEL_GENERATION_CHANGED_ERROR) {
          sendJson(res, 409, { error: 'Session changed before it could be cleared' });
          return;
        }
        throw error;
      }
      return;
    }

    // Every Life read is bound to the generation the tab selected. Otherwise a
    // stale tab could page, search, or stream the replacement web:life and mix
    // a different conversation into its old UI.
    let expectedLifeGeneration: string | undefined;
    if (
      channel.kind === 'life' &&
      method === 'GET' &&
      ['events', 'media', 'search', 'stream', 'subagents', 'commands-running'].includes(sub ?? '')
    ) {
      expectedLifeGeneration = requireLifeGeneration(res, url.searchParams.get('generation'));
      if (!expectedLifeGeneration) return;
      if (expectedLifeGeneration !== channel.folder) {
        sendJson(res, 409, { error: 'Life session generation changed' });
        return;
      }
    }

    // The web process never opens its own Pi process. A private control row is
    // handled by the worker holding the persistent main RPC (and pi-btw state).
    // Unlike ordinary controls, the result is private: no main transcript event.
    if (sub === 'btw' && (method === 'GET' || method === 'POST')) {
      // RPC_STEER is a WORKER setting (compose does not pass it to this
      // container); the worker enforces it and its refusal comes back below.
      if (channel.kind !== 'standard') {
        sendJson(res, 200, { available: false, reason: '此對話未使用長駐 Pi RPC，BTW 未送出' });
        return;
      }
      // Pi sessions use pi-btw, Claude Code sessions Claude's own /btw and AGY
      // sessions agy's own /btw; the worker picks by the session's model.
      const generation = channel.folder;
      let args: Record<string, string> = { generation, action: 'snapshot' };
      if (method === 'POST') {
        const body = await readJson<{ text?: unknown; generation?: unknown; action?: unknown }>(
          req,
        );
        if (body?.generation !== generation) {
          sendJson(res, 409, { error: 'BTW 對話世代已變更；未送出訊息' });
          return;
        }
        if (body.action === 'clear') {
          args = { generation, action: 'clear' };
        } else {
          if (body.action !== undefined && body.action !== 'send') {
            sendJson(res, 400, { error: 'Invalid BTW action' });
            return;
          }
          if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 20_000) {
            sendJson(res, 400, { error: 'BTW 訊息必須為 1–20000 字元' });
            return;
          }
          args = { generation, action: 'send', text: body.text.trim() };
        }
      }
      const rowid = enqueueControl(jid, 'btw:web', args);
      const deadline = Date.now() + 610_000;
      while (Date.now() < deadline && !res.destroyed) {
        const row = getControl(rowid);
        if (row?.status === 'done' || row?.status === 'failed') {
          const current = getChannel(jid);
          if (
            !current ||
            current.folder !== generation ||
            current.storageToken !== channel.storageToken ||
            current.ownershipEpoch !== channel.ownershipEpoch
          ) {
            sendJson(res, 409, { error: 'BTW 對話世代已變更；請重新開啟' });
          } else if (row.status === 'failed') {
            sendJson(res, 409, { error: row.result || 'BTW 執行失敗，草稿已保留' });
          } else {
            try {
              const result = JSON.parse(row.result || '{}');
              sendJson(res, 200, { available: true, generation, thread: result });
            } catch {
              sendJson(res, 502, { error: 'BTW 回應格式錯誤，請重新開啟' });
            }
          }
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!res.destroyed)
        sendJson(res, 504, { error: 'BTW 等待逾時；請重新開啟查看側聊再決定是否重送' });
      return;
    }

    // Four read modes, all index-backed range scans:
    //   ?after=<id>   catch-up after a reconnect (newer than id)
    //   ?before=<id>  one page of OLDER history (infinite scroll upward)
    //   ?around=<id>  a window centred on an event (jump to a search hit)
    //   (none)        the newest page — what a fresh open shows
    if (sub === 'events' && method === 'GET') {
      const limit = clampLimit(url.searchParams.get('limit'));
      const after = Number(url.searchParams.get('after') ?? '0');
      const before = Number(url.searchParams.get('before') ?? '0');
      const around = Number(url.searchParams.get('around') ?? '0');

      let events;
      if (Number.isFinite(around) && around > 0) {
        events = getWebEventsAround(jid, around, limit);
      } else if (Number.isFinite(before) && before > 0) {
        events = getWebEventsBefore(jid, before, limit);
      } else if (Number.isFinite(after) && after > 0) {
        events = getWebEventsSince(jid, after, limit);
      } else {
        events = getRecentWebEvents(jid, limit);
      }

      const oldest = events.length > 0 ? events[0].rowid : before > 0 ? before : 0;
      const newest = events.length > 0 ? events[events.length - 1].rowid : 0;
      sendJson(res, 200, {
        events: events.map(serializeEvent),
        busy: isChannelBusy(jid),
        // Opening a session mid-reply should show the text so far, not nothing.
        partial: getLiveOutput(jid),
        // Lets the client stop asking once it has reached either end.
        hasMore: oldest > 0 ? hasWebEventsBefore(jid, oldest) : false,
        hasMoreNewer: newest > 0 ? hasWebEventsAfter(jid, newest) : false,
        // Navigation may arrive from a notification before the browser's
        // session-list cache refreshes. Let that event request prove whether
        // the target is a live standard session, Life, or a frozen trash item.
        session: {
          jid: channel.jid,
          name: channel.name,
          kind: channel.kind ?? 'standard',
          ...(channel.kind === 'life' ? { generation: channel.folder } : {}),
          deleted: isChannelDeleted(jid),
        },
      });
      return;
    }

    if (sub === 'commands-running' && method === 'GET') {
      const rows = getRecentWebEvents(jid, 1000);
      const commands = new Map<string, any>();
      for (const row of rows) {
        if (row.kind !== 'system' || (row.role !== 'agy-command' && row.role !== 'claude-command'))
          continue;
        try {
          const command = JSON.parse(row.content);
          if (typeof command.id !== 'string') continue;
          commands.set(command.id, command);
        } catch {
          /* Ignore malformed historic records. */
        }
      }
      const busy = isChannelBusy(jid);
      sendJson(res, 200, {
        commands: [...commands.values()].reverse().map((command) => {
          let output = command.output;
          if (command.outputFile && command.state === 'running' && existsSync(command.outputFile)) {
            const tail = readOutputTail(command.outputFile);
            if (tail) output = tail;
          }
          const isClaude = command.role === 'claude-command';
          const timeoutMs = command.timeoutMs || (isClaude ? 1800000 : 120000);
          const stale = Date.now() - command.updatedAt > timeoutMs;
          const markUnknown = isClaude
            ? command.state === 'running' && stale
            : command.state === 'running' && (!busy || stale);
          return {
            ...command,
            output,
            state: markUnknown ? 'unknown' : command.state,
          };
        }),
        limited: rows.length === 1000,
      });
      return;
    }

    if (sub === 'subagents' && method === 'GET') {
      try {
        const owner = `${channel.storageToken}:${channel.folder}:${channel.ownershipEpoch}`;
        const query = {
          scope: url.searchParams.get('scope') || undefined,
          child: url.searchParams.get('child') || undefined,
          before: url.searchParams.has('before')
            ? Number(url.searchParams.get('before'))
            : undefined,
          after: url.searchParams.get('after') || undefined,
        };
        if (
          (query.child && !query.scope) ||
          (query.before !== undefined && (!Number.isSafeInteger(query.before) || query.before < 1))
        ) {
          sendJson(res, 400, {
            error: 'A child requires its parent scope and a valid history cursor',
          });
          return;
        }
        const cwd = channel.kind === 'life' ? config.piCwd : channel.cwdOverride || config.piCwd;
        const result = await readSubagents(resolveChannelSessionDir(channel.folder), owner, {
          ...query,
          cwd,
        });
        if (
          (await subagentParentScope(resolveChannelSessionDir(channel.folder), owner, cwd)) !==
          result.scope
        ) {
          throw new SubagentReadError('Parent session changed');
        }
        const current = getChannel(jid);
        if (
          !current ||
          current.storageToken !== channel.storageToken ||
          current.folder !== channel.folder ||
          current.ownershipEpoch !== channel.ownershipEpoch ||
          isChannelPurgePending(jid) ||
          isChannelQuarantinedForLifeArchive(jid)
        ) {
          sendJson(res, 409, { error: 'Parent session changed' });
          return;
        }
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, error instanceof SubagentReadError ? error.status : 503, {
          error:
            error instanceof SubagentReadError ? error.message : 'Subagent history is unavailable',
        });
      }
      return;
    }

    if (sub === 'media' && method === 'GET') {
      sendJson(res, 200, { items: listSessionMedia(jid) });
      return;
    }

    if (sub === 'search' && method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim();
      if (q.length < 2) {
        sendJson(res, 200, { hits: [], note: 'Type at least 2 characters' });
        return;
      }
      const hits = searchWebEvents(jid, q, clampLimit(url.searchParams.get('limit')));
      sendJson(res, 200, { hits });
      return;
    }

    if (sub === 'stream' && method === 'GET') {
      streamEvents(
        req,
        res,
        jid,
        Number(url.searchParams.get('after') ?? '0'),
        expectedLifeGeneration,
      );
      return;
    }

    if (!sub && method === 'PATCH') {
      const body = await readJson<{ name?: string }>(req);
      const name = (body.name ?? '').trim();
      if (!name) {
        sendJson(res, 400, { error: 'Name cannot be empty' });
        return;
      }
      try {
        renameChannel(jid, name, channel.folder, channel.storageToken, channel.ownershipEpoch);
        sendJson(res, 200, { ok: true, name: name.slice(0, 80) });
      } catch (error) {
        if ((error as Error).message === CHANNEL_GENERATION_CHANGED_ERROR) {
          sendJson(res, 409, { error: 'Session changed before it could be renamed' });
          return;
        }
        throw error;
      }
      return;
    }

    if (sub === 'messages' && method === 'POST') {
      const operationFolder = channel.folder;
      const operationId = beginChannelOperation(
        jid,
        operationFolder,
        channel.storageToken,
        channel.ownershipEpoch,
      );
      if (!operationId) {
        sendJson(res, 409, {
          error:
            channel.kind === 'life'
              ? 'Life session changed while this message was submitted'
              : 'Session changed while this message was submitted',
        });
        return;
      }
      const operationHeartbeat = heartbeatChannelOperation(operationId);

      try {
        const body = await readJson<{
          text?: string;
          quote?: string;
          attachments?: Array<{ name: string; dataBase64: string }>;
          secrets?: unknown;
          lifeGeneration?: unknown;
        }>(req, MAX_MESSAGE_BODY_BYTES);
        if (!operationHeartbeat.renew()) {
          sendJson(res, 409, {
            error:
              channel.kind === 'life'
                ? 'Life session changed while this message was submitted'
                : 'Session changed while this message was submitted',
          });
          return;
        }
        if (channel.kind === 'life') {
          const lifeGeneration = requireLifeGeneration(res, body?.lifeGeneration);
          if (!lifeGeneration) return;
          if (lifeGeneration !== operationFolder) {
            sendJson(res, 409, { error: 'Life session changed while this message was submitted' });
            return;
          }
        }

        const text = (body.text ?? '').trim();
        const quote = normalizeQuote(body.quote);
        const attachments = body.attachments ?? [];
        // Login details are sealed here, before anything is written: the
        // plain text never reaches SQLite, the transcript or the queue.
        let sealedSecrets: SealedSecret[];
        try {
          const inputs = normalizeSecretInputs(body.secrets);
          const publicKey = inputs.length > 0 ? getMeta(SECRET_PUBLIC_KEY_META) : undefined;
          if (inputs.length > 0 && !publicKey) {
            sendJson(res, 503, { error: '主機的 worker 還沒啟用登入資料加密，請先重啟 worker' });
            return;
          }
          sealedSecrets = publicKey ? inputs.map((input) => sealSecret(publicKey, input)) : [];
        } catch (error) {
          if (error instanceof SecretInputError) {
            sendJson(res, 400, { error: error.message });
            return;
          }
          throw error;
        }
        if (!text && !quote && attachments.length === 0 && sealedSecrets.length === 0) {
          sendJson(res, 400, { error: 'Message is empty' });
          return;
        }

        let savedPaths: SavedUploads;
        try {
          savedPaths = await saveUploads(jid, attachments, {
            operationId,
            standardFolder: channel.kind === 'standard' ? operationFolder : undefined,
            standardStorageToken: channel.kind === 'standard' ? channel.storageToken : undefined,
          });
        } catch (error) {
          if (!operationHeartbeat.renew()) {
            sendJson(res, 409, {
              error:
                channel.kind === 'life'
                  ? 'Life session changed while uploads were saved'
                  : 'Session changed while uploads were saved',
            });
            return;
          }
          throw error;
        }
        if (!operationHeartbeat.renew()) {
          await cleanupOperationUploads(savedPaths);
          sendJson(res, 409, {
            error:
              channel.kind === 'life'
                ? 'Life session changed while uploads were saved'
                : 'Session changed while uploads were saved',
          });
          return;
        }

        // Capture exactly the first normal prompt for an independent title job.
        // The message and title source commit together, so a crash cannot let a
        // later turn take this first-turn slot. The worker erases its copy after
        // the in-process statistical title extraction finishes.
        const titleSource = buildSessionTitleSource(
          text,
          quote,
          attachments.map((file) => file.name),
        );
        const immediateSessionTitle = titleSource ? extractSessionTitle(titleSource) : undefined;
        const queuedMessage = {
          sender: 'web',
          senderName: 'web',
          content: buildQuotedPrompt(text, quote),
          timestamp: new Date().toISOString(),
          // AttachmentMeta shape, using the local-file variant: media.ts copies
          // these instead of fetching, so uploads flow through the same
          // transcode/voice-ASR/@file pipeline as Discord attachments.
          attachments:
            savedPaths.files.length > 0
              ? JSON.stringify(
                  savedPaths.files.map((filePath, i) => ({
                    url: '',
                    name: attachments[i]?.name ?? 'file',
                    contentType: '',
                    size: 0,
                    filePath,
                  })),
                )
              : null,
          sessionTitlePrompt: titleSource,
          immediateSessionTitle,
          secrets: sealedSecrets,
        };
        let messageRowid: number;
        let eventId: number;
        try {
          const committed = commitWebMessageOperation({
            operationId,
            channelJid: jid,
            expectedFolder: operationFolder,
            event: {
              kind: 'message',
              role: 'user',
              content: withSecretNames(buildQuotedDisplay(text, quote), sealedSecrets),
              files: savedPaths.urls,
            },
            message: queuedMessage,
          });
          messageRowid = committed.messageRowid;
          eventId = committed.eventId;
        } catch (error) {
          await cleanupOperationUploads(savedPaths);
          if ((error as Error).message === CHANNEL_GENERATION_CHANGED_ERROR) {
            sendJson(res, 409, {
              error:
                channel.kind === 'life'
                  ? 'Life session changed before the message committed'
                  : 'Session changed before the message committed',
            });
            return;
          }
          throw error;
        }

        const titleJob = getSessionTitleJob(jid);
        const appliedSessionTitle =
          immediateSessionTitle &&
          titleJob?.status === 'done' &&
          titleJob.message_rowid === messageRowid &&
          getChannel(jid)?.name === immediateSessionTitle
            ? immediateSessionTitle
            : undefined;
        sendJson(res, 200, {
          ok: true,
          eventId,
          files: savedPaths.urls,
          ...(appliedSessionTitle ? { sessionTitle: appliedSessionTitle } : {}),
        });
        return;
      } finally {
        operationHeartbeat.stop();
        if (operationId) finishChannelOperation(operationId);
      }
    }

    if (sub === 'commands' && method === 'POST') {
      const operationFolder = channel.folder;
      const operationId = beginChannelOperation(
        jid,
        operationFolder,
        channel.storageToken,
        channel.ownershipEpoch,
      );
      if (!operationId) {
        sendJson(res, 409, {
          error:
            channel.kind === 'life'
              ? 'Life session changed while this command was submitted'
              : 'Session changed while this command was submitted',
        });
        return;
      }
      const operationHeartbeat = heartbeatChannelOperation(operationId);

      try {
        const body = await readJson<{
          command?: string;
          args?: Record<string, string>;
          source?: string;
          lifeGeneration?: unknown;
        }>(req);
        if (!operationHeartbeat.renew()) {
          sendJson(res, 409, {
            error:
              channel.kind === 'life'
                ? 'Life session changed while this command was submitted'
                : 'Session changed while this command was submitted',
          });
          return;
        }
        if (channel.kind === 'life') {
          const lifeGeneration = requireLifeGeneration(res, body?.lifeGeneration);
          if (!lifeGeneration) return;
          if (lifeGeneration !== operationFolder) {
            sendJson(res, 409, { error: 'Life session changed while this command was submitted' });
            return;
          }
        }

        const command = resolveWebUsageCommand(
          (body.command ?? '').trim(),
          channel.modelOverride ||
            effectiveModeModelDefault(channel.kind ?? 'standard') ||
            config.piModel ||
            '',
          body.source,
        );
        if (
          channel.kind === 'life' &&
          ['pi model', 'pi reset-model', 'pi cwd', 'pi reset-cwd'].includes(command)
        ) {
          sendJson(res, 409, { error: 'Life always uses default settings' });
          return;
        }
        const allCommands = getMergedCommands();
        if (!allCommands.some((c) => c.name === command)) {
          sendJson(res, 400, { error: `Unknown command: ${command}` });
          return;
        }

        // Echo and enqueue commit together under the request lease so a soft
        // delete, purge claim, or Life generation change cannot split them.
        let rowid: number;
        try {
          rowid = commitLifeControlOperation({
            operationId,
            channelJid: jid,
            expectedFolder: operationFolder,
            command,
            args: body.args ?? {},
          });
        } catch (error) {
          if ((error as Error).message === CHANNEL_GENERATION_CHANGED_ERROR) {
            sendJson(res, 409, {
              error:
                channel.kind === 'life'
                  ? 'Life session changed before the command committed'
                  : 'Session changed before the command committed',
            });
            return;
          }
          throw error;
        }
        sendJson(res, 200, { ok: true, rowid });
        return;
      } finally {
        operationHeartbeat.stop();
        if (operationId) finishChannelOperation(operationId);
      }
    }
  }

  sendJson(res, 404, { error: 'Not found' });
}

/**
 * Stage browser uploads on disk and return both the pi-facing paths and the
 * browser-facing URLs (so the user's own photo renders in their bubble).
 */
interface SavedUploads {
  files: string[];
  urls: string[];
  operationDirs: string[];
  cleanupPaths: string[];
  pruneDirs: string[];
}

async function cleanupOperationUploads(saved: SavedUploads): Promise<void> {
  const targets = saved.operationDirs.length > 0 ? saved.operationDirs : saved.cleanupPaths;
  await Promise.all(
    targets.map((target) => rm(target, { recursive: true, force: true }).catch(() => {})),
  );
  // Remove now-empty generation namespaces left by a revoked standard request.
  // rmdir is deliberately non-recursive: another committed/concurrent operation
  // keeps the owner namespace intact instead of being caught by stale cleanup.
  await Promise.all(saved.pruneDirs.map((target) => rmdir(target).catch(() => {})));
}

async function saveUploads(
  jid: string,
  attachments: Array<{ name: string; dataBase64: string }>,
  options: {
    operationId: string;
    standardFolder?: string;
    standardStorageToken?: string;
  },
): Promise<SavedUploads> {
  if (attachments.length === 0) {
    return { files: [], urls: [], operationDirs: [], cleanupPaths: [], pruneDirs: [] };
  }

  // A standard request stages outside the owner's durable media/upload roots,
  // below a generation-specific and operation-unique namespace. If its lease
  // expires while an fs call is suspended, late staging/cleanup can affect only
  // that random operation path, never a later owner reusing the JID/folder.
  // Life retains its existing per-owner layout because archive rotation moves
  // that complete root and rewrites its stable media URLs atomically.
  const standardOwner = options.standardFolder
    ? standardUploadOwnerDirName(jid, options.standardFolder, options.standardStorageToken ?? '')
    : undefined;
  const relativeOperationDir = standardOwner
    ? join('.operations', standardOwner, options.operationId)
    : join(mediaDirName(jid), '.operations', options.operationId);
  const uploadDir = join(config.webUploadDir, relativeOperationDir);
  const mediaDir = join(config.webMediaDir, relativeOperationDir);
  const operationDirs = [uploadDir, mediaDir];
  const pruneDirs = standardOwner ? [dirname(uploadDir), dirname(mediaDir)] : [];
  const cleanupPaths: string[] = [];

  try {
    await mkdir(uploadDir, { recursive: true });
    await mkdir(mediaDir, { recursive: true });

    const files: string[] = [];
    const urls: string[] = [];

    for (const attachment of attachments) {
      const safeName = mediaFileName(randomUUID().slice(0, 8), attachment.name);
      const buffer = Buffer.from(attachment.dataBase64, 'base64');

      if (buffer.length > config.webMaxAttachmentBytes) {
        throw new Error(
          `Attachment exceeds the ${megabytes(config.webMaxAttachmentBytes)} size limit: ${attachment.name} (${megabytes(buffer.length)})`,
        );
      }

      const piPath = join(uploadDir, safeName);
      cleanupPaths.push(piPath);
      await writeFile(piPath, buffer);
      files.push(piPath);

      // A second copy under the served media root — webUploadDir is deliberately
      // not exposed over HTTP.
      const servedPath = join(mediaDir, safeName);
      cleanupPaths.push(servedPath);
      await writeFile(servedPath, buffer);
      if (standardOwner) {
        urls.push(`/media/.operations/${standardOwner}/${options.operationId}/${safeName}`);
      } else {
        urls.push(mediaUrl(jid, `.operations/${options.operationId}/${safeName}`));
      }
    }

    return { files, urls, operationDirs, cleanupPaths, pruneDirs };
  } catch (error) {
    await cleanupOperationUploads({
      files: [],
      urls: [],
      operationDirs,
      cleanupPaths,
      pruneDirs,
    });
    throw error;
  }
}

/**
 * SSE tail of a channel's events.
 *
 * Polls SQLite rather than being pushed to, because the producer is a different
 * process (and container). At 400ms the lag is invisible next to how long pi
 * takes to think, and it keeps the two halves coupled only through the DB.
 */
function streamEvents(
  req: IncomingMessage,
  res: ServerResponse,
  jid: string,
  afterRowid: number,
  expectedLifeGeneration?: string,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    // Without this an nginx/Tailscale hop may buffer the stream into silence.
    'x-accel-buffering': 'no',
  });

  const streamGeneration = expectedLifeGeneration ?? null;
  let cursor = afterRowid;
  let lastBusy: boolean | undefined;
  let lastLiveSeq = -1;
  let closed = false;

  const send = (event: string, data: unknown) => {
    if (closed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('hello', { cursor });
  if (streamGeneration) send('generation', { generation: streamGeneration });

  const timer = setInterval(() => {
    if (closed) return;
    try {
      const snapshot = getWebStreamSnapshot(jid, cursor);
      if (streamGeneration) {
        const current = snapshot.channel;
        const currentGeneration = current?.kind === 'life' ? current.folder : null;
        if (currentGeneration !== streamGeneration) {
          send('generation', { generation: currentGeneration });
          cleanup();
          res.end();
          return;
        }
      }

      const rows = snapshot.rows;
      for (const row of rows) {
        cursor = row.rowid;
        send('event', serializeEvent(row));
      }

      const busy = snapshot.busy;
      if (busy !== lastBusy) {
        lastBusy = busy;
        send('busy', { busy });
      }

      // The reply as it is being generated. Sent only when it changes, and
      // once more as null when it ends, so the client can drop the preview
      // exactly when the finished message row arrives.
      const live = snapshot.live;
      const liveSeq = live?.seq ?? 0;
      // Drain reconnect batches before clearing a preview whose final may be
      // in the next page. A new turn can also reuse seq=1 between two polls.
      if (!snapshot.hasMore && (liveSeq !== lastLiveSeq || (rows.length > 0 && live))) {
        lastLiveSeq = liveSeq;
        send(
          'partial',
          live ? { content: live.content, thinking: live.thinking, seq: live.seq } : null,
        );
      }
    } catch (err: any) {
      logger.warn({ err: err.message, jid }, 'SSE poll failed');
    }
  }, 400);

  // Comment frames keep intermediaries from reaping an idle stream while pi is
  // thinking for minutes with nothing to say.
  const keepAlive = setInterval(() => {
    if (!closed) res.write(': keep-alive\n\n');
  }, 15_000);

  const cleanup = () => {
    closed = true;
    clearInterval(timer);
    clearInterval(keepAlive);
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
}
