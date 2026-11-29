/**
 * What Google Maps says of a place: its rating, kind, opening hours, phone and
 * website, for the info card over its pin on the full-screen map
 * (「可以做成把一部分的Google map 資訊卡貼在這裡嗎」, 2026-11-29, the space above a
 * selected pin circled).
 *
 * Read from Google's keyless map embed (the page "Share → Embed a map" gives),
 * which carries the card it shows as data: ~4 KB, no API key. The browser
 * cannot read it (no CORS), so the web tier asks for it. Its layout is
 * Google's and undocumented: every field is checked for its shape and one
 * that does not fit is left out, never guessed.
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
  /** The place itself in Google Maps. */
  mapsUrl: string;
}

const EMBED_URL = 'https://maps.google.com/maps';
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

/** The opening hours: the week's days, then today's with its status. */
function openingOf(record: unknown[]): { status: PlaceInfoStatus | null; today: string[] | null } {
  for (const child of record) {
    if (!Array.isArray(child) || !Array.isArray(child[0]) || !child[0].every(isDay)) continue;
    const now = Array.isArray(child[1]) ? child[1] : null;
    if (!now || !isDay(now[0])) continue;
    return { status: statusOf(now[4]), today: hoursOf(now[0]) };
  }
  return { status: null, today: null };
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
  const { status, today } = openingOf(record);
  const query = address && !address.includes(name) ? `${name} ${address}` : address || name;
  return {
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
    mapsUrl:
      `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}` +
      (placeId ? `&query_place_id=${encodeURIComponent(placeId)}` : ''),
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

  async function embed(query: string): Promise<PlaceInfo | null> {
    const url = `${EMBED_URL}?q=${encodeURIComponent(query)}&output=embed&hl=zh-TW`;
    const response = await slot(() =>
      fetchImpl(url, {
        headers: { 'user-agent': USER_AGENT, 'accept-language': 'zh-TW,zh;q=0.9' },
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }),
    );
    if (!response.ok) throw new Error(`Google Maps embed answered ${response.status}`);
    return parseEmbedPlace(await response.text());
  }

  /** `name address` first; the name alone only if what it finds is where the map put the pin. */
  async function find({ name, address, near }: PlaceInfoQuery): Promise<PlaceInfo | null> {
    const first = [name, address].filter(Boolean).join(' ');
    const found = first ? await embed(first) : null;
    if (found && saysSomething(found)) return found;
    if (!name || !address || !near) return null;
    const byName = await embed(name);
    if (!byName?.point || !saysSomething(byName)) return null;
    return km(byName.point, near) <= NAME_ONLY_KM ? byName : null;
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
