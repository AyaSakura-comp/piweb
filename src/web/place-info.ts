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
  /** What Tabelog says of it: a place to eat in Japan that Tabelog lists, else null. */
  tabelog: TabelogInfo | null;
}

/**
 * A restaurant's page on Tabelog in Traditional Chinese (tabelog.com/tw/), as
 * far as the card shows it. Budgets are Tabelog's ranges in yen.
 */
export interface TabelogInfo {
  url: string;
  /** Tabelog's Chinese name, and its own Japanese one: 「(新宿焼肉 牛たんの檸檬 大阪本店)」. */
  name: string;
  alias: string | null;
  /** 3.60: Tabelog's score, out of 5 (few places pass 4). */
  score: number | null;
  reviews: number | null;
  /** 「居酒屋 (酒館)，壽司，爐端燒」 */
  genre: string | null;
  /** 「¥4,000–4,999」, 「¥999 以下」 */
  dinner: string | null;
  lunch: string | null;
  /** The nearest station and how far: 「近鐵日本橋車站 94m」. */
  station: string | null;
  /** 公休日: 「星期日」 */
  holiday: string | null;
  /** Its awards, the latest of each: 'Tabelog 拉麵 TOKYO "百名店" 2026入選店'. */
  awards: string[];
  /** How to get there, a line each. */
  access: string[];
  /** 「可以預訂」 */
  reservation: string | null;
  /** 「可信用卡付款（VISA，Master，JCB）」, 「不接受電子貨幣」, … */
  payment: string[];
  /** 「30席」 */
  seats: string | null;
  /** 「禁止吸煙」 */
  smoking: string | null;
  /** The titles of reviews on its page; no names. */
  titles: string[];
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
/**
 * Several places for a name and its address, at most this many, are one
 * place's branches (伊豆榮 本店, 梅川亭, 不忍亭): Google's likeliest is taken.
 * More is a kind of place (コンビニ, twenty of them), not one.
 */
const MAX_BRANCHES = 5;
/** A place found by its name alone counts only this near the map's pin. */
const NAME_ONLY_KM = 5;
/** What Tabelog says changes slowly: kept a day, and so is a place it does not have. */
const TABELOG_KEEP_MS = 24 * 60 * 60 * 1000;
/** Tabelog refused this many requests in a row (403, 429): not asked again for this long. */
const TABELOG_REFUSALS = 3;
const TABELOG_REST_MS = 5 * 60 * 1000;
/** A request Tabelog refused is asked once more after this. */
const TABELOG_RETRY_MS = 800;
const TABELOG_AT_ONCE = 2;
/** How long a card waits for Tabelog once Google has answered; it comes without it after that. */
const TABELOG_WAIT_MS = 2500;
/** A card that came before Tabelog's part did is kept only this long, so the next ask has it. */
const KEEP_PARTIAL_MS = 30 * 1000;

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

/** One of several places an embed found: its `cid` (which opens its own embed), where it is, its kind. */
export interface EmbedResult {
  cid: string;
  point: [number, number] | null;
  kind: string | null;
}

/** `[[id, cid], "/g/…", null, [lat×1e7, lon×1e7], …, "gcid:kind"]` */
const isResult = (value: unknown): value is unknown[] =>
  Array.isArray(value) &&
  Array.isArray(value[0]) &&
  typeof value[0][1] === 'string' &&
  /^\d{1,20}$/.test(value[0][1]) &&
  Array.isArray(value[3]);

/**
 * The places an embed found when it found several, Google's likeliest first;
 * none when it shows one place, or nothing. Life, 2026-12-02 (eel restaurants
 * in Tokyo, 「自己顯示不出來」): 「伊豆榮 | 東京都台東区上野」 is three
 * restaurants to Google (本店, 梅川亭, 不忍亭), so the card had nothing to show.
 */
export function parseEmbedResults(html: string): EmbedResult[] {
  const find = (node: unknown, depth: number): unknown[] | null => {
    if (!Array.isArray(node) || depth > 12) return null;
    if (node.length && node.every(isResult)) return node;
    for (const child of node) {
      const found = find(child, depth + 1);
      if (found) return found;
    }
    return null;
  };
  const list = find(embedData(html), 0) ?? [];
  return list.map((result) => {
    const [cid] = (result as [[string, string]])[0].slice(1);
    const at = (result as unknown[])[3] as unknown[];
    const point = [Number(at[0]) / 1e7, Number(at[1]) / 1e7];
    const kind = (result as unknown[]).find((v): v is string => typeof v === 'string' && v.startsWith('gcid:'));
    return {
      cid,
      point: isPoint(point) && point.every(Number.isFinite) ? (point as [number, number]) : null,
      kind: kind ? kind.slice(5) : null,
    };
  });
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
    tabelog: null,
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

// ── Tabelog ──────────────────────────────────────────────────────────────
//
// 「如果是日本餐廳的話，可以多一些tabelog 的情報在資訊卡」 (2026-12-02): for a place
// in Japan, what Tabelog says of it beside Google's card. Read from Tabelog's
// Traditional Chinese pages (tabelog.com/tw/; robots.txt lets anyone read them):
// its Japanese pages answer a script with Cloudflare's challenge. A search by
// the place's name, in its prefecture, gives restaurants; a restaurant's own
// page gives its score, budgets, station, payment and seats, and the point and
// phone number that tell whether it is the place on the map. Like Google's
// pages, these are Tabelog's and undocumented: a field that does not fit is
// left out, never guessed.

const TABELOG_URL = 'https://tabelog.com/tw/';
const TABELOG_PAGE = /^https:\/\/tabelog\.com\/tw\/[a-z]+\/A\d+\/A\d+\/\d+\/$/;
/** Restaurants of a search whose pages are read, the likeliest by name first. */
const TABELOG_PAGES = 2;
const MAX_TITLES = 3;
const MAX_AWARDS = 2;

/** Tabelog's prefectures: their names (Japanese, Chinese, English) and the path Tabelog gives each. */
const PREFECTURES: Array<[string, string[]]> = [
  ['hokkaido', ['北海道']],
  ['aomori', ['青森']],
  ['iwate', ['岩手']],
  ['miyagi', ['宮城']],
  ['akita', ['秋田']],
  ['yamagata', ['山形']],
  ['fukushima', ['福島']],
  ['ibaraki', ['茨城']],
  ['tochigi', ['栃木', '櫪木']],
  ['gunma', ['群馬']],
  ['saitama', ['埼玉']],
  ['chiba', ['千葉']],
  ['tokyo', ['東京']],
  ['kanagawa', ['神奈川']],
  ['niigata', ['新潟']],
  ['toyama', ['富山']],
  ['ishikawa', ['石川']],
  ['fukui', ['福井']],
  ['yamanashi', ['山梨']],
  ['nagano', ['長野']],
  ['gifu', ['岐阜']],
  ['shizuoka', ['静岡', '靜岡']],
  ['aichi', ['愛知']],
  ['mie', ['三重']],
  ['shiga', ['滋賀']],
  ['kyoto', ['京都']],
  ['osaka', ['大阪']],
  ['hyogo', ['兵庫']],
  ['nara', ['奈良']],
  ['wakayama', ['和歌山']],
  ['tottori', ['鳥取']],
  ['shimane', ['島根']],
  ['okayama', ['岡山']],
  ['hiroshima', ['広島', '廣島']],
  ['yamaguchi', ['山口']],
  ['tokushima', ['徳島', '德島']],
  ['kagawa', ['香川']],
  ['ehime', ['愛媛']],
  ['kochi', ['高知']],
  ['fukuoka', ['福岡']],
  ['saga', ['佐賀']],
  ['nagasaki', ['長崎']],
  ['kumamoto', ['熊本']],
  ['oita', ['大分']],
  ['miyazaki', ['宮崎']],
  ['kagoshima', ['鹿児島', '鹿兒島']],
  ['okinawa', ['沖縄', '沖繩']],
];

/**
 * The prefecture an address names, as Tabelog's path (`osaka`): 「大阪府大阪市…」,
 * Google's 「日本〒542-0074 Osaka, Chuo Ward, …」; null when it names none.
 */
export function prefectureOf(address: string): string | null {
  let best: { at: number; slug: string } | null = null;
  for (const [slug, names] of PREFECTURES) {
    for (const name of names) {
      // 大阪府 or 大阪市 (an address may start at its city); 東京都; 北海道 alone.
      const suffix = name === '北海道' ? '' : slug === 'tokyo' ? '都' : '[都府県縣市]';
      const at = address.search(new RegExp(`${name}${suffix}`));
      if (at >= 0 && (!best || at < best.at)) best = { at, slug };
    }
    const english = address.search(new RegExp(`\\b${slug}\\b`, 'i'));
    if (english >= 0 && (!best || english < best.at)) best = { at: english, slug };
  }
  return best?.slug ?? null;
}

/** A place Google puts in Japan: its address says so, or its phone is Japanese. */
const inJapan = (info: PlaceInfo) =>
  /日本|Japan/.test(info.address) || /^\+81[\s-]/.test(info.phone ?? '');

/** Google's kinds of place Tabelog does not list: no need to ask it. */
const NOT_EATERY =
  /寺|神社|神宮|廟|教會|教堂|車站|機場|公園|博物館|美術館|飯店|旅館|酒店|民宿|住宿|城堡|百貨|購物中心|商場|超市|便利商店|藥|醫院|診所|學校|大學|銀行|郵局|動物園|水族館|遊樂園|劇場|劇院|體育|停車場|觀景|景點|地標/;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** An HTML fragment's text, a line per line it shows, spaces collapsed. */
function textLines(fragment: string): string[] {
  return fragment
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|li|div|dd|dt|h\d)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? whole;
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    })
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const textOf = (fragment: string | undefined) =>
  fragment == null ? null : textLines(fragment).join(' ') || null;

/** 「JPY 4,000 - JPY 4,999」 → 「¥4,000–4,999」; 「～JPY 999」 → 「¥999 以下」; 「-」 → null. */
export function yenRange(text: string): string | null {
  const match = text
    .replace(/\s+/g, ' ')
    .trim()
    .match(/^(?:JPY ?([\d,]+))? ?[-～~] ?(?:JPY ?([\d,]+))?$/);
  if (!match || (!match[1] && !match[2])) return null;
  if (match[1] && match[2]) return `¥${match[1]}–${match[2]}`;
  return match[1] ? `¥${match[1]} 以上` : `¥${match[2]} 以下`;
}

/** A phone number as digits, Japan's +81 written as its leading 0. */
function phoneDigits(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  const local = /^\s*\+81/.test(phone) ? `0${digits.slice(2)}` : digits;
  return local.length >= 9 ? local : null;
}

export interface TabelogCandidate {
  url: string;
  name: string;
}

/** The restaurants a Tabelog search found, in its order. */
export function parseTabelogSearch(html: string): TabelogCandidate[] {
  const found: TabelogCandidate[] = [];
  const parts = html.split('data-detail-url="').slice(1);
  for (const part of parts) {
    const url = part.slice(0, part.indexOf('"'));
    const name = textOf(part.match(/class="list-rst__rst-name-target[^"]*"[^>]*>([\s\S]*?)<\/a>/)?.[1]);
    if (!TABELOG_PAGE.test(url) || !name || found.some((c) => c.url === url)) continue;
    found.push({ url, name });
  }
  return found;
}

/** The page's schema.org restaurant: its name, point, phone, rating. */
function restaurantData(html: string): Record<string, unknown> | null {
  for (const match of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    try {
      const data = JSON.parse(match[1]);
      if (data && typeof data === 'object' && data['@type'] === 'Restaurant') return data;
    } catch {
      // another block, or not JSON
    }
  }
  return null;
}

/** The rows of the page's 餐廳資訊 table: label → its lines. */
function infoTable(html: string): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const match of html.matchAll(/<tr[^>]*>\s*<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/g)) {
    const label = textOf(match[1]);
    if (label && !rows.has(label)) rows.set(label, textLines(match[2]));
  }
  return rows;
}

/** Each kind of award once, its latest year, latest first. */
function awardsOf(html: string): string[] {
  const latest = new Map<string, { text: string; year: number }>();
  for (const match of html.matchAll(/class="c-badge-(?:hyakumeiten|award)\b[^"]*"[^>]*>\s*<i>([\s\S]*?)<\/i>/g)) {
    const text = textOf(match[1]);
    // Tabelog's own words for them in Chinese; the Japanese labels beside them say the same.
    if (!text || !/^(The )?Tabelog\b/.test(text)) continue;
    const year = Number(text.match(/\b(20\d\d)\b/)?.[1] ?? 0);
    const kind = text.replace(/\b20\d\d\b/, '');
    const kept = latest.get(kind);
    if (!kept || year > kept.year) latest.set(kind, { text, year });
  }
  return [...latest.values()]
    .sort((a, b) => b.year - a.year)
    .slice(0, MAX_AWARDS)
    .map((award) => award.text);
}

export interface TabelogPage {
  info: TabelogInfo;
  point: [number, number] | null;
  phone: string | null;
}

/** A Tabelog restaurant page (tabelog.com/tw/…), or null when it is not one. */
export function parseTabelogPage(html: string): TabelogPage | null {
  const data = restaurantData(html);
  if (!data) return null;
  const url = str(data['@id']);
  const name = str(data.name);
  if (!url || !TABELOG_PAGE.test(url) || !name) return null;
  const geo = data.geo as Record<string, unknown> | undefined;
  const point = geo && isPoint([geo.latitude, geo.longitude]) ? ([geo.latitude, geo.longitude] as [number, number]) : null;
  const rating = data.aggregateRating as Record<string, unknown> | undefined;
  const score = Number(rating?.ratingValue);
  const reviews = Number(String(rating?.ratingCount ?? '').replace(/,/g, ''));
  const rows = infoTable(html);
  const row = (label: string) => rows.get(label) ?? [];

  const budget = (meal: 'Dinner' | 'Lunch') =>
    yenRange(
      textOf(
        html.match(
          new RegExp(`aria-label="${meal}"[^>]*></i>\\s*<span class="c-rating-v3__val">([\\s\\S]*?)</span>`),
        )?.[1],
      ) ?? '',
    );
  const stationName = textOf(
    html.match(
      /rdheader-subinfo__item--station[\s\S]*?class="linktree__parent-target-text">([\s\S]*?)<\/span>/,
    )?.[1],
  );
  // 交通方式's last line: 「距离近鐵日本橋 94 米」.
  const metres = row('交通方式')
    .map((line) => line.match(/^距[离離].*?([\d,]+)\s*米$/)?.[1])
    .find(Boolean);
  const holiday = textOf(html.match(/id="short-comment">([\s\S]*?)<\/dd>/)?.[1]);
  const titles = [...html.matchAll(/<h4 class="rstdtl-rvw__title">([\s\S]*?)<\/h4>/g)]
    .map((match) => textOf(match[1]))
    .filter((title): title is string => Boolean(title))
    .slice(0, MAX_TITLES);
  const first = (label: string) => row(label)[0] ?? null;
  const payment: string[] = [];
  for (const line of row('付款方式')) {
    // 「（VISA，Master，JCB）」 belongs to the line above it.
    if (/^（.*）$/.test(line) && payment.length) payment[payment.length - 1] += line;
    else payment.push(line);
  }

  return {
    info: {
      url,
      name,
      alias: textOf(html.match(/<span class="alias">([\s\S]*?)<\/span>/)?.[1])?.replace(/^\((.*)\)$/, '$1') ?? null,
      score: Number.isFinite(score) && score > 0 && score <= 5 ? score : null,
      reviews: Number.isInteger(reviews) && reviews >= 0 ? reviews : null,
      genre: (str(data.servesCuisine) ?? first('菜系'))?.replace(/\s*[,，]\s*/g, '、') ?? null,
      dinner: budget('Dinner'),
      lunch: budget('Lunch'),
      station: stationName ? (metres ? `${stationName} ${metres}m` : stationName) : null,
      holiday: holiday && holiday.length <= 40 ? holiday : null,
      awards: awardsOf(html),
      access: row('交通方式').filter((line) => !/^距[离離]/.test(line)),
      reservation: first('預訂可/不可'),
      payment,
      seats: first('座位數'),
      smoking: first('禁煙・吸煙'),
      titles,
    },
    point,
    phone: str(data.telephone),
  };
}

/**
 * Japanese shapes of characters Tabelog's Chinese names write the old way
 * (寿し → 壽司), so a name compares with its Chinese one.
 */
const VARIANTS = Object.fromEntries(
  ('寿壽炉爐焼燒鶏雞麺麵楽樂亀龜竜龍蔵藏国國広廣沢澤浜濱黒黑酔醉処處総總専專円圓売賣来來帰歸鉄鐵' +
    '辺邊栄榮桜櫻区區県縣恵惠斎齋気氣歩步宝寶豊豐万萬満滿薬藥様樣両兩緑綠礼禮霊靈恋戀楼樓湾灣' +
    '戸戶渋澀駅驛剣劍将將弐貳壱壹参參舗鋪庁廳灯燈横橫縄繩継繼続續読讀学學声聲図圖団團応應芸藝' +
    '険險権權歓歡観觀関關闘鬪滝瀧徳德隠隱亜亞仏佛伝傳価價倹儉児兒剤劑労勞単單厳嚴')
    .match(/../gu)!
    .map((pair) => [...pair] as [string, string]),
);

/** A name's characters to compare by: its branch (「大阪本店」) left off, old shapes, no spaces or marks. */
function nameChars(name: string): Set<string> {
  const words = name.normalize('NFKC').toLowerCase().trim().split(/\s+/);
  if (words.length > 1 && /店$/.test(words[words.length - 1])) words.pop();
  const chars = [...words.join('')]
    .filter((c) => /[\p{L}\p{N}]/u.test(c))
    .map((c) => VARIANTS[c] ?? c);
  return new Set(chars);
}

/** How alike two names are, 0–1: the characters they share, of the longer one's. */
export function nameLikeness(a: string, b: string): number {
  const x = nameChars(a);
  const y = nameChars(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const c of x) if (y.has(c)) shared++;
  return shared / Math.max(x.size, y.size);
}

const bestLikeness = (ours: string[], theirs: Array<string | null>) =>
  Math.max(0, ...ours.flatMap((a) => theirs.map((b) => (a && b ? nameLikeness(a, b) : 0))));

/**
 * Whether Tabelog's restaurant is the place on the map: the same phone number
 * (within a kilometre, as a chain may share one), or nearly the same name
 * within 200 m (Tabelog's point is its own), or the same name within a kilometre.
 */
export function sameRestaurant(
  page: TabelogPage,
  place: { names: string[]; phone: string | null; point: [number, number] | null },
): boolean {
  const away = place.point && page.point ? km(place.point, page.point) : null;
  const phone = phoneDigits(place.phone);
  if (phone && phone === phoneDigits(page.phone)) return away == null || away <= 1;
  if (away == null) return false;
  const likeness = bestLikeness(place.names, [page.info.alias, page.info.name]);
  return (away <= 0.2 && likeness >= 0.7) || (away <= 1 && likeness >= 0.95);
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

/** An embed page read: the one place it shows, else the several it found. */
interface EmbedPage {
  place: { info: PlaceInfo; id: string } | null;
  results: EmbedResult[];
}

/** Runs at most `most` of what it is given at once, the rest in turn. */
function limiter(most: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async function slot<T>(run: () => Promise<T>): Promise<T> {
    if (running >= most) await new Promise<void>((go) => waiting.push(go));
    running++;
    try {
      return await run();
    } finally {
      running--;
      waiting.shift()?.();
    }
  };
}

/** What `promise` gives within `ms`, else undefined (and undefined when it fails). */
function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((done) => {
    const timer = setTimeout(() => done(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        done(value);
      },
      () => {
        clearTimeout(timer);
        done(undefined);
      },
    );
  });
}

const unique = (values: string[]) => [...new Set(values.map((v) => v.trim()).filter(Boolean))];

/**
 * Looks places up in Google's embed, keeping each answer a while; several
 * asking for the same place share one request, and at most a few go out at
 * once. A place in Japan is also looked up on Tabelog, which has its own queue.
 */
export function createPlaceInfoLookup(
  fetchImpl: Fetch = fetch,
  now: () => number = Date.now,
  {
    tabelogWaitMs = TABELOG_WAIT_MS,
    tabelogRetryMs = TABELOG_RETRY_MS,
  }: { tabelogWaitMs?: number; tabelogRetryMs?: number } = {},
) {
  const kept = new Map<string, { at: number; info: PlaceInfo | null; partial: boolean }>();
  const asking = new Map<string, Promise<PlaceInfo | null>>();
  const slot = limiter(MAX_AT_ONCE);
  const tabelogSlot = limiter(TABELOG_AT_ONCE);
  /** Tabelog's part by Google's id for the place: its restaurant, or null for none. */
  const tabelogKept = new Map<string, { at: number; info: TabelogInfo | null }>();
  const tabelogAsking = new Map<string, Promise<TabelogInfo | null | undefined>>();
  const searchKept = new Map<string, { at: number; found: TabelogCandidate[] }>();
  let tabelogRestsUntil = 0;
  let tabelogRefusals = 0;

  const headers = { 'user-agent': USER_AGENT, 'accept-language': 'zh-TW,zh;q=0.9' };
  const ask = (url: string) =>
    slot(() =>
      fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
    );

  /** A Tabelog page's text; undefined when it does not answer, or refuses (then it rests a while). */
  async function tabelogAsk(url: string, again = true): Promise<string | undefined> {
    if (now() < tabelogRestsUntil) return undefined;
    try {
      const response = await tabelogSlot(() =>
        fetchImpl(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }),
      );
      if (response.status === 403 || response.status === 429) {
        // Tabelog refuses a request now and then (a 429 the same URL is
        // answered a moment later): asked once more; left alone after a few in a row.
        if (++tabelogRefusals >= TABELOG_REFUSALS) {
          tabelogRefusals = 0;
          tabelogRestsUntil = now() + TABELOG_REST_MS;
          return undefined;
        }
        if (!again) return undefined;
        await new Promise((go) => setTimeout(go, tabelogRetryMs));
        return tabelogAsk(url, false);
      }
      tabelogRefusals = 0;
      return response.ok ? await response.text() : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The restaurants Tabelog finds by `name`, in the prefecture when known.
   * URLSearchParams writes a space as `+`: with `%20` Tabelog answered some names 429.
   */
  async function tabelogSearch(name: string, prefecture: string | null) {
    const url = `${TABELOG_URL}${prefecture ? `${prefecture}/` : ''}rstLst/?${new URLSearchParams({ sw: name })}`;
    // Kept a day like the rest: the search starts before Google says which place it is.
    const hit = searchKept.get(url);
    if (hit && now() - hit.at < TABELOG_KEEP_MS) return hit.found;
    const html = await tabelogAsk(url);
    if (html === undefined) return undefined;
    const found = parseTabelogSearch(html);
    searchKept.delete(url);
    searchKept.set(url, { at: now(), found });
    while (searchKept.size > MAX_KEPT) searchKept.delete(searchKept.keys().next().value!);
    return found;
  }

  /**
   * Tabelog's restaurant for a place Google puts in Japan: a search by the
   * map's name, then Google's, and the likeliest restaurants' pages read until
   * one is the place. Undefined when Tabelog did not answer (asked again later).
   */
  async function lookTabelog(
    query: PlaceInfoQuery,
    info: PlaceInfo,
    early: Promise<TabelogCandidate[] | undefined> | null,
  ): Promise<TabelogInfo | null | undefined> {
    const names = unique([query.name, info.name]);
    const prefecture = prefectureOf(query.address) ?? prefectureOf(info.address);
    const place = { names, phone: info.phone, point: info.point ?? query.near };
    const read = new Set<string>();
    let unanswered = false;
    // The map's name, then Google's: 「伊豆榮」 finds five branches, none of the
    // two read 上野's 本店; Google's 「伊豆榮 本店」 finds it alone (2026-12-02).
    for (const [i, name] of names.entries()) {
      const candidates = i === 0 && early ? await early : await tabelogSearch(name, prefecture);
      // Not answered: the next name may be (Tabelog refused some searches by the URL).
      if (candidates === undefined) {
        unanswered = true;
        continue;
      }
      // Tabelog's first and the likeliest by name (its Chinese name may be romanized: 燒肉Ushigoro).
      const byName = [...candidates].sort(
        (a, b) => bestLikeness(names, [b.name]) - bestLikeness(names, [a.name]),
      );
      const urls = unique([byName[0]?.url ?? '', candidates[0]?.url ?? ''])
        .filter((url) => !read.has(url))
        .slice(0, TABELOG_PAGES);
      for (const url of urls) {
        read.add(url);
        const html = await tabelogAsk(url);
        if (html === undefined) return undefined;
        const page = parseTabelogPage(html);
        if (page && sameRestaurant(page, place)) return page.info;
      }
    }
    return unanswered ? undefined : null;
  }

  function tabelogFor(
    query: PlaceInfoQuery,
    found: { info: PlaceInfo; id: string },
    early: Promise<TabelogCandidate[] | undefined> | null,
  ): Promise<TabelogInfo | null | undefined> {
    const { info, id } = found;
    if (!inJapan(info) || NOT_EATERY.test(info.category ?? '')) return Promise.resolve(null);
    const hit = tabelogKept.get(id);
    if (hit && now() - hit.at < TABELOG_KEEP_MS) return Promise.resolve(hit.info);
    const pending = tabelogAsking.get(id);
    if (pending) return pending;
    const look = lookTabelog(query, info, early)
      .catch(() => undefined)
      .then((tabelog) => {
        if (tabelog !== undefined) {
          tabelogKept.delete(id);
          tabelogKept.set(id, { at: now(), info: tabelog });
          while (tabelogKept.size > MAX_KEPT) tabelogKept.delete(tabelogKept.keys().next().value!);
        }
        return tabelog;
      })
      .finally(() => tabelogAsking.delete(id));
    tabelogAsking.set(id, look);
    return look;
  }

  /**
   * Google's embed for a search (`q=…`, or `cid=…` for one place), read: kept
   * like the cards, one request for all who ask meanwhile. The pin
   * (`locate`) and then the card ask for the same page.
   */
  const pages = new Map<string, { at: number; page: EmbedPage }>();
  const pagesAsking = new Map<string, Promise<EmbedPage>>();
  function embedPage(search: string): Promise<EmbedPage> {
    const hit = pages.get(search);
    if (hit && now() - hit.at < KEEP_MS) return Promise.resolve(hit.page);
    const pending = pagesAsking.get(search);
    if (pending) return pending;
    const asking = ask(`${EMBED_URL}?${search}&output=embed&hl=zh-TW`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`Google Maps embed answered ${response.status}`);
        const html = await response.text();
        const page = { place: embedPlace(html), results: parseEmbedResults(html) };
        pages.delete(search);
        pages.set(search, { at: now(), page });
        while (pages.size > MAX_KEPT) pages.delete(pages.keys().next().value!);
        return page;
      })
      .finally(() => pagesAsking.delete(search));
    pagesAsking.set(search, asking);
    return asking;
  }

  const branches = (page: EmbedPage) => page.results.length > 0 && page.results.length <= MAX_BRANCHES;

  /** The one place Google finds for `query`: the place it shows, or the likeliest of a few branches. */
  async function embed(query: string) {
    const page = await embedPage(`q=${encodeURIComponent(query)}`);
    if (page.place || !branches(page)) return page.place;
    return (await embedPage(`cid=${page.results[0].cid}`)).place;
  }

  /**
   * Where Google puts a place, for its pin on the map (「另外他載入地圖太久了」,
   * 2026-12-02: ten places in Tokyo took 11 s, Photon refusing most of the
   * thirty lookups sent at once and Nominatim answering one a second, and
   * pinned each on its district's middle). The place Google shows for the name
   * and address, or the likeliest of a few branches; null for a street, an
   * area or nothing, which the map looks up itself.
   */
  async function locate(query: { name: string; address: string }): Promise<[number, number] | null> {
    const search = [query.name, query.address].filter(Boolean).join(' ');
    if (!search) return null;
    const page = await embedPage(`q=${encodeURIComponent(search)}`);
    if (page.place) return saysSomething(page.place.info) ? page.place.info.point : null;
    return branches(page) ? page.results[0].point : null;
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

  /**
   * `name address` first; the name alone only if what it finds is where the map
   * put the pin. `partial`: Tabelog's part was still on its way.
   */
  async function find(query: PlaceInfoQuery): Promise<{ info: PlaceInfo | null; partial: boolean }> {
    const { name, address, near } = query;
    // An address in Japan: Tabelog is searched by the map's name while Google is asked.
    const prefecture = prefectureOf(address);
    const early = name.trim() && prefecture ? tabelogSearch(name.trim(), prefecture) : null;
    const first = [name, address].filter(Boolean).join(' ');
    let found = first ? await embed(first) : null;
    if (!found || !saysSomething(found.info)) {
      if (!name || !address || !near) return { info: null, partial: false };
      found = await embed(name);
      const point = found?.info.point;
      if (!found || !point || !saysSomething(found.info) || km(point, near) > NAME_ONLY_KM)
        return { info: null, partial: false };
    }
    const tabelog = tabelogFor(query, found, early);
    const extra = await more(found.id);
    const said = await within(tabelog, tabelogWaitMs);
    return {
      info: { ...found.info, ...extra, tabelog: said ?? null },
      partial: said === undefined,
    };
  }

  const placeInfo = async (query: PlaceInfoQuery): Promise<PlaceInfo | null> => {
    const key = JSON.stringify([query.name, query.address, query.near?.map((v) => v.toFixed(3))]);
    const hit = kept.get(key);
    const keep = (entry: { info: PlaceInfo | null; partial: boolean }) =>
      entry.partial ? KEEP_PARTIAL_MS : entry.info ? KEEP_MS : KEEP_MISS_MS;
    if (hit && now() - hit.at < keep(hit)) return hit.info;
    const pending = asking.get(key);
    if (pending) return pending;
    const ask = find(query)
      .then(({ info, partial }) => {
        kept.delete(key);
        kept.set(key, { at: now(), info, partial });
        while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
        return info;
      })
      .finally(() => asking.delete(key));
    asking.set(key, ask);
    return ask;
  };
  return Object.assign(placeInfo, { locate });
}

/** The query in `/api/place-info?name=…&address=…&near=lat,lon`, or null when it names nothing. */
export function placeInfoQuery(params: URLSearchParams): PlaceInfoQuery | null {
  const name = (params.get('name') ?? '').trim().slice(0, 200);
  const address = (params.get('address') ?? '').trim().slice(0, 200);
  if (!name && !address) return null;
  const near = (params.get('near') ?? '').split(',').map(Number);
  return { name, address, near: near.length === 2 && isPoint(near) ? [near[0], near[1]] : null };
}
