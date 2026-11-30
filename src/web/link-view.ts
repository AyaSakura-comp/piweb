import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import zlib from 'node:zlib';

/**
 * A link opened inside piweb instead of leaving it (「每次點開連接都不知道怎麼返回
 * piweb」, 2026-11-30): the Home Screen app has no tabs and no back button, so a
 * link it hands to iOS leaves it with no plain way back. The page asks here what
 * the link is before showing it in its own viewer, whose ✕ goes back:
 *
 * - `frame`: the site lets other pages show it (no X-Frame-Options / CSP
 *   frame-ancestors refusing), so the viewer shows the site itself;
 * - `page`: the site refuses, but its page reads without its scripts (a news
 *   story, a blog post): the viewer shows that page as fetched here, with
 *   nothing in it running;
 * - `away`: neither (an app that needs its scripts, a login wall, a file, an
 *   error): only the browser can show it.
 *
 * The browser cannot read another site's headers (no CORS), so the web tier
 * asks. It only asks the public internet: every address a name resolves to is
 * checked, at every redirect, and the box's own network, Tailscale's and
 * loopback are refused, as are other ports than the web's.
 */

export interface LinkView {
  /** Where the link led, after its redirects. */
  url: string;
  mode: 'frame' | 'page' | 'away';
  /** The site's name, else its host. */
  site: string;
  title: string | null;
  description: string | null;
  /** The page's own picture (og:image), https only. */
  image: string | null;
  /** For `page`: the page to show, scripts and frames taken out. */
  html: string | null;
}

export interface FetchedPage {
  /** Where it was fetched from, after redirects. */
  url: string;
  status: number;
  /** Lower-case names; repeated headers joined with ", ". */
  headers: Record<string, string>;
  /** The page's text when it is HTML, else null. */
  body: string | null;
}

export type FetchPage = (url: string) => Promise<FetchedPage>;

const FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 5;
/** Enough for any article; the rest of a bigger page is left off. */
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const MAX_URL_LENGTH = 4096;
/** A page with less text than this without its scripts is an app's shell, not something to read. */
const MIN_TEXT_CHARS = 200;
const KEEP_MS = 10 * 60 * 1000;
const MAX_KEPT = 12;
/** As the phone that will show it: sites send their phone pages. */
const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const HTML_TYPE = /^\s*(text\/html|application\/xhtml\+xml)\b/i;
/** Bot checks and blocks, which read as text but are not the page. */
const NOT_THE_PAGE =
  /just a moment|attention required|access denied|verify you are (a )?human|are you a robot|captcha|請稍候|存取被拒/i;

const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT, and Tailscale's addresses
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
}
// IPv4-mapped addresses (::ffff:a.b.c.d) are checked against the IPv4 rules
// above by BlockList itself; a rule for all of ::ffff:0:0/96 would refuse every
// IPv4 address too.
for (const [net, bits] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['64:ff9b::', 96], // NAT64
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 carries an IPv4 address
  ['fc00::', 7], // unique local, and Tailscale's
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  NOT_PUBLIC.addSubnet(net, bits, 'ipv6');
}

/** True for an address on the public internet. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return false;
  return !NOT_PUBLIC.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

class RefusedTarget extends Error {}

/** Throws unless `target` is an http(s) address on the web's ports, by name or by a public address. */
function checkTarget(target: URL): void {
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new RefusedTarget(`Not a web address: ${target.protocol}`);
  }
  if (target.port && target.port !== '80' && target.port !== '443') {
    throw new RefusedTarget(`Port ${target.port} is not the web's`);
  }
  if (target.username || target.password) throw new RefusedTarget('Address carries a login');
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new RefusedTarget(`${host} is not public`);
}

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

/** dns.lookup that answers only with public addresses (a name resolving to the box's own network fails). */
function publicLookup(
  hostname: string,
  options: { all?: boolean },
  callback: LookupCallback,
): void {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(error, '');
      return;
    }
    const fine = addresses.filter((entry) => isPublicAddress(entry.address));
    if (!fine.length) {
      callback(
        Object.assign(new RefusedTarget(`${hostname} is not public`), { code: 'ENOTPUBLIC' }),
        '',
      );
      return;
    }
    if (options.all) callback(null, fine);
    else callback(null, fine[0].address, fine[0].family);
  });
}

function requestOnce(target: URL, signal: AbortSignal): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const client = target.protocol === 'https:' ? https : http;
    const request = client.request(
      target,
      {
        method: 'GET',
        signal,
        // Node calls it with or without `all`; publicLookup answers both.
        lookup: publicLookup as unknown as http.RequestOptions['lookup'],
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-TW,zh;q=0.9,en;q=0.7',
          'accept-encoding': 'gzip, deflate, br',
        },
      },
      resolve,
    );
    request.on('error', reject);
    request.end();
  });
}

function flatHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    flat[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return flat;
}

/** The body, unpacked, up to MAX_BODY_BYTES (a longer page is cut there). */
function readBody(response: http.IncomingMessage, encoding: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const kind = encoding.trim().toLowerCase();
    const stream =
      kind === 'gzip' || kind === 'x-gzip'
        ? response.pipe(zlib.createGunzip())
        : kind === 'deflate'
          ? response.pipe(zlib.createInflate())
          : kind === 'br'
            ? response.pipe(zlib.createBrotliDecompress())
            : response;
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks, Math.min(size, MAX_BODY_BYTES)));
    };
    stream.on('data', (chunk: Buffer) => {
      if (done) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size >= MAX_BODY_BYTES) {
        finish();
        response.destroy();
      }
    });
    stream.on('end', finish);
    stream.on('error', (error) => {
      // A cut-off compressed stream still gave what it had.
      if (chunks.length) finish();
      else if (!done) {
        done = true;
        reject(error);
      }
    });
    response.on('aborted', finish);
  });
}

/** The page's text in the charset its headers or its own <meta> name, else UTF-8. */
export function decodePage(bytes: Buffer, contentType: string): string {
  const head = bytes.subarray(0, 4096).toString('latin1');
  const named =
    /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(named.toLowerCase()).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** Fetches `url` from the public internet only (see checkTarget / publicLookup), following its redirects. */
export async function fetchPublicPage(url: string): Promise<FetchedPage> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let target = new URL(url);
  for (let hop = 0; ; hop++) {
    checkTarget(target);
    const response = await requestOnce(target, signal);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location && hop < MAX_REDIRECTS) {
      response.resume();
      target = new URL(location, target);
      continue;
    }
    const headers = flatHeaders(response.headers);
    const type = headers['content-type'] ?? '';
    if (!HTML_TYPE.test(type)) {
      response.destroy();
      return { url: target.href, status, headers, body: null };
    }
    const bytes = await readBody(response, headers['content-encoding'] ?? '');
    return { url: target.href, status, headers, body: decodePage(bytes, type) };
  }
}

/**
 * Whether the site lets another page show it in a frame. CSP frame-ancestors
 * decides when a policy has it (browsers then ignore X-Frame-Options);
 * otherwise X-Frame-Options DENY / SAMEORIGIN (and ALLOW-FROM, which WebKit
 * does not know, counted as a no) refuses.
 */
export function letsOthersFrame(headers: Record<string, string>): boolean {
  const policies = (headers['content-security-policy'] ?? '').split(',');
  let said = false;
  for (const policy of policies) {
    for (const directive of policy.split(';')) {
      const [name, ...sources] = directive.trim().toLowerCase().split(/\s+/);
      if (name !== 'frame-ancestors') continue;
      said = true;
      if (!sources.some((source) => source === '*' || source === 'https:')) return false;
    }
  }
  if (said) return true;
  const options = (headers['x-frame-options'] ?? '').toLowerCase();
  return !/deny|sameorigin|allow-from/.test(options);
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code =
        name[1] === 'x' || name[1] === 'X'
          ? parseInt(name.slice(2), 16)
          : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function clean(text: string | null | undefined, max: number): string | null {
  if (!text) return null;
  const tidy = decodeEntities(text).replace(/\s+/g, ' ').trim();
  if (!tidy) return null;
  return tidy.length > max ? `${tidy.slice(0, max - 1)}…` : tidy;
}

/** `name`'s value in one tag's text, unquoted; null when the tag has no such attribute. */
function attribute(tag: string, name: string): string | null {
  const found = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
  if (!found) return null;
  return found[2] ?? found[3] ?? found[4] ?? '';
}

/** The content of `<meta property|name="key">`, first of the keys found. */
function metaContent(html: string, keys: string[]): string | null {
  const head = html.slice(0, 200_000);
  for (const key of keys) {
    for (const [tag] of head.matchAll(/<meta\b[^>]*>/gi)) {
      const named = (attribute(tag, 'property') ?? attribute(tag, 'name') ?? '').toLowerCase();
      if (named === key) {
        const content = attribute(tag, 'content');
        if (content) return content;
      }
    }
  }
  return null;
}

function absolute(value: string | null, base: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(decodeEntities(value.trim()), base);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** The page's own title, site name, description and picture. */
export function pageFacts(html: string, url: string) {
  const title =
    clean(metaContent(html, ['og:title', 'twitter:title']), 200) ??
    clean(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html.slice(0, 200_000))?.[1], 200);
  return {
    title,
    site: clean(metaContent(html, ['og:site_name', 'application-name']), 80),
    description: clean(
      metaContent(html, ['og:description', 'description', 'twitter:description']),
      300,
    ),
    image: absolute(metaContent(html, ['og:image', 'og:image:url', 'twitter:image']), url),
  };
}

/** The text a reader sees without the page's scripts, in characters. */
export function textWithoutScripts(html: string): number {
  const body = html
    .replace(/<head\b[\s\S]*?<\/head\s*>/i, ' ')
    .replace(/<(script|style|template|svg|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return [...decodeEntities(body).replace(/\s+/g, '')].length;
}

const LAZY_SOURCES = [
  'data-src',
  'data-original',
  'data-lazy-src',
  'data-lazy',
  'data-url',
  'data-actualsrc',
  'data-echo',
];
const LAZY_SETS = ['data-srcset', 'data-lazy-srcset', 'data-original-set'];
/** A stand-in a lazy loader swaps for the real picture. */
const STAND_IN =
  /^(data:|about:blank)|holder|blank\.|spacer|lazy|loading|grey\.|gray\.|transparent|1x1|pixel\./i;

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function setAttribute(tag: string, name: string, value: string): string {
  const quoted = `${name}="${escapeAttribute(value)}"`;
  const at = new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s"'>]+)`, 'i');
  if (at.test(tag)) return tag.replace(at, ` ${quoted}`);
  return tag.replace(/^<(\w+)/, `<$1 ${quoted}`);
}

/** Pictures a script would have loaded (data-src and the like) get their real address. */
function realPicture(tag: string): string {
  let out = tag;
  const lazy = LAZY_SOURCES.map((name) => attribute(tag, name)).find(
    (value) => value && !STAND_IN.test(value),
  );
  const src = attribute(tag, 'src');
  // A lazy loader's class (lazyload, lazy) says src is its stand-in, whatever it is called.
  const lazyClass = /(^|\s)lazy/i.test(attribute(tag, 'class') ?? '');
  if (lazy && (!src || lazyClass || STAND_IN.test(src))) out = setAttribute(out, 'src', lazy);
  const lazySet = LAZY_SETS.map((name) => attribute(tag, name)).find(Boolean);
  const srcset = attribute(tag, 'srcset');
  if (lazySet && (!srcset || STAND_IN.test(srcset))) out = setAttribute(out, 'srcset', lazySet);
  return out;
}

/**
 * Where a link in a page shown without scripts goes instead (its address after
 * the `=`, encoded): the frame navigates itself there, to a blank page of the
 * viewer's own origin, and the viewer reads the address and opens it. A page
 * that runs no script cannot tell the viewer otherwise: WebKit and Chromium
 * do not run even the viewer's listeners for a tap in it.
 */
export const FOLLOW_PREFIX = 'about:blank#piweb-follow=';

/**
 * Its links rewritten for the viewer: a web address to FOLLOW_PREFIX, a jump
 * within the page to `about:srcdoc#…` (the frame's own address: it scrolls,
 * where `#…` would resolve against <base> and leave), mail and phone links to
 * a new window (the Mail and Phone apps).
 */
function followableLink(tag: string, base: string): string {
  const href = attribute(tag, 'href');
  if (href === null) return tag;
  let out = tag.replace(/\starget\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/i, '');
  const raw = decodeEntities(href.trim());
  if (raw.startsWith('#'))
    return setAttribute(setAttribute(out, 'href', `about:srcdoc${raw}`), 'target', '_self');
  let target: URL;
  try {
    target = new URL(raw, base);
  } catch {
    return setAttribute(out, 'href', 'about:srcdoc#');
  }
  if (target.protocol === 'http:' || target.protocol === 'https:') {
    out = setAttribute(out, 'href', FOLLOW_PREFIX + encodeURIComponent(target.href));
    return setAttribute(out, 'target', '_self');
  }
  if (target.protocol === 'mailto:' || target.protocol === 'tel:') {
    return setAttribute(setAttribute(out, 'href', target.href), 'target', '_blank');
  }
  // javascript: and the like: nothing (no script runs anyway).
  return setAttribute(out, 'href', 'about:srcdoc#');
}

/**
 * The page to show for `page`: its scripts, frames, plug-ins, refreshes and
 * preloads taken out; its relative addresses kept on its site (<base>); its
 * links made to open in the viewer (followableLink); a policy that runs no
 * script whatever is left; no referrer sent. The viewer's frame also runs no
 * script (sandbox), so the taking out is size and tidiness, not the safety.
 */
export function stillPage(html: string, url: string): string {
  const ownBase = /<base\b[^>]*>/i.exec(html)?.[0];
  const base = (ownBase && absolute(attribute(ownBase, 'href'), url)) || url;
  let page = html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*>/gi, '')
    .replace(/<(iframe|frame|object|embed|portal)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(iframe|frame|frameset|object|embed|portal|base)\b[^>]*>/gi, '')
    .replace(
      /<meta\b[^>]*http-equiv\s*=\s*["']?(refresh|content-security-policy|set-cookie)\b[^>]*>/gi,
      '',
    )
    .replace(
      /<link\b[^>]*rel\s*=\s*["']?(preload|modulepreload|prefetch|preconnect|dns-prefetch|manifest|serviceworker)\b[^>]*>/gi,
      '',
    )
    // Fetched as the frame's (piweb's) origin, a `crossorigin` stylesheet or
    // picture needs the site to allow piweb by CORS, which it does not: plain.
    .replace(/<(link|img|source|video|audio)\b[^>]*>/gi, (tag) =>
      tag.replace(/\s(crossorigin|integrity)(\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/gi, ''),
    )
    .replace(/<(img|source)\b[^>]*>/gi, realPicture)
    .replace(/<(a|area)\b[^>]*>/gi, (tag) => followableLink(tag, base));
  const viewport = /<meta\b[^>]*name\s*=\s*["']?viewport/i.test(page)
    ? ''
    : '<meta name="viewport" content="width=device-width, initial-scale=1">';
  const head =
    '<meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'">` +
    '<meta name="referrer" content="no-referrer">' +
    `<base href="${escapeAttribute(base)}">` +
    viewport;
  if (/<head\b[^>]*>/i.test(page)) page = page.replace(/<head\b[^>]*>/i, (tag) => tag + head);
  else if (/<html\b[^>]*>/i.test(page))
    page = page.replace(/<html\b[^>]*>/i, (tag) => `${tag}<head>${head}</head>`);
  else page = `<head>${head}</head>${page}`;
  return page;
}

/** What the viewer is to do with `fetched`. */
export function viewOf(fetched: FetchedPage): LinkView {
  const host = new URL(fetched.url).hostname.replace(/^www\./, '');
  const facts = fetched.body ? pageFacts(fetched.body, fetched.url) : null;
  const view: LinkView = {
    url: fetched.url,
    mode: 'away',
    site: facts?.site ?? host,
    title: facts?.title ?? null,
    description: facts?.description ?? null,
    image: facts?.image ?? null,
    html: null,
  };
  const framed = fetched.url.startsWith('https:') && letsOthersFrame(fetched.headers);
  // Turned away here (Wikipedia answers this server 403, Cloudflare asks it
  // to prove it is human) is not turned away on the phone: the site itself,
  // when it lets a frame show it; else the browser.
  const titleTag = fetched.body
    ? /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(fetched.body.slice(0, 200_000))?.[1]
    : '';
  if (
    fetched.status >= 400 ||
    NOT_THE_PAGE.test(view.title ?? '') ||
    NOT_THE_PAGE.test(titleTag ?? '')
  ) {
    const unseen = { ...view, site: host, title: null, description: null, image: null };
    return framed ? { ...unseen, mode: 'frame' } : unseen;
  }
  // A PDF, a picture, a download: the browser's.
  if (!fetched.body) return view;
  if (framed) return { ...view, mode: 'frame' };
  if (textWithoutScripts(fetched.body) < MIN_TEXT_CHARS) return view;
  return { ...view, mode: 'page', html: stillPage(fetched.body, fetched.url) };
}

/** The link in `/api/link-view?url=…`: an absolute http(s) address, else null. */
export function linkViewUrl(params: URLSearchParams): string | null {
  const value = (params.get('url') ?? '').trim();
  if (!value || value.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

/** True when the link is somewhere this server will not go (not the public internet, another port). */
export function isRefused(error: unknown): boolean {
  return error instanceof RefusedTarget || (error as { code?: string })?.code === 'ENOTPUBLIC';
}

/**
 * Answers what a link is for the viewer, keeping a few answers a while; several
 * asking for the same link share one fetch. A link this server will not fetch
 * is `away`; one that did not answer throws (the phone may still reach it).
 */
export function createLinkViewer(
  fetchPage: FetchPage = fetchPublicPage,
  now: () => number = Date.now,
) {
  const kept = new Map<string, { at: number; view: LinkView }>();
  const asking = new Map<string, Promise<LinkView>>();

  async function find(url: string): Promise<LinkView> {
    try {
      return viewOf(await fetchPage(url));
    } catch (error) {
      if (!isRefused(error)) throw error;
      const host = (() => {
        try {
          return new URL(url).hostname;
        } catch {
          return url;
        }
      })();
      return {
        url,
        mode: 'away',
        site: host,
        title: null,
        description: null,
        image: null,
        html: null,
      };
    }
  }

  return async function linkView(url: string): Promise<LinkView> {
    const hit = kept.get(url);
    if (hit && now() - hit.at < KEEP_MS) return hit.view;
    const pending = asking.get(url);
    if (pending) return pending;
    const ask = find(url)
      .then((view) => {
        kept.delete(url);
        kept.set(url, { at: now(), view });
        while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
        return view;
      })
      .finally(() => asking.delete(url));
    asking.set(url, ask);
    return ask;
  };
}
