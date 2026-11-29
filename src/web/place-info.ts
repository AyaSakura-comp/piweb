/**
 * What Google Maps says of a place: its rating, kind, opening hours, phone and
 * website, for the info card over its pin on the full-screen map
 * (「可以做成把一部分的Google map 資訊卡貼在這裡嗎」, 2026-11-29, the space above a
 * selected pin circled); then its photos, what it is, lines from its reviews
 * and what they mention (「點開資訊可不可以多一點」, 2026-11-29).
 *
 * Read from Google's keyless map embed (the page "Share → Embed a map" gives),
 * which carries the card it shows as data: ~4 KB, no API key. The rest comes
 * from the place data Google Maps' own page loads for it (`/maps/preview/place`,
 * asked by the place's id the embed gives, ~30 KB). The browser cannot read
 * either (no CORS), so the web tier asks. Their layout is Google's and
 * undocumented: every field is checked for its shape and one that does not
 * fit is left out, never guessed; when the place data does not answer, the
 * card is the embed's alone.
 */

export interface PlaceInfoStatus {
  /** 「營業中 · 打烊時間：22:00」, as Google words it now. */
  text: string;
  /** Parts Google colours: [start, end) in `text`, for light and dark themes. */
  spans: Array<{ start: number; end: number; light: string; dark: string }>;
}

export interface PlaceInfo {
  name: string;
  address: string;
  /** [lat, lon] */
  point: [number, number] | null;
  rating: number | null;
  reviews: number | null;
  reviewsUrl: string | null;
  category: string | null;
  phone: string | null;
  website: { url: string; label: string } | null;
  status: PlaceInfoStatus | null;
  /** Today's opening hours, e.g. ["11:00–15:30", "17:00–00:00"]. */
  today: string[] | null;
  /** The week from today, in Google's words: { day: '星期三', hours: ['休息'] }. */
  week: Array<{ day: string; hours: string[]; today: boolean }> | null;
  /** The place itself in Google Maps. */
  mapsUrl: string;
  /** Google's line on what it is: 「歷史悠久的前荷蘭殖民堡壘」. */
  summary: string | null;
  /** Its longer description. */
  about: string | null;
  /** Photos of it, each Google's address without a size (`=w…-h…-p-k-no` asks for one). */
  photos: string[];
  /** Lines from its reviews, as Google picks them; no names. */
  quotes: string[];
  /** What its reviews mention most, and in how many. */
  mentions: Array<{ text: string; count: number | null }>;
}

/** What only the place data has: everything after the embed's card. */
export type PlaceMore = Pick<PlaceInfo, 'summary' | 'about' | 'photos' | 'quotes' | 'mentions'>;

const NO_MORE: PlaceMore = { summary: null, about: null, photos: [], quotes: [], mentions: [] };

const EMBED_URL = 'https://maps.google.com/maps';
const PREVIEW_URL = 'https://www.google.com/maps/preview/place';
/**
 * What Google Maps' page asks of `/maps/preview/place` for a place (2026-11-29),
 * its id where `{id}` is: the photos, reviews and descriptions come only when
 * asked for like this.
 */
const PREVIEW_PB =
  '!1m14!1s{id}!3m12!1m3!1d57833.61903235106!2d121.46769920000001!3d25.047601300000004' +
  '!2m3!1f0.0!2f0.0!3f0.0!3m2!1i1024!2i768!4f13.1!12m4!2m3!1i360!2i120!4i8!13m57!2m2!1i203' +
  '!2i100!3m2!2i4!5b1!6m6!1m2!1i86!2i86!1m2!1i408!2i240!7m33!1m3!1e1!2b0!3e3!1m3!1e2!2b1' +
  '!3e2!1m3!1e2!2b0!3e3!1m3!1e8!2b0!3e3!1m3!1e10!2b0!3e3!1m3!1e10!2b1!3e2!1m3!1e10!2b0' +
  '!3e4!1m3!1e9!2b1!3e2!2b1!9b0!15m8!1m7!1m2!1m1!1e2!2m2!1i195!2i195!3i20!15m109!1m26' +
  '!13m9!2b1!3b1!4b1!6i1!8b1!9b1!14b1!20b1!25b1!18m15!3b1!4b1!5b1!6b1!13b1!14b1!17b1' +
  '!21b1!22b1!30b1!32b1!33m1!1b1!34b1!36e2!10m1!8e3!11m1!3e1!17b1!20m2!1e3!1e6!24b1!25b1' +
  '!26b1!27b1!29b1!30m1!2b1!36b1!37b1!39m3!2m2!2i1!3i1!43b1!52b1!54m1!1b1!55b1!56m1!1b1' +
  '!61m2!1m1!1e1!65m5!3m4!1m3!1m2!1i224!2i298!72m22!1m8!2b1!5b1!7b1!12m4!1b1!2b1!4m1!1e1' +
  '!4b1!8m10!1m6!4m1!1e1!4m1!1e3!4m1!1e4' +
  '!3sother_user_google_review_posts__and__hotel_and_vr_partner_review_posts!6m1!1e1!9b1' +
  '!89b1!90m2!1m1!1e2!98m4!1b1!2b1!3b1!6b0!103b1!113b1!114m3!1b1!2m1!1b1!117b1!122m1!1b1' +
  '!126b1!127b1!128m1!1b1!21m0!22m1!1e81!30m8!3b1!6m2!1b1!2b1!7m2!1e3!2b1!9b1!34m5!7b1' +
  '!10b1!14b1!15m1!1b0!37i805';
const MAX_PHOTOS = 3;
const MAX_QUOTES = 3;
const MAX_MENTIONS = 5;
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 6000;
/** Opening hours read "open now" or "closed": not kept for long. */
const KEEP_MS = 15 * 60 * 1000;
const KEEP_MISS_MS = 60 * 60 * 1000;
const MAX_KEPT = 300;
const MAX_AT_ONCE = 3;
/** A place found by its name alone counts only this near the map's pin. */
const NAME_ONLY_KM = 5;

/** The array literal passed to `initEmbed(...)`, or null. */
export function embedData(html: string): unknown {
  const at = html.indexOf('initEmbed(');
  if (at < 0) return null;
  const start = html.indexOf('[', at);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

const FEATURE_ID = /^0x[0-9a-f]+:0x[0-9a-f]+$/i;

/** The one place the embed shows: `[[featureId, …, [lat, lon]], name, …]`. */
function placeRecord(node: unknown, depth = 0): unknown[] | null {
  if (!Array.isArray(node) || depth > 12) return null;
  const head = node[0];
  if (
    Array.isArray(head) &&
    typeof head[0] === 'string' &&
    FEATURE_ID.test(head[0]) &&
    typeof node[1] === 'string'
  ) {
    return node;
  }
  for (const child of node) {
    const found = placeRecord(child, depth + 1);
    if (found) return found;
  }
  return null;
}

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

const isPoint = (value: unknown): value is [number, number] =>
  Array.isArray(value) &&
  typeof value[0] === 'number' &&
  typeof value[1] === 'number' &&
  Math.abs(value[0]) <= 90 &&
  Math.abs(value[1]) <= 180;

/** 0xAARRGGBB → #rrggbb */
const colour = (argb: unknown): string | null =>
  typeof argb === 'number' && Number.isFinite(argb)
    ? `#${(argb & 0xffffff).toString(16).padStart(6, '0')}`
    : null;

/** A day of the week: [name, n, [y, m, d], [[ "11:00–15:30", … ], …], …]. */
const isDay = (value: unknown): value is unknown[] =>
  Array.isArray(value) &&
  typeof value[0] === 'string' &&
  typeof value[1] === 'number' &&
  Array.isArray(value[2]);

function hoursOf(day: unknown[]): string[] | null {
  if (!Array.isArray(day[3])) return null;
  const ranges = day[3]
    .map((range) => (Array.isArray(range) ? str(range[0]) : null))
    .filter((r): r is string => Boolean(r));
  return ranges.length ? ranges : null;
}

function statusOf(value: unknown): PlaceInfoStatus | null {
  if (!Array.isArray(value)) return null;
  const text = str(value[0]);
  if (!text) return null;
  const spans: PlaceInfoStatus['spans'] = [];
  for (const span of Array.isArray(value[1]) ? value[1] : []) {
    if (!Array.isArray(span) || typeof span[0] !== 'number' || typeof span[1] !== 'number')
      continue;
    const colours = Array.isArray(span[2]) && Array.isArray(span[2][1]) ? span[2][1] : [];
    const light = colour(colours[0]);
    const dark = colour(colours[1]) ?? light;
    if (!light || !dark || span[0] < 0 || span[1] > text.length || span[0] >= span[1]) continue;
    spans.push({ start: span[0], end: span[1], light, dark });
  }
  return { text, spans };
}

const sameDate = (a: unknown, b: unknown) =>
  Array.isArray(a) && Array.isArray(b) && a.length === 3 && a.every((v, i) => v === b[i]);

/** The opening hours: the week's days, then today's with its status. */
function openingOf(record: unknown[]): Pick<PlaceInfo, 'status' | 'today' | 'week'> {
  for (const child of record) {
    if (!Array.isArray(child) || !Array.isArray(child[0]) || !child[0].every(isDay)) continue;
    const now = Array.isArray(child[1]) ? child[1] : null;
    if (!now || !isDay(now[0])) continue;
    const week = (child[0] as unknown[][]).map((day) => ({
      day: day[0] as string,
      hours: hoursOf(day) ?? [],
      today: sameDate(day[2], now[0][2]),
    }));
    return {
      status: statusOf(now[4]),
      today: hoursOf(now[0]),
      week: week.length && week.every((d) => d.hours.length) ? week : null,
    };
  }
  return { status: null, today: null, week: null };
}

function websiteOf(record: unknown[]): PlaceInfo['website'] {
  for (const child of record) {
    if (!Array.isArray(child)) continue;
    const url = str(child[0]);
    const label = str(child[1]);
    if (!url || !label || !/^https?:\/\//i.test(url) || /\s|\//.test(label)) continue;
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    if (/(^|\.)google\.[a-z.]+$/i.test(host)) continue;
    return { url, label };
  }
  return null;
}

/** What the embed shows of its place, or null when it shows none (or several). */
export function parseEmbedPlace(html: string): PlaceInfo | null {
  return embedPlace(html)?.info ?? null;
}

/** The embed's place, with its id in Google Maps (`0x…:0x…`). */
function embedPlace(html: string): { info: PlaceInfo; id: string } | null {
  const record = placeRecord(embedData(html));
  if (!record) return null;
  const name = str(record[1]);
  if (!name) return null;
  const head = record[0] as unknown[];
  const point = isPoint(head[2]) ? ([head[2][0], head[2][1]] as [number, number]) : null;
  const lines = Array.isArray(record[2]) ? record[2].map(str).filter(Boolean) : [];
  const address = str(record[13]) ?? lines.join(' ');
  const rating =
    typeof record[3] === 'number' && record[3] > 0 && record[3] <= 5
      ? Math.round(record[3] * 10) / 10
      : null;
  const reviewsText = str(record[4]);
  const reviewsDigits = reviewsText?.match(/^[\d,，.\s]+/)?.[0].replace(/[^\d]/g, '');
  const reviews = reviewsDigits ? Number(reviewsDigits) : null;
  const reviewsUrl = str(record[5]);
  const phone = str(record[7]);
  const category = str(record[12]);
  const placeId = record.find(
    (value): value is string => typeof value === 'string' && /^ChIJ[\w-]{10,}$/.test(value),
  );
  const { status, today, week } = openingOf(record);
  const query = address && !address.includes(name) ? `${name} ${address}` : address || name;
  const info: PlaceInfo = {
    name,
    address,
    point,
    rating,
    reviews: reviews != null && Number.isFinite(reviews) ? reviews : null,
    reviewsUrl:
      reviewsUrl && /^https:\/\/[\w.-]*google\.[a-z.]+\//i.test(reviewsUrl) ? reviewsUrl : null,
    category,
    phone: phone && /^\+?[\d\s()-]{6,}$/.test(phone) ? phone : null,
    website: websiteOf(record),
    status,
    today,
    week,
    mapsUrl:
      `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}` +
      (placeId ? `&query_place_id=${encodeURIComponent(placeId)}` : ''),
    ...NO_MORE,
  };
  return { info, id: head[0] as string };
}

/** A photo's address without its size, or null when it is not one of Google's photos. */
function photoBase(value: unknown): string | null {
  const url = str(value);
  if (!url) return null;
  const at = url.lastIndexOf('=');
  if (at < 0) return null;
  const base = url.slice(0, at);
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'https:' || !/^lh\d+\.googleusercontent\.com$/.test(parsed.hostname))
      return null;
    if (parsed.search || parsed.hash || base.includes('=')) return null;
  } catch {
    return null;
  }
  return base;
}

/**
 * What Google Maps' place data says beyond the embed's card, or null when it
 * is not the data of place `id`. Photos are the kind Google marks 12 (not its
 * Street View panoramas, 11, or video stills, 10), the card's own first.
 */
export function parsePreviewPlace(text: string, id: string): PlaceMore | null {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\)\]\}'\s*/, ''));
  } catch {
    return null;
  }
  const place = Array.isArray(data) ? data[6] : null;
  if (!Array.isArray(place) || place[10] !== id) return null;
  const list = (value: unknown): unknown[] =>
    Array.isArray(value) && Array.isArray(value[0]) ? value[0] : [];

  const photos = new Set<string>();
  for (const photo of [...list(place[72]), ...list(place[51]), ...list(place[37])]) {
    if (photos.size >= MAX_PHOTOS) break;
    if (!Array.isArray(photo) || photo[2] !== 12 || !Array.isArray(photo[6])) continue;
    const base = photoBase(photo[6][0]);
    if (base) photos.add(base);
  }

  const reviews = Array.isArray(place[31]) && Array.isArray(place[31][1]) ? place[31][1] : [];
  const quotes = reviews
    .map((review) => (Array.isArray(review) ? str(review[1]) : null))
    .map((quote) => quote?.replace(/^["“「]+|["”」]+$/g, '').trim())
    .filter((quote): quote is string => Boolean(quote))
    .slice(0, MAX_QUOTES);

  const mentions = list(place[153])
    .map((topic) => {
      if (!Array.isArray(topic)) return null;
      const text = str(topic[1]);
      const count = Array.isArray(topic[3]) ? topic[3][4] : null;
      return text
        ? { text, count: typeof count === 'number' && count > 0 ? Math.round(count) : null }
        : null;
    })
    .filter((m): m is PlaceMore['mentions'][number] => Boolean(m))
    .slice(0, MAX_MENTIONS);

  const said = Array.isArray(place[32]) ? place[32] : [];
  const line = (n: number) => (Array.isArray(said[n]) ? str(said[n][1]) : null);
  const summary = line(0);
  const about = line(1);
  return {
    summary,
    about: about && about !== summary ? about : null,
    photos: [...photos],
    quotes,
    mentions,
  };
}

/** A card says something only with a rating, a kind, hours or a phone: a street has none. */
const saysSomething = (info: PlaceInfo) =>
  Boolean(info.rating ?? info.category ?? info.status ?? info.phone);

function km([lat1, lon1]: [number, number], [lat2, lon2]: [number, number]): number {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

export interface PlaceInfoQuery {
  name: string;
  address: string;
  /** Where the map pinned it, [lat, lon]. */
  near: [number, number] | null;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Looks places up in Google's embed, keeping each answer a while; several
 * asking for the same place share one request, and at most a few go out at once.
 */
export function createPlaceInfoLookup(fetchImpl: Fetch = fetch, now: () => number = Date.now) {
  const kept = new Map<string, { at: number; info: PlaceInfo | null }>();
  const asking = new Map<string, Promise<PlaceInfo | null>>();
  let running = 0;
  const waiting: Array<() => void> = [];

  async function slot<T>(run: () => Promise<T>): Promise<T> {
    if (running >= MAX_AT_ONCE) await new Promise<void>((go) => waiting.push(go));
    running++;
    try {
      return await run();
    } finally {
      running--;
      waiting.shift()?.();
    }
  }

  const ask = (url: string) =>
    slot(() =>
      fetchImpl(url, {
        headers: { 'user-agent': USER_AGENT, 'accept-language': 'zh-TW,zh;q=0.9' },
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }),
    );

  async function embed(query: string) {
    const response = await ask(`${EMBED_URL}?q=${encodeURIComponent(query)}&output=embed&hl=zh-TW`);
    if (!response.ok) throw new Error(`Google Maps embed answered ${response.status}`);
    return embedPlace(await response.text());
  }

  /** The rest of what Google Maps knows of place `id`; nothing more when it does not answer. */
  async function more(id: string): Promise<PlaceMore> {
    try {
      const pb = PREVIEW_PB.replace('{id}', id);
      const response = await ask(
        `${PREVIEW_URL}?authuser=0&hl=zh-TW&gl=tw&pb=${encodeURIComponent(pb)}`,
      );
      if (!response.ok) return NO_MORE;
      return parsePreviewPlace(await response.text(), id) ?? NO_MORE;
    } catch {
      return NO_MORE;
    }
  }

  /** `name address` first; the name alone only if what it finds is where the map put the pin. */
  async function find({ name, address, near }: PlaceInfoQuery): Promise<PlaceInfo | null> {
    const first = [name, address].filter(Boolean).join(' ');
    let found = first ? await embed(first) : null;
    if (!found || !saysSomething(found.info)) {
      if (!name || !address || !near) return null;
      found = await embed(name);
      const point = found?.info.point;
      if (!found || !point || !saysSomething(found.info) || km(point, near) > NAME_ONLY_KM)
        return null;
    }
    return { ...found.info, ...(await more(found.id)) };
  }

  return async function placeInfo(query: PlaceInfoQuery): Promise<PlaceInfo | null> {
    const key = JSON.stringify([query.name, query.address, query.near?.map((v) => v.toFixed(3))]);
    const hit = kept.get(key);
    if (hit && now() - hit.at < (hit.info ? KEEP_MS : KEEP_MISS_MS)) return hit.info;
    const pending = asking.get(key);
    if (pending) return pending;
    const ask = find(query)
      .then((info) => {
        kept.delete(key);
        kept.set(key, { at: now(), info });
        while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
        return info;
      })
      .finally(() => asking.delete(key));
    asking.set(key, ask);
    return ask;
  };
}

/** The query in `/api/place-info?name=…&address=…&near=lat,lon`, or null when it names nothing. */
export function placeInfoQuery(params: URLSearchParams): PlaceInfoQuery | null {
  const name = (params.get('name') ?? '').trim().slice(0, 200);
  const address = (params.get('address') ?? '').trim().slice(0, 200);
  if (!name && !address) return null;
  const near = (params.get('near') ?? '').split(',').map(Number);
  return { name, address, near: near.length === 2 && isPoint(near) ? [near[0], near[1]] : null };
}
