/**
 * A ```map block drawn as one map with every listed place pinned on it.
 *
 * The user, 2026-11-28: 「如果有偵測到地址，他就會 embedded google map pin 著，
 * 如果有多個地址就一起 pin in same map」, then 「你可以用 system prompt drive agent
 * 回覆的時候要滿足某種特別的格式，他就會把多個地址包起來」, then of Google's own
 * embed 「這個很醜，改好看一點」. piweb asks Pi (src/agent/reply-format.ts) to
 * end a reply that names physical places with
 *
 *     ```map
 *     中埔穀倉農創園區 | 嘉義縣中埔鄉頂山門36號
 *     府城市集 | 臺南市中西區民族路二段76號
 *     ```
 *
 * and this draws it: a still map in the app's own colours (OpenFreeMap's light
 * or dark map, OpenStreetMap data) with a numbered pin per place, and over its
 * foot a card per place (「重新設計這個東西」 of the list that used to hang under
 * the map): one in view, a swipe to the next, the pins following. A card opens
 * the place in Google Maps; its arrow, directions to it.
 *
 * Why not Google's embed: with no Maps API key, the only embed that pins
 * several places is a driving route (A → B → C), which covers the map with its
 * stops panel, a route line and a drive-time bubble, and its one-finger drags
 * fight the transcript's scrolling. So the places are found by this page's
 * server in Google's embed (googlePoint), else with OpenStreetMap's Photon and
 * Nominatim (one request a second, as its usage policy asks; every answer is
 * kept in this browser), and drawn here; Google Maps is one tap away.
 *
 * Model text only ever reaches the DOM as text nodes and URL query values.
 */

import {
  attachNearbyPois,
  ensurePoiHarvesterLayers,
  nearestAreaContext,
  pinProtectedBoxes,
  poiGlyphSvg,
  poiLookupQuery,
} from './place-map-pois.js';

/** More than this is a list, not a map. */
export const MAX_PLACES = 10;
/** The block must hold still this long on screen before its places are looked up. */
const SETTLE_MS = 500;
/** Nominatim's usage policy: at most one request a second. */
const GEOCODE_GAP_MS = 1100;
const GEOCODE_CACHE_KEY = 'piweb.geocode.v1';
/** A place Nominatim did not know is asked again after this long. */
const MISS_TTL_MS = 7 * 24 * 3600 * 1000;

const MAP_LINE_PREFIX = /^\s*(?:[-*+•·]|\d+[.)、])\s*/;
const SEPARATOR = /\s*[|｜]\s*/;

/**
 * The places in a ```map block: one per line, `名稱 | 地址` or just one of them,
 * list markers dropped, no repeats.
 */
export function parsePlaces(code) {
  const seen = new Set();
  const places = [];
  for (const raw of String(code ?? '').split('\n')) {
    const line = raw.replace(MAP_LINE_PREFIX, '').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const [first, ...rest] = line.split(SEPARATOR).filter(Boolean);
    if (!first) continue;
    const name = first;
    const address = rest.join(' ');
    const key = `${name}\n${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    places.push({ name, address });
    if (places.length === MAX_PLACES) break;
  }
  return places;
}

/**
 * What to look a place up by. Its names, best first: the name, the name
 * without its bracketed alias, the alias. Its address, best first: the street
 * (OpenStreetMap rarely has Taiwan's house numbers, villages or neighbourhoods
 * (鄰), and the street still puts the pin within a few hundred metres), the
 * street without its village, then the address as written; a line with two
 * addresses is looked up by the first (Life, 2026-11-28: 「金興玩具二廠 |
 * 嘉義縣民雄鄉興南村3鄰工業一路6之6號、工業五路3號」 found nothing, so its card
 * switched to no pin). An address that is only a city or county (「青花驕麻辣鍋 |
 * 台北市」) is not looked up as one: it would pin the place on the city's centre,
 * three such places stacked on Taipei's (「這個標錯了」, 2026-11-28); its name is.
 */
export function placeQueries({ name, address }) {
  const bracket = /[（(]([^）)]*)[）)]/;
  const bare = name.replace(new RegExp(bracket.source, 'g'), ' ').replace(/\s+/g, ' ').trim(); // KHTOY 金興玩具旗艦館
  const alias = bracket.exec(name)?.[1]?.trim(); // 金興玩具一廠
  const first = address.split(/[、，,；;／/]|及|或/)[0].trim();
  const street = first
    .replace(/\d+鄰/g, '')
    .replace(/(?:\d+巷)?(?:\d+弄)?\d+(?:-\d+)?(?:之\d+)?號.*$/, '')
    .trim();
  const noVillage = street.replace(/([縣市][^縣市]{1,4}?[鄉鎮市區])[^鄉鎮市區\d]{1,4}[村里](?=.)/, '$1');
  const unique = (list) => [...new Set(list.filter(Boolean))];
  const onlyArea = (query) => CJK_AREA.exec(query)?.[0].length === query.length;
  const japan = japaneseAddress(first);
  return {
    names: unique([name, bare, alias]),
    addresses: japan
      ? unique([japan.chome, japan.district]).filter((query) => query !== japan.prefecture && query !== japan.city)
      : unique([street, noVillage, first]).filter((query) => !onlyArea(query)),
    areas: areaQueries(address),
  };
}

/**
 * A Japanese address's parts, or null for any other. piscord, 2026-12-01
 * (「點開地點後沒有跑出詳細的資訊卡」, places in Namba):
 *   「新宿焼肉 牛たんの檸檬 大阪本店 | 大阪府大阪市中央区千日前2-5-2 日本一歯科センタービル 1F」
 * was pinned on the chain's Shinjuku shop: its name counted anywhere in 大阪府,
 * which Photon calls a state (600 km, Tokyo inside); and
 *   「寿し炉端 喜多郎寿し | 大阪府大阪市中央区難波千日前14-18」
 * got no pin: OpenStreetMap knows no block numbers, nor a street in that form.
 * So the name counts within the city (大阪市, 80 km); the address is looked up
 * by its 丁目 (2-5-2 is 2丁目 5番 2号: 千日前二丁目, ~100 m off) and then by its
 * district alone (難波千日前). `city` and `prefecture` are written in full
 * (大阪府大阪市) and never looked up as a place: the pin would be their centre.
 */
function japaneseAddress(address) {
  const head = JAPAN_PREFECTURE.exec(address);
  if (!head) return null;
  const prefecture = head[1];
  const rest = address
    .slice(head[0].length)
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/[−‐－ー―]/g, '-');
  const city = /^[^\s\d]{1,5}?[市区町村]/.exec(rest)?.[0] ?? '';
  // Up to the first number or space: 大阪市中央区難波千日前.
  const district = /^[^\s　\d]*/.exec(rest)[0];
  // 千日前2丁目 as written (二丁目, 南3条西4丁目 too), or 千日前2丁目 from 千日前2-5-2.
  const written = /^[^\s　]*?丁目/.exec(rest)?.[0];
  const blocks = /^[^\s　\d]+?(\d+)-\d/.exec(rest);
  const chome = written ?? (blocks ? `${district}${blocks[1]}丁目` : '');
  return {
    prefecture,
    city: prefecture + city,
    cityAlone: city,
    district: district && prefecture + district,
    chome: chome && prefecture + chome,
  };
}

// The prefecture a Japanese address begins with, after any postcode or 日本:
// one of the 47 (京都府 before 京都, which CJK_AREA would stop at).
const JAPAN_PREFECTURE = /^(?:〒?\s*[\d-]{3,8}\s*)?(?:日本(?:国)?\s*)?(北海道|東京都|京都府|大阪府|[^\s\d,，、]{2,3}県)/;

// The city or county an address begins with (台北市, 嘉義縣, 東京都, 大阪府), after
// any postcode or country; 道 only as 北海道, since 市民大道 is a street.
const CJK_AREA = /^(?:〒?\s*[\d-]{3,8}\s*)?(?:(?:中華民國|台灣|臺灣|日本|中國|中国)\s*)?(北海道|[^\s\d,，、]{1,4}?[縣县市都府県省])/;

/**
 * What to look an address's city or county up by: the CJK one it begins with
 * (and as 臺, OpenStreetMap's Taiwan spelling: it knows 台北市 but not 台中市), or
 * all but the first part of a comma-separated one (`1 Ferry Building, San
 * Francisco, CA` → `San Francisco, CA`). None when it names neither.
 */
function areaQueries(address) {
  // Japan: the city with its prefecture (Photon tells 府中市 東京都 from 府中市
  // 広島県 that way), the prefecture only when the city is unknown.
  const japan = japaneseAddress(address);
  if (japan) return japan.cityAlone ? [`${japan.cityAlone} ${japan.prefecture}`, japan.prefecture] : [japan.prefecture];
  const cjk = CJK_AREA.exec(address)?.[1];
  if (cjk) return [...new Set([cjk, cjk.replace(/台/g, '臺')])];
  const parts = address.split(',').map((part) => part.trim()).filter(Boolean);
  return parts.length >= 2 ? [parts.slice(1).join(', ')] : [];
}

/** The place in Google Maps (opens the app where there is one). */
export function placeSearchUrl({ name, address }) {
  const query = address ? `${name} ${address}` : name;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

// ── finding places ─────────────────────────────────────────────────────────

let cache = null;

function readCache() {
  if (cache) return cache;
  cache = {};
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(GEOCODE_CACHE_KEY) ?? '{}');
    if (saved && typeof saved === 'object') cache = saved;
  } catch {
    /* No storage (private mode): this page's answers only. */
  }
  return cache;
}

function remember(query, value) {
  readCache()[query] = value;
  try {
    globalThis.localStorage?.setItem(GEOCODE_CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* Full or blocked: kept for this page. */
  }
}

// Two lookups run side by side (「那個地圖要載入好久」, 2026-11-28: two factories
// took 8.8 s, 7.7 s of it Nominatim's one-request-a-second queue, eight
// requests deep). Photon (komoot, OpenStreetMap too, no per-second limit)
// knows venues by name but not Chinese street names; Nominatim knows the
// streets. Every name goes to Photon at once while Nominatim works through the
// streets, one a second; a place Photon has found leaves Nominatim's queue.

let queue = Promise.resolve();
let lastRequestAt = 0;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const LOOKUP_TIMEOUT_MS = 6000;

/** One lookup, kept in this browser under `key`: a point, a remembered miss, or null for "ask again". */
async function lookup(key, url, read) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { accept: 'application/json' }, signal: controller.signal });
    if (!response.ok) return null; // busy or refused: not remembered, asked again next time
    const point = read(await response.json());
    if (point && point.every(Number.isFinite)) {
      remember(key, point);
      return point;
    }
    remember(key, { miss: Date.now() });
    return null;
  } catch {
    return null; // offline or slow: asked again next time
  } finally {
    clearTimeout(timer);
  }
}

function cached(key) {
  const hit = readCache()[key];
  if (Array.isArray(hit)) return hit;
  if (hit && Date.now() - hit.miss < MISS_TTL_MS) return null;
  return undefined;
}

/** Nominatim's answer for `query`, kept under `key`; one request at a time, a second apart. */
function nominatim(key, query, read, skip = () => false) {
  const known = cached(key);
  if (known !== undefined) return Promise.resolve(known);
  const run = queue.then(async () => {
    const again = cached(key);
    if (again !== undefined) return again;
    if (skip()) return null; // found meanwhile by name: no request
    await wait(Math.max(0, lastRequestAt + GEOCODE_GAP_MS - Date.now()));
    if (skip()) return null;
    lastRequestAt = Date.now();
    const lang = globalThis.navigator?.language || 'zh-TW';
    return lookup(
      key,
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=${encodeURIComponent(lang)}&q=${encodeURIComponent(query)}`,
      ([first] = []) => (first ? read(first) : null),
    );
  });
  queue = run.catch(() => null);
  return run;
}

/** [lat, lon] for a query from Nominatim, or null; one request at a time, a second apart. */
export function geocode(query, skip = () => false) {
  return nominatim(query, query, (first) => [Number(first.lat), Number(first.lon)], skip);
}

/** [lat, lon] for a name from Photon, or null; asked at once, no queue. */
export function photon(query) {
  const key = `photon:${query}`;
  const known = cached(key);
  if (known !== undefined) return Promise.resolve(known);
  return lookup(key, `https://photon.komoot.io/api/?limit=1&q=${encodeURIComponent(query)}`, (body) => {
    const [lon, lat] = body?.features?.[0]?.geometry?.coordinates ?? [];
    return lat === undefined ? null : [Number(lat), Number(lon)];
  });
}

// ── where an address is ────────────────────────────────────────────────────
//
// A name lookup finds whatever in the world bears that name (Life, 2026-11-28,
// 「這個標錯了」: 「詹記麻辣鍋 | 台北市萬華區西門大世界美食街」 was pinned in San
// Francisco: Photon did not answer, Nominatim knew no such street, and
// Nominatim's name search found a memorial in San Francisco's Chinatown, so the
// map spread over the whole world). So a place found by its name counts only
// within its address's city or county; a place whose address names none, only
// near the other places.

/** How far from a city, a county, or a state or province a place may be. */
const CITY_KM = 80;
const COUNTY_KM = 150;
const STATE_KM = 600;
/** How far a place whose address names no city may be from the other places. */
const AROUND_KM = 800;
const AREA_LAYERS = ['city', 'county', 'state', 'district'].map((layer) => `&layer=${layer}`).join('');

function areaKm(...kinds) {
  const kind = kinds.join(' ');
  if (/state|province|region|country/.test(kind)) return STATE_KM;
  return /county/.test(kind) ? COUNTY_KM : CITY_KM;
}

/** [lat, lon, km] for a city, county or state from Photon, or null; asked at once. */
export function findArea(query) {
  const key = `area:${query}`;
  const known = cached(key);
  if (known !== undefined) return Promise.resolve(known);
  return lookup(key, `https://photon.komoot.io/api/?limit=1${AREA_LAYERS}&q=${encodeURIComponent(query)}`, (body) => {
    const feature = body?.features?.[0];
    const [lon, lat] = feature?.geometry?.coordinates ?? [];
    return lat === undefined ? null : [Number(lat), Number(lon), areaKm(feature.properties?.type, feature.properties?.osm_value)];
  });
}

/** The same from Nominatim, in its queue: for when Photon does not answer. */
function geocodeArea(query) {
  return nominatim(`nominatim-area:${query}`, query, (first) => [
    Number(first.lat),
    Number(first.lon),
    areaKm(first.addresstype, first.type),
  ]);
}

/** Great-circle kilometres between two [lat, lon]. */
function km([lat1, lon1], [lat2, lon2]) {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** The median [lat, lon] of some points: one far-off point does not move it. */
function middle(points) {
  const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  return [median(points.map(([lat]) => lat)), median(points.map(([, lon]) => lon))];
}

/**
 * Where Google puts a place, asked of this page's server (`/api/place-point`,
 * place-info.ts locate), all places at once: the place itself, not its
 * district's middle, in about a third of a second (「另外他載入地圖太久了」,
 * 2026-12-02: ten places in Tokyo took 11 s by Photon and Nominatim). A point,
 * null when Google shows no one place there (kept like Nominatim's misses), or
 * undefined when the server cannot say (no such route, refused, slow).
 */
export function googlePoint({ name, address }) {
  const key = `google:${name}\n${address}`;
  const known = cached(key);
  if (known !== undefined) return Promise.resolve(known);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
  const params = new URLSearchParams({ name: name ?? '', address: address ?? '' });
  return fetch(`/api/place-point?${params}`, {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
    signal: controller.signal,
  })
    .then((response) => (response.ok ? response.json() : undefined))
    .then((body) => {
      if (!body || !('point' in body)) return undefined;
      const point = body.point;
      if (Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)) {
        remember(key, point);
        return point;
      }
      remember(key, { miss: Date.now() });
      return null;
    })
    .catch(() => undefined)
    .finally(() => clearTimeout(timer));
}

/** The first point of `queries` (best first) that `find` knows, asked all at once. */
async function firstFound(queries, find) {
  const answers = queries.map((query) => find(query));
  for (const answer of answers) {
    const point = await answer;
    if (point) return point;
  }
  return null;
}

/** Each place's point, or null where no lookup knows it. */
export async function locateAll(places) {
  const queries = places.map(placeQueries);
  // What is known so far of each place: its city or county, and its point.
  const areaAt = places.map(() => null);
  const pointAt = places.map(() => null);
  const done = places.map(() => false);
  // Google first, every place at once; only a place it does not pin is
  // looked up by Photon and Nominatim below, as soon as Google has said so.
  const google = places.map((place) => googlePoint(place));
  google.forEach((answer, i) =>
    answer.then((point) => {
      if (point) [done[i], pointAt[i]] = [true, point];
    }),
  );
  const unpinned = (i) => google[i].then((point) => !point);
  // Each address's city or county, asked of Photon alongside the names; of
  // Nominatim only when a name needs checking and Photon has not answered.
  const photonAreas = queries.map(({ areas }, i) =>
    unpinned(i).then((asked) =>
      asked ? firstFound(areas, findArea).then((area) => (area ? [...area] : null)) : null,
    ),
  );
  photonAreas.forEach((answer, i) => answer.then((area) => (areaAt[i] ??= area)));
  const ownArea = queries.map(({ areas }, i) => {
    let found = null;
    return () =>
      (found ??= photonAreas[i].then(async (area) => {
        for (const query of area ? [] : areas) {
          const point = await geocodeArea(query);
          if (point) return (areaAt[i] = point);
        }
        return area;
      }));
  });
  /**
   * Whether a point found by place `i`'s name lies where it should: within
   * its own city or county; with none, near what is known of at least two
   * other places (their cities, else their points).
   */
  const fits = async (i, point) => {
    if (!point) return false;
    const own = await ownArea[i]();
    if (own) return km(point, own) <= own[2];
    const others = places.map((_, j) => (j === i ? null : (areaAt[j] ?? pointAt[j]))).filter(Boolean);
    return others.length < 2 || km(point, middle(others)) <= AROUND_KM;
  };

  // A name Photon found where its address says is the place itself.
  const named = queries.map(async ({ names }, i) => {
    if (!(await unpinned(i))) return google[i];
    const point = await firstFound(names, photon);
    return (await fits(i, point)) ? point : null;
  });
  named.forEach((answer, i) =>
    answer.then((point) => {
      if (point) [done[i], pointAt[i]] = [true, point];
    }),
  );
  // Nominatim: the streets, then the names Photon did not know (where they fit).
  const byStreet = queries.map(async ({ names, addresses }, i) => {
    if (!(await unpinned(i))) return null;
    for (const query of addresses) {
      if (done[i]) return null;
      const point = await geocode(query, () => done[i]);
      if (point) return (pointAt[i] ??= point);
    }
    for (const query of names) {
      if (done[i]) return null;
      const point = await geocode(query, () => done[i]);
      if (await fits(i, point)) return point;
    }
    return null;
  });
  // A name found by Photon wins over a street: it is the place itself.
  return Promise.all(places.map(async (_, i) => (await named[i]) ?? (await byStreet[i])));
}

// ── drawing ────────────────────────────────────────────────────────────────
//
// MapLibre (vendored, loaded only when a reply has a map) draws OpenFreeMap's
// vector map in the app's light or dark colours, labels in the places' own
// language (Chinese in Taiwan, from the phone's own font). The map is drawn
// once off screen, kept as a picture and the map thrown away: a live WebGL map
// per reply would run a long transcript out of WebGL contexts and catch the
// finger that scrolls it. One map is drawn at a time.

const MAPLIBRE_DIR = '/vendor/maplibre-gl-6.17.0/';
const STYLE_URL = {
  light: 'https://tiles.openfreemap.org/styles/positron',
  dark: 'https://tiles.openfreemap.org/styles/dark',
};

/**
 * The map in the app's own colours (「而且地圖顏色好怪」, 2026-11-28: fiord's blue
 * land and teal labels sat oddly beside the app's neutral greys and the blurple
 * pins), yet readable at a glance (「至少道路顏色什麼的要可以區分吧？什麼都看不懂」:
 * an all-grey map hid which line was a highway, a road or a river). Two plain
 * OpenFreeMap styles recoloured layer by layer: land, buildings and labels in the
 * app's neutrals; water blue, parks green, motorways amber, main roads a step
 * brighter than side streets, as maps are read.
 */
const PALETTE = {
  dark: {
    land: '#2f3136', water: '#1d4f86', park: '#2b5c3c', residential: '#35373c',
    building: '#3e4047', buildingLine: '#4a4c54', path: '#4a4d55', road: '#62656f',
    roadMajor: '#b7a25f', roadCasing: '#1e1f22', motorway: '#f0a940', rail: '#7a7286',
    boundary: '#8f84a8', label: '#e6e8eb', labelMinor: '#b4b8bf', waterLabel: '#8fc0f0', halo: '#1e1f22',
  },
  light: {
    land: '#f4f2ed', water: '#a9cbe5', park: '#cde5c2', residential: '#eceae3',
    building: '#e1dcd2', buildingLine: '#d2ccc1', path: '#e2ddd4', road: '#ffffff',
    roadMajor: '#fff1bd', roadCasing: '#cfc9bd', motorway: '#f2b84b', rail: '#bdb7aa',
    boundary: '#a8a296', label: '#3b3935', labelMinor: '#6d6a63', waterLabel: '#3f6f98', halo: '#f9f8f4',
  },
};

/** Which palette colour a layer's paint takes, by what the layer draws. */
function toneOf(layer) {
  const id = layer.id;
  if (layer.type === 'background') return { 'background-color': 'land' };
  if (layer.type === 'symbol')
    return {
      'text-color': /water/.test(id) ? 'waterLabel' : /highway|road/.test(id) ? 'labelMinor' : 'label',
      'text-halo-color': 'halo',
    };
  if (layer.type === 'fill') {
    if (/water/.test(id)) return { 'fill-color': 'water' };
    if (/park|wood|grass/.test(id)) return { 'fill-color': 'park' };
    if (/residential/.test(id)) return { 'fill-color': 'residential' };
    if (/building/.test(id)) return { 'fill-color': 'building', 'fill-outline-color': 'buildingLine' };
    if (/aeroway/.test(id)) return { 'fill-color': 'road' };
    return { 'fill-color': 'land' };
  }
  if (layer.type === 'line') {
    if (/water/.test(id)) return { 'line-color': 'water' };
    if (/boundary/.test(id)) return { 'line-color': 'boundary' };
    if (/dash|pier/.test(id)) return { 'line-color': 'land' };
    if (/rail/.test(id)) return { 'line-color': 'rail' };
    if (/casing/.test(id)) return { 'line-color': 'roadCasing' };
    if (/motorway/.test(id)) return { 'line-color': 'motorway' };
    if (/major|primary|trunk|runway/.test(id)) return { 'line-color': 'roadMajor' };
    if (/path/.test(id)) return { 'line-color': 'path' };
    return { 'line-color': 'road' };
  }
  return {};
}

/** The style recoloured to `theme`'s palette. */
export function tone(style, theme) {
  const palette = PALETTE[theme];
  // OpenFreeMap's dark style draws no parks (OpenMapTiles' `park` layer); positron
  // does. Add it under everything else, so a park is green in both themes.
  const layers = (style.layers ??= []);
  if (style.sources?.openmaptiles && !layers.some((layer) => layer['source-layer'] === 'park')) {
    const at = layers.findIndex((layer) => layer.type === 'background') + 1;
    layers.splice(at, 0, {
      id: 'park',
      type: 'fill',
      source: 'openmaptiles',
      'source-layer': 'park',
      filter: ['match', ['geometry-type'], ['MultiPolygon', 'Polygon'], true, false],
      paint: { 'fill-color': palette.park },
    });
  }
  for (const layer of style.layers ?? []) {
    if (layer.type === 'symbol' && !layer.layout?.['text-field']) continue; // icons only
    const paint = (layer.paint ??= {});
    // A pattern draws over the colour: dark's woods are a `wood-pattern` its sprite
    // does not have, so they were not drawn at all.
    if (layer.type === 'fill') delete paint['fill-pattern'];
    for (const [property, colour] of Object.entries(toneOf(layer))) paint[property] = palette[colour];
    if (layer.type === 'symbol') paint['text-halo-width'] = 1.2;
  }
  ensurePoiHarvesterLayers(style);
  return style;
}
const CJK_FONT = '"PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", "Microsoft JhengHei", sans-serif';
/**
 * Room round the places: a pin stands 36px above its tip (43px for the place
 * in front), and its head stays under the credit chip at the top (20px).
 */
const FIT_PADDING = { top: 66, left: 30, right: 30 };
/**
 * How far several places may zoom in: two buildings on neighbouring streets
 * (~50 m apart) stand as two pins, not one on top of the other.
 */
const CLOSE_ZOOM = 17;
/** Above the place cards that lie over the map's foot. */
const CARD_CLEARANCE = 26;
const DRAW_TIMEOUT_MS = 12000;

let mapLibre = null;
function loadMapLibre() {
  mapLibre ??= (async () => {
    // Lazy, like Mermaid: a variable URL, so the module graph piscord loads
    // from markdown.js stays same-directory (test/piscord-renderer-contract.test.ts).
    const url = `${MAPLIBRE_DIR}maplibre-gl.js`;
    const lib = await import(url);
    lib.setWorkerUrl(`${MAPLIBRE_DIR}maplibre-gl-worker.js`);
    lib.setWorkerCount?.(1);
    return lib;
  })().catch((error) => {
    mapLibre = null;
    throw error;
  });
  return mapLibre;
}

/** Labels in the place's own name (臺南, not "Tainan\n臺南"); road shields keep their numbers. */
export function localLabels(style) {
  for (const layer of style.layers ?? []) {
    const field = layer.layout?.['text-field'];
    if (field && JSON.stringify(field).includes('name'))
      layer.layout['text-field'] = ['coalesce', ['get', 'name'], ['get', 'name:latin']];
  }
  return style;
}

const styles = new Map();
function loadStyle(theme) {
  if (!styles.has(theme)) {
    const style = fetch(STYLE_URL[theme])
      .then((response) => {
        if (!response.ok) throw new Error(`map style ${response.status}`);
        return response.json();
      })
      .then((style) => tone(localLabels(style), theme));
    style.catch(() => styles.delete(theme));
    styles.set(theme, style);
  }
  return styles.get(theme);
}

const themeNow = () => (globalThis.document?.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

/** Every place, one frame, as the reader sees it: [south-west, north-east] in [lon, lat]. */
function boundsOf(lonLats) {
  const lons = lonLats.map(([lon]) => lon);
  const lats = lonLats.map(([, lat]) => lat);
  return [
    [Math.min(...lons), Math.min(...lats)],
    [Math.max(...lons), Math.max(...lats)],
  ];
}

const pictures = new Map();
const MAX_PICTURES = 24;
let drawing = Promise.resolve();

/**
 * A picture of the map and where each place falls on it, in CSS px. `bottom`
 * is the map's foot under the place cards: the pins are framed above it.
 */
function picture(points, width, height, bottom, theme) {
  const ratio = Math.min(globalThis.devicePixelRatio || 1, 3);
  const key = JSON.stringify([theme, width, height, bottom, ratio, points]);
  if (pictures.has(key)) return pictures.get(key);
  const run = drawing.then(() => drawOnce(points, width, height, bottom, theme, ratio));
  drawing = run.catch(() => null);
  run.catch(() => pictures.delete(key));
  pictures.set(key, run);
  if (pictures.size > MAX_PICTURES) pictures.delete(pictures.keys().next().value);
  return run;
}

async function drawOnce(points, width, height, bottom, theme, ratio) {
  const [lib, style] = await Promise.all([loadMapLibre(), loadStyle(theme)]);
  const doc = globalThis.document;
  const host = doc.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = `position:fixed;left:-10000px;top:0;width:${width}px;height:${height}px;pointer-events:none`;
  doc.body.append(host);
  const lonLats = points.map(([lat, lon]) => [lon, lat]);
  const options = {
    container: host,
    style: structuredClone(style),
    interactive: false,
    attributionControl: false,
    fadeDuration: 0,
    pixelRatio: ratio,
    localIdeographFontFamily: CJK_FONT,
    canvasContextAttributes: { preserveDrawingBuffer: true },
  };
  const padding = { ...FIT_PADDING, bottom };
  const span = boundsOf(lonLats);
  const single = span[0][0] === span[1][0] && span[0][1] === span[1][1];
  if (single) Object.assign(options, { center: lonLats[0], zoom: 14 });
  else Object.assign(options, { bounds: span, fitBoundsOptions: { padding, maxZoom: CLOSE_ZOOM } });
  let map;
  let nearby;
  try {
    map = new lib.Map(options);
    // One place sits in the middle of the map above the cards.
    if (single) map.jumpTo({ center: lonLats[0], zoom: 14, padding: { top: 0, left: 0, right: 0, bottom } });
    nearby = attachNearbyPois(map, {
      doc,
      theme,
      mode: 'inline',
      getProtectedBoxes: () => pinProtectedBoxes(map, points),
      getInsets: () => ({ top: 26, bottom: Math.max(24, bottom - 10), left: 8, right: 8 }),
    });
    await new Promise((done) => {
      const timer = setTimeout(done, DRAW_TIMEOUT_MS);
      map.once('idle', () => {
        clearTimeout(timer);
        done();
      });
    });
    const refreshed = nearby.refresh();
    if (refreshed?.changed) await settled(map, 'idle', 1500);
    const at = lonLats.map((lonLat) => map.project(lonLat));
    // What the picture's middle shows, and how close: a live map made there
    // shows the same (`goLive()`).
    const middle = map.unproject([width / 2, height / 2]);
    const camera = { center: [middle.lng, middle.lat], zoom: map.getZoom() };
    const blob = await new Promise((done) => map.getCanvas().toBlob(done, 'image/jpeg', 0.9));
    if (!blob) throw new Error('map picture failed');
    return { url: URL.createObjectURL(blob), at: at.map(({ x, y }) => ({ x, y })), camera };
  } finally {
    nearby?.dispose();
    map?.remove();
    host.remove();
  }
}

const states = new WeakMap();

async function draw(card) {
  const state = states.get(card);
  if (!state?.located.length) return;
  const width = Math.round(state.view.clientWidth);
  const height = Math.round(state.view.clientHeight);
  if (!width || !height) return;
  const bottom = Math.round(state.cards.offsetHeight + CARD_CLEARANCE);
  const theme = themeNow();
  const want = `${theme}|${width}|${height}|${bottom}`;
  if (state.drawn === want || state.wanted === want) return;
  state.wanted = want;
  // A theme switch or a new size frames every place again: a live map lets go.
  if (state.live) await rest(card, { keep: false });
  let result;
  try {
    result = await picture(state.located.map((place) => place.point), width, height, bottom, theme);
  } catch {
    if (state.wanted === want && !state.drawn) card.dataset.state = 'list';
    return;
  }
  if (state.wanted !== want || !card.isConnected) return;
  setStill(state, result, false);
  state.drawn = want;
  card.dataset.state = 'ready';
}

/**
 * The picture the map shows: `still` is its image URL, where each pin stands
 * on it and the camera it was drawn at. `own` when the URL is this card's
 * alone (a live map's view kept), to let go of when replaced.
 */
function setStill(state, still, own) {
  if (state.ownUrl && state.ownUrl !== still.url) URL.revokeObjectURL(state.ownUrl);
  state.ownUrl = own ? still.url : null;
  if (state.image.getAttribute('src') !== still.url) state.image.src = still.url;
  state.at = still.at;
  state.camera = still.camera;
  state.shift = NO_SHIFT;
  showShift(state);
}

/** Pins at `at` (CSS px in the map), in the order of the places found. */
function placePins(state, at) {
  at.forEach(({ x, y }, i) => {
    const pin = state.pins.children[i];
    if (!pin) return;
    pin.style.left = `${x}px`;
    pin.style.top = `${y}px`;
  });
}

/** The picture as a gesture has moved it, the pins with it (unless a live map holds them). */
function showShift(state) {
  const { a, x, y } = state.shift;
  state.image.style.transform = isUnmoved(state.shift) ? '' : `translate(${x}px, ${y}px) scale(${a})`;
  if (state.live?.shown) return;
  placePins(state, state.at.map((p) => ({ x: a * p.x + x, y: a * p.y + y })));
  follow(state);
}

/**
 * A live map not yet shown keeps to what the moved picture shows, so what a
 * gesture uncovers beside the picture is the map there.
 */
function follow(state) {
  const map = state.live?.map;
  if (!map || state.live.shown) return;
  map.jumpTo({ center: state.camera.center, zoom: state.camera.zoom });
  moveMap(map, state.shift);
}

// A Dashboard pane resizing, or the theme switching, redraws every drawn map.
let resizeObserver = null;
let themeObserver = null;
const drawn = new Set();

function watch(card) {
  drawn.add(card);
  resizeObserver ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const owner = entry.target.closest('.place-map');
      if (!owner?.isConnected) {
        resizeObserver.unobserve(entry.target);
        drawn.delete(owner);
      } else void draw(owner);
    }
  });
  resizeObserver.observe(states.get(card).view);
  themeObserver ??= new MutationObserver(() => {
    for (const owner of [...drawn]) {
      if (!owner.isConnected) drawn.delete(owner);
      else void draw(owner);
    }
  });
  themeObserver.observe(card.ownerDocument.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * The place in front: its card is the one shown (scrolled to when `scroll`),
 * its pin stands out. A pin tap and a swipe through the cards both land here.
 */
function select(card, index, { scroll = false } = {}) {
  const state = states.get(card);
  if (!state) return;
  state.active = index;
  showCard(state.cards, index, scroll);
  for (const pin of state.pins.children) pin.setAttribute('aria-pressed', String(Number(pin.dataset.index) === index));
  // A place with no pin says so over the map, rather than the map just not changing.
  state.lost.hidden = !state.cards.children[index]?.dataset.unlocated;
}

/**
 * The cards came to rest on a place the map has moved away from: the map
 * eases it into the middle above the cards. (Framing every place, the picture
 * already shows it, and nothing is made.)
 */
function bringIntoSight(card, index) {
  const state = states.get(card);
  const i = state.located.findIndex((place) => place.index === index);
  const pin = state.pins.children[i];
  if (!pin || card.dataset.state !== 'ready') return;
  const x = parseFloat(pin.style.left);
  const y = parseFloat(pin.style.top);
  const height = state.view.clientHeight;
  const above = height - state.cards.offsetHeight - CARD_CLEARANCE;
  // (A map still on its way somewhere is not where its pins are now.)
  const moving = state.live?.shown && state.live.map.isMoving();
  if (!moving && x >= 14 && x <= state.view.clientWidth - 14 && y >= 40 && y <= above) return;
  const [lat, lon] = state.located[i].point;
  const ease = (map) => {
    map.easeTo({ center: [lon, lat], offset: [0, -(height - above) / 2], duration: reducedMotion() ? 0 : 450 });
    untouched(card);
  };
  const live = goLive(card);
  if (live.shown) ease(live.map);
  else live.then = [ease];
}

async function fill(card) {
  const state = states.get(card);
  card.dataset.state = 'locating';
  // The map's code and style load while the places are looked up.
  loadMapLibre().catch(() => {});
  loadStyle(themeNow()).catch(() => {});
  const points = await locateAll(state.places);
  if (!card.isConnected) return;
  state.located = [];
  state.places.forEach((place, i) => {
    if (points[i]) state.located.push({ ...place, point: points[i], index: i });
    else state.cards.children[i].dataset.unlocated = 'true';
  });
  if (!state.located.length) {
    card.dataset.state = 'list';
    return;
  }
  const doc = card.ownerDocument;
  state.pins.replaceChildren(
    ...state.located.map((place) =>
      marker(doc, place, (i) => {
        if (performance.now() - state.movedAt > 300) select(card, i, { scroll: true });
      }),
    ),
  );
  select(card, state.active ?? 0);
  await draw(card);
  watch(card);
}

// A streaming reply re-renders its ```map block as lines arrive, each time as a
// new card; only a card that stays on screen is looked up, so a half-typed line
// is never sent anywhere, and a history page looks up only the maps scrolled to.
const waiting = new WeakMap();
let showObserver = null;

function whenShown(card, run) {
  if (typeof IntersectionObserver !== 'function') {
    run();
    return;
  }
  showObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const pending = waiting.get(entry.target);
      if (!pending) continue;
      clearTimeout(pending.timer);
      if (!entry.target.isConnected) {
        showObserver.unobserve(entry.target);
        waiting.delete(entry.target);
        continue;
      }
      if (!entry.isIntersecting) continue;
      pending.timer = setTimeout(() => {
        if (!entry.target.isConnected) return;
        showObserver.unobserve(entry.target);
        waiting.delete(entry.target);
        pending.run();
      }, SETTLE_MS);
    }
  });
  waiting.set(card, { run, timer: 0 });
  showObserver.observe(card);
}

/** Lucide "navigation": the arrow a maps app draws for directions. */
const GO_PATH = 'M3 11l19-9-9 19-2-8-8-2z';

const goIcon = (doc) => svgIcon(doc, GO_PATH);

/** Directions to the place in Google Maps, from where the phone is. */
export function placeDirectionsUrl({ name, address }) {
  const query = address ? `${name} ${address}` : name;
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(query)}`;
}

function externalLink(doc, className, href, label) {
  const link = doc.createElement('a');
  link.className = className;
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.setAttribute('aria-label', label);
  // It opens; transcript links otherwise copy on tap (app.js).
  link.addEventListener('click', (event) => event.stopPropagation());
  return link;
}

/** The strip is at rest once it has not moved for this long, no finger on it. */
const STRIP_REST_MS = 140;
/** The card a strip is being scrolled to by the code (a pin tapped), until it is there. */
const stripAims = new WeakMap();

/**
 * The places as cards, one in view at a time over a map's foot; a swipe brings
 * the next. `onShown(i)` hears which card is in front as the strip moves, and
 * `onRest(i)` the one it came to rest on: only that one moves a map. (Moving
 * the map to every card a fling passed sent it to each place in turn, and it
 * was left at one on the way: 「他會亂移動」, 2026-11-29.)
 */
function placeCards(doc, places, onShown, onRest = () => {}) {
  const cards = doc.createElement('div');
  cards.className = 'place-map-cards';
  cards.setAttribute('role', 'list');
  cards.setAttribute('aria-label', '地點');
  for (const [i, place] of places.entries()) {
    const item = doc.createElement('div');
    item.className = 'place-map-card';
    item.setAttribute('role', 'listitem');
    const label = `${place.name}${place.address ? `，${place.address}` : ''}`;
    const main = externalLink(doc, 'place-map-card-main', placeSearchUrl(place), `${i + 1}. ${label}，在 Google 地圖開啟`);
    const number = doc.createElement('span');
    number.className = 'place-map-num';
    number.textContent = String(i + 1);
    const text = doc.createElement('span');
    text.className = 'place-map-text';
    const name = doc.createElement('span');
    name.className = 'place-map-name';
    name.textContent = place.name;
    text.append(name);
    if (place.address) {
      const address = doc.createElement('span');
      address.className = 'place-map-address';
      address.textContent = place.address;
      text.append(address);
    }
    main.append(number, text);
    const go = externalLink(doc, 'place-map-go', placeDirectionsUrl(place), `導航到 ${place.name}`);
    go.append(goIcon(doc));
    item.append(main, go);
    cards.append(item);
  }
  const nearest = () => {
    const start = cards.firstElementChild.offsetLeft;
    let found = 0;
    let distance = Infinity;
    [...cards.children].forEach((item, i) => {
      const d = Math.abs(item.offsetLeft - start - cards.scrollLeft);
      if (d < distance) [found, distance] = [i, d];
    });
    return found;
  };
  // At rest: no finger on the strip, and no scroll for a moment (a fling and
  // the snap after it scroll every frame), or `scrollend` where there is one.
  let held = false;
  let moved = false;
  let still = 0;
  // The card it last came to rest on, and whether another has been in front since.
  let rested = 0;
  let wandered = false;
  const rest = () => {
    clearTimeout(still);
    if (held || !moved) return;
    moved = false;
    const aim = stripAims.get(cards);
    stripAims.delete(cards);
    const i = nearest();
    const went = wandered || i !== rested;
    rested = i;
    wandered = false;
    onShown(i);
    // Not when it is back where it was (a swipe let go of), nor when the code
    // scrolled it there (a pin tapped, the map opened full screen): that has
    // done what the card asks.
    if (went && i !== aim) onRest(i);
  };
  const restSoon = () => {
    clearTimeout(still);
    still = setTimeout(rest, STRIP_REST_MS);
  };
  // A swipe on the cards is theirs: not the transcript's drawer or Life edge.
  cards.addEventListener(
    'touchstart',
    (event) => {
      event.stopPropagation();
      held = true;
      clearTimeout(still);
      // The finger takes over from a scroll to a tapped pin's card.
      stripAims.delete(cards);
    },
    { passive: true },
  );
  const lift = (event) => {
    if (event.touches.length) return;
    held = false;
    if (moved) restSoon();
  };
  cards.addEventListener('touchend', lift, { passive: true });
  cards.addEventListener('touchcancel', lift, { passive: true });
  let frame = 0;
  cards.addEventListener(
    'scroll',
    () => {
      moved = true;
      restSoon();
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const i = nearest();
        if (i !== rested) wandered = true;
        // Scrolled by the code to a tapped pin's card, the cards it passes are not in front.
        const aim = stripAims.get(cards);
        if (aim === undefined || aim === i) onShown(i);
      });
    },
    { passive: true },
  );
  cards.addEventListener('scrollend', rest);
  return cards;
}

/** Mark card `index` as the one in front; scroll it into view when asked. */
function showCard(cards, index, scroll) {
  [...cards.children].forEach((item, i) => {
    if (i === index) item.dataset.active = 'true';
    else delete item.dataset.active;
  });
  if (!scroll) return;
  const target = cards.children[index];
  // (The last card cannot come all the way to the start.)
  const left = Math.min(target.offsetLeft - cards.firstElementChild.offsetLeft, cards.scrollWidth - cards.clientWidth);
  if (Math.abs(cards.scrollLeft - left) < 1) return;
  stripAims.set(cards, index);
  cards.scrollTo({ left, behavior: scroll === 'instant' || reducedMotion() ? 'auto' : 'smooth' });
}

function marker(doc, place, onPick) {
  const pin = doc.createElement('button');
  pin.type = 'button';
  pin.className = 'place-map-marker';
  pin.dataset.index = String(place.index);
  pin.setAttribute('aria-label', `${place.index + 1}. ${place.name}`);
  // A flat 2D map pin, its tip on the place, the number in its head
  // (「標記我想要改成2D圖針加上號碼」, 2026-11-28).
  pin.append(svgIcon(doc, PIN_PATH, 'place-map-marker-shape', PIN_VIEWBOX));
  const number = doc.createElement('span');
  number.className = 'place-map-marker-number';
  number.textContent = String(place.index + 1);
  pin.append(number);
  pin.addEventListener('click', (event) => {
    event.stopPropagation();
    onPick(place.index);
  });
  return pin;
}

function svgIcon(doc, d, className, viewBox = '0 0 24 24') {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.classList.add(className);
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

const EXPAND_PATH = 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7';
const CLOSE_PATH = 'M18 6 6 18M6 6l12 12';
const BACK_PATH = 'M15 18l-6-6 6-6';
/** A 28×36 teardrop pin: a 24px head round (14,13), the tip at (14,35). */
const PIN_VIEWBOX = '0 0 28 36';
const PIN_PATH =
  'M14 1C7.4 1 2 6.4 2 13c0 8.4 9.8 19.6 11.2 21.2a1.1 1.1 0 0 0 1.6 0C16.2 32.6 26 21.4 26 13 26 6.4 20.6 1 14 1z';

// ── the map moved where it is ──────────────────────────────────────────────
//
// 「我想操作這個，不影響效能下」 (2026-11-28, the map in a reply circled): the
// map in the transcript moves under the fingers where it is. A drag any way
// moves it and two fingers pinch it; a finger on the map never scrolls the
// conversation (`touch-action: none`; 「操作地圖的時候不要捲動整個chat」), which
// scrolls from anywhere else. A tap still opens it full screen (「點開地圖之後，
// 放大的功能不要拔」). With a mouse a drag moves it, the wheel alone scrolls
// on, and a trackpad pinch (or ⌘/Ctrl and the wheel) zooms a map once it is
// live.
//
// It costs nothing until it is moved. It stays a picture; the first gesture
// moves the picture itself, at once, while a live MapLibre map is made under
// it (`interactive: false`: these gestures drive it), which takes over between
// gestures once it shows the same view. One live map at a time, and only while
// it is used: off screen, another map moved, the full-screen map opened, the app
// in the background or 30 s untouched, its view is kept as the picture and the
// WebGL map let go.

const MIN_ZOOM = 2;
const MAX_ZOOM = 19;
const LIVE_IDLE_MS = 30_000;
/** How far a gesture has moved what is on screen: p → a·p + (x, y), CSS px. */
const NO_SHIFT = Object.freeze({ a: 1, x: 0, y: 0 });
const isUnmoved = (shift) => shift.a === 1 && !shift.x && !shift.y;
/** `outer` after `inner`. */
const compose = (outer, inner) => ({
  a: outer.a * inner.a,
  x: outer.a * inner.x + outer.x,
  y: outer.a * inner.y + outer.y,
});
/** Scaled by `a` about `p`, then `p` carried to `q`. */
const shiftBetween = (p, q, a = 1) => ({ a, x: q.x - a * p.x, y: q.y - a * p.y });

/** A live map moved as `shift` moves what is on screen. */
function moveMap(map, { a, x, y }) {
  const box = map.getContainer();
  const center = map.unproject([(box.clientWidth / 2 - x) / a, (box.clientHeight / 2 - y) / a]);
  map.jumpTo({ center, zoom: map.getZoom() + Math.log2(a) });
}

const pinsOn = (map, state) =>
  state.located.map(({ point: [lat, lon] }) => {
    const { x, y } = map.project([lon, lat]);
    return { x, y };
  });

/** Resolves on `event`, or after `ms` whatever happens. */
const settled = (map, event, ms) =>
  new Promise((done) => {
    const timer = setTimeout(done, ms);
    map.once(event, () => {
      clearTimeout(timer);
      done();
    });
  });

let liveCard = null;
let liveObserver = null;
let hiddenWatched = false;

/** The card's live map, made (under its picture) if it has none; any other lets go. */
function goLive(card) {
  const state = states.get(card);
  if (state.live) return state.live;
  if (liveCard && liveCard !== card) void rest(liveCard);
  liveCard = card;
  const doc = card.ownerDocument;
  const host = doc.createElement('div');
  host.className = 'place-map-live';
  // Inline: MapLibre's own stylesheet makes its container `position: relative`.
  host.style.cssText = 'position:absolute;inset:0';
  state.view.prepend(host);
  const live = { map: null, nearby: null, host, shown: false, idle: 0, then: [] };
  state.live = live;
  liveObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const owner = entry.target.closest('.place-map');
      if (!entry.isIntersecting && owner) void rest(owner);
    }
  });
  liveObserver.observe(state.view);
  state.view.addEventListener('wheel', state.onWheel, { passive: false });
  if (!hiddenWatched) {
    hiddenWatched = true;
    doc.addEventListener('visibilitychange', () => {
      if (doc.hidden && liveCard) void rest(liveCard);
    });
  }
  untouched(card);
  void (async () => {
    const [lib, style] = await Promise.all([loadMapLibre(), loadStyle(themeNow()), loadMapLibreCss(doc)]);
    if (state.live !== live) return;
    live.map = new lib.Map({
      container: host,
      style: structuredClone(style),
      interactive: false,
      attributionControl: false,
      fadeDuration: 0,
      localIdeographFontFamily: CJK_FONT,
      center: state.camera.center,
      zoom: state.camera.zoom,
      minZoom: MIN_ZOOM,
      maxZoom: MAX_ZOOM,
    });
    live.map.on('move', () => {
      if (live.shown) placePins(state, pinsOn(live.map, state));
    });
    live.nearby = attachNearbyPois(live.map, {
      doc,
      theme: themeNow(),
      mode: 'inline',
      getProtectedBoxes: () => pinProtectedBoxes(live.map, state.located.map((p) => p.point)),
      getInsets: () => ({
        top: 38,
        bottom: Math.round(state.cards.offsetHeight + 18),
        left: 8,
        right: 8,
      }),
    });
    follow(state);
    await settled(live.map, 'load', DRAW_TIMEOUT_MS);
    await handOver(card);
  })().catch(() => {
    if (state.live === live) void rest(card, { keep: false });
  });
  return live;
}

/**
 * The live map takes over from the picture, between gestures, once it shows
 * what the picture shows.
 */
async function handOver(card) {
  const state = states.get(card);
  const live = state.live;
  while (live?.map && state.live === live && !live.shown && !state.gesture) {
    const shift = state.shift;
    follow(state);
    await settled(live.map, 'idle', 1500);
    if (state.live !== live || live.shown || state.gesture || state.shift !== shift) continue;
    live.shown = true;
    card.dataset.live = 'true';
    state.shift = NO_SHIFT;
    state.image.style.transform = '';
    placePins(state, pinsOn(live.map, state));
    for (const run of live.then.splice(0)) run(live.map);
  }
}

/** Another 30 s before an untouched live map lets go. */
function untouched(card) {
  const live = states.get(card)?.live;
  if (!live) return;
  clearTimeout(live.idle);
  live.idle = setTimeout(() => void rest(card), LIVE_IDLE_MS);
}

/**
 * The live map lets go: its view is kept as the picture (unless `keep` is
 * false: then the picture it took over from), and the WebGL map is removed.
 */
async function rest(card, { keep = true } = {}) {
  const state = states.get(card);
  const live = state?.live;
  if (!live) return;
  state.live = null;
  if (liveCard === card) liveCard = null;
  clearTimeout(live.idle);
  liveObserver?.unobserve(state.view);
  state.view.removeEventListener('wheel', state.onWheel, { passive: false });
  const { map } = live;
  if (keep && live.shown && card.isConnected) {
    state.resting = true;
    try {
      map.stop();
      // Drawn and read in one task: the canvas keeps no drawing buffer.
      map.redraw();
      const blob = new Promise((done) => map.getCanvas().toBlob(done, 'image/jpeg', 0.9));
      const at = pinsOn(map, state);
      const middle = map.unproject([state.view.clientWidth / 2, state.view.clientHeight / 2]);
      const camera = { center: [middle.lng, middle.lat], zoom: map.getZoom() };
      const image = await blob;
      if (image && card.isConnected) {
        const url = URL.createObjectURL(image);
        state.image.src = url;
        await state.image.decode().catch(() => {});
        setStill(state, { url, at, camera }, true);
      }
    } catch {
      // The picture it took over from stays.
    }
    state.resting = false;
  }
  state.shift = NO_SHIFT;
  delete card.dataset.live;
  showShift(state);
  live.nearby?.dispose();
  map?.remove();
  live.host.remove();
}

/** Fingers, a mouse and a trackpad on the map in the transcript. */
function bindMoves(card) {
  const state = states.get(card);
  const { view } = state;
  const pointers = new Map();
  let gesture = null;
  let pending = NO_SHIFT;
  let frame = 0;
  let wheelEnd = 0;

  const local = (event) => {
    const box = view.getBoundingClientRect();
    // A Dashboard pane may be drawn scaled: map pixels are the view's own.
    const scale = box.width / (view.offsetWidth || box.width) || 1;
    return { x: (event.clientX - box.left) / scale, y: (event.clientY - box.top) / scale };
  };
  const measure = () => {
    const [p, q] = pointers.values();
    if (!q) return { mid: p, dist: 0 };
    return { mid: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 }, dist: Math.hypot(p.x - q.x, p.y - q.y) };
  };
  const zoomNow = () =>
    (state.live?.shown ? state.live.map.getZoom() : state.camera.zoom + Math.log2(state.shift.a)) + Math.log2(pending.a);
  /** `a`, held to the zoom range. */
  const within = (a) => {
    const zoom = zoomNow();
    return 2 ** (Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom + Math.log2(a))) - zoom);
  };
  const flush = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    const step = pending;
    pending = NO_SHIFT;
    if (isUnmoved(step)) return;
    if (state.live?.shown) moveMap(state.live.map, step);
    else {
      state.shift = compose(step, state.shift);
      showShift(state);
    }
  };
  const push = (step) => {
    pending = compose(step, pending);
    frame ||= requestAnimationFrame(flush);
  };
  /** A gesture is over: the live map takes over if it has not yet, and lets go in 30 s. */
  const done = () => {
    state.gesture = pointers.size > 0;
    if (state.gesture) return;
    untouched(card);
    if (state.live && !state.live.shown) void handOver(card);
  };
  const begin = () => {
    gesture.moving = true;
    // A mouse drag goes on outside the map. (Not from the press: a click on a
    // pin would then land on the map instead.)
    if (gesture.mouse) view.setPointerCapture?.(gesture.id);
    goLive(card);
  };

  /** A finger let go while moving glides on a little, as MapLibre's own drag does. */
  const glide = (samples, now) => {
    const live = state.live;
    const recent = samples.filter((sample) => now - sample.t <= 100);
    if (!live?.shown || reducedMotion() || recent.length < 2) return;
    const [first, last] = [recent[0], recent.at(-1)];
    const ms = last.t - first.t;
    if (ms <= 0) return;
    // MapLibre's inertia: linearity 0.3, at most 1400 px/s, slowing 2500 px/s².
    let vx = ((last.x - first.x) / ms) * 1000 * 0.3;
    let vy = ((last.y - first.y) / ms) * 1000 * 0.3;
    const speed = Math.hypot(vx, vy);
    if (speed < 20) return;
    if (speed > 1400) [vx, vy] = [(vx * 1400) / speed, (vy * 1400) / speed];
    const seconds = Math.min(speed, 1400) / (2500 * 0.3);
    live.map.panBy([(-vx * seconds) / 2, (-vy * seconds) / 2], {
      duration: seconds * 1000,
      easing: (t) => 1 - (1 - t) ** 3,
    });
  };

  view.addEventListener('pointerdown', (event) => {
    if (card.dataset.state !== 'ready' || state.resting || pointers.size >= 2) return;
    // The expand mark opens the map full screen. (A pin moves with the map
    // like the rest of it; only a tap on it picks its place.)
    if (event.target.closest('.place-map-expand')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // A touch that stops a gliding map only stops it: its tap opens nothing.
    if (state.live?.map?.isMoving()) state.movedAt = event.timeStamp;
    state.live?.map?.stop();
    pointers.set(event.pointerId, local(event));
    state.gesture = true;
    if (pointers.size === 1) {
      gesture = { id: event.pointerId, start: local(event), moving: false, mouse: event.pointerType === 'mouse', samples: [] };
    } else begin(); // a second finger: a pinch moves the map at once
    gesture.prev = measure();
  });

  view.addEventListener('pointermove', (event) => {
    if (!gesture || !pointers.has(event.pointerId)) return;
    const p = local(event);
    pointers.set(event.pointerId, p);
    if (!gesture.moving) {
      // Any way at all: the map has the finger, the conversation does not scroll.
      if (Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) <= (gesture.mouse ? 3 : 6)) return;
      begin();
    }
    const now = measure();
    const { prev } = gesture;
    const a = prev.dist && now.dist ? within(now.dist / prev.dist) : 1;
    push(shiftBetween(prev.mid, now.mid, a));
    gesture.prev = now;
    gesture.samples.push({ t: event.timeStamp, x: now.mid.x, y: now.mid.y });
    if (gesture.samples.length > 12) gesture.samples.shift();
  });

  const lift = (event) => {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (pointers.size) {
      // One finger of a pinch lifted: the other carries on from where it is.
      gesture.prev = measure();
      gesture.samples = [];
      return;
    }
    const ended = gesture;
    gesture = null;
    flush();
    if (ended.moving) {
      // The click a mouse sends after a drag is not a tap (pin or map); a
      // finger that moved sends none.
      if (ended.mouse) state.movedAt = event.timeStamp;
      if (event.type === 'pointerup') glide(ended.samples, event.timeStamp);
    }
    done();
  };
  view.addEventListener('pointerup', lift);
  view.addEventListener('pointercancel', lift);

  // The wheel alone scrolls the conversation; a trackpad pinch (or ⌘/Ctrl)
  // zooms a live map. Listened to only while the map is live (goLive, rest):
  // a wheel listener that may cancel makes a scroll over it wait for the main
  // thread (DESIGN.md "Scrolling at the display's rate").
  state.onWheel = (event) => {
    if ((!event.ctrlKey && !event.metaKey) || card.dataset.state !== 'ready' || state.resting) return;
    event.preventDefault();
    goLive(card);
    state.gesture = true;
    const p = local(event);
    push(shiftBetween(p, p, within(2 ** (-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.01)))));
    clearTimeout(wheelEnd);
    wheelEnd = setTimeout(() => {
      flush();
      done();
    }, 200);
  };

  // A finger on the map is the map's: not the drawer's or Life's edge swipe,
  // nor a Dashboard pane's pinch.
  view.addEventListener('touchstart', (event) => event.stopPropagation(), { passive: true });
}

// ── the map in your fingers ────────────────────────────────────────────────
//
// 「想要手指可以自由操作地圖」 (2026-11-28). The expand mark at a map's top left
// opens it full screen as a live map: one finger pans, two pinch, the cards and
// pins work as in the transcript and a card in front brings its place to the
// middle. Closed with ✕ or Escape; the live map is thrown away. One at a time.

let viewer = null;

// ── Google's card over the place in front (full screen) ───────────────────
//
// 「可以做成把一部分的Google map 資訊卡貼在這裡嗎」 (2026-11-29, the space above the
// pin in front circled on the full-screen map): what Google Maps says of the
// place (its rating, kind, whether it is open, phone, website) in a card over
// its pin. The web tier reads it from Google's keyless embed
// (src/web/place-info.ts); where there is none (a street, a place Google does
// not know, piscord's live map, which has no such route) there is no card.

const INFO_KEEP_MS = 15 * 60 * 1000;
/** Not answered (offline, Google slow, no such route): asked again after this. */
const INFO_RETRY_MS = 20_000;
/** The card stands this far above the place: the pressed pin (36px × 1.2) and a gap. */
const INFO_LIFT = 50;
/** Room a card not here yet is guessed to take above its place, kept free as the place comes. */
const INFO_ROOM = 170;
/** Places whose cards are asked for at once while the full-screen map is open. */
const INFO_AHEAD = 2;
const infoAsked = new Map();

/** Google's card for a place: resolves to its info, or null when there is none to show. */
export function placeInfo(place) {
  const key = infoKey(place);
  const kept = infoAsked.get(key);
  if (kept && performance.now() - kept.at < (kept.failed ? INFO_RETRY_MS : INFO_KEEP_MS)) return kept.asking;
  const params = new URLSearchParams({ name: place.name ?? '', address: place.address ?? '' });
  if (place.point) params.set('near', `${place.point[0].toFixed(5)},${place.point[1].toFixed(5)}`);
  const entry = { at: performance.now(), asking: null, info: undefined, failed: false };
  entry.asking = fetch(`/api/place-info?${params}`, { credentials: 'same-origin' })
    .then((response) => (response.ok ? response.json() : undefined))
    .then((body) => {
      if (!body || !('place' in body)) return undefined;
      return body.place && typeof body.place === 'object' && body.place.name ? body.place : null;
    })
    .catch(() => undefined)
    .then((info) => {
      entry.at = performance.now();
      entry.failed = info === undefined;
      entry.info = info ?? null;
      return entry.info;
    });
  infoAsked.set(key, entry);
  return entry.asking;
}

function infoKey(place) {
  return JSON.stringify([place.name ?? '', place.address ?? '']);
}

/**
 * Google's card for a place when it is already here: its info, null when
 * Google has none, undefined when not asked yet, still on its way, or stale.
 */
function infoAtHand(place) {
  const entry = infoAsked.get(infoKey(place));
  if (!entry || entry.info === undefined || entry.failed) return undefined;
  return performance.now() - entry.at < INFO_KEEP_MS ? entry.info : undefined;
}

/** Lucide icons: phone, globe, message-square; map-pin, clock, quote, tag, chevron-down. */
const PHONE_PATH =
  'M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z';
const GLOBE_PATH = 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z';
const REVIEWS_PATH = 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z';
const ADDRESS_PATH = 'M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0zM12 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6z';
const HOURS_PATH = 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 6v6l4 2';
const QUOTE_PATH =
  'M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2zM5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z';
const MENTIONS_PATH =
  'M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4zM7.5 7a.5.5 0 1 0 0 1 .5.5 0 0 0 0-1z';
const MORE_PATH = 'M6 9l6 6 6-6';
/** Lucide icons for Tabelog's part: moon, sun; train-front, calendar-check, credit-card, armchair, award. */
const DINNER_PATH =
  'M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401';
const LUNCH_PATH =
  'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41';
const TRAIN_PATH =
  'M8 3.1V7a4 4 0 0 0 8 0V3.1M9 15l-1-1M15 15l1-1M9 19c-2.8 0-5-2.2-5-5v-4a8 8 0 0 1 16 0v4c0 2.8-2.2 5-5 5zM8 19l-2 3M16 19l2 3';
const BOOKING_PATH = 'M8 2v4M16 2v4M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 10h18M9 16l2 2 4-4';
const PAYMENT_PATH = 'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM2 10h20';
const SEATS_PATH =
  'M19 9V6a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v3M3 16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5a2 2 0 0 0-4 0v1.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5V11a2 2 0 0 0-4 0zM5 18v2M19 18v2';
const AWARD_PATH =
  'M12 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM15.477 12.89l1.515 8.526a.5.5 0 0 1-.81.47l-3.58-2.687a1 1 0 0 0-1.197 0l-3.586 2.686a.5.5 0 0 1-.81-.469l1.514-8.526';

// 「點開資訊可不可以多一點」 (2026-11-29): the card shows Google's photos of the
// place and its line on what it is; 更多 opens the rest under it (its
// description, address, the week's hours, lines from reviews and what they
// mention). Opened once, cards stay open until 收起.
let infoOpen = false;
let infoSerial = 0;
/** The card's width; its photos are asked for at their size on the screen. */
const INFO_WIDTH = 300;
const INFO_PHOTO_HEIGHT = 92;
const INFO_PHOTO_GAP = 2;

/** Google's photo at `width`×`height` CSS pixels, cropped to fill, sharp on this screen. */
function infoPhotoUrl(base, width, height) {
  const scale = Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));
  return `${base}=w${Math.round(width * scale)}-h${Math.round(height * scale)}-p-k-no`;
}

/** The card's photos, each at its size on this screen: what the card shows and what is fetched ahead. */
function infoPhotoUrls(doc, photos) {
  const list = (photos ?? []).slice(0, 3);
  if (!list.length) return [];
  const room = Math.min(INFO_WIDTH, (doc.defaultView?.innerWidth ?? INFO_WIDTH) - 32);
  const width = (room - INFO_PHOTO_GAP * (list.length - 1)) / list.length;
  return list.map((base) => infoPhotoUrl(base, width, INFO_PHOTO_HEIGHT));
}

/** A line of the details: its icon, then what it says. */
function infoRow(doc, path, className, label) {
  const row = doc.createElement('div');
  row.className = `place-map-info-row ${className}`;
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', label);
  const body = doc.createElement('div');
  body.className = 'place-map-info-row-body';
  row.append(svgIcon(doc, path), body);
  return { row, body };
}

/** What 更多 opens: description, address, the week's hours, review lines, what reviews mention. */
function placeInfoMore(doc, info) {
  const more = doc.createElement('div');
  more.className = 'place-map-info-more';
  if (info.about) {
    const about = doc.createElement('p');
    about.className = 'place-map-info-about';
    about.textContent = info.about;
    more.append(about);
  }
  if (info.address) {
    const { row, body } = infoRow(doc, ADDRESS_PATH, 'place-map-info-address', '地址');
    body.textContent = info.address;
    more.append(row);
  }
  if (info.week?.length) {
    const { row, body } = infoRow(doc, HOURS_PATH, 'place-map-info-week', '營業時間');
    for (const day of info.week) {
      const line = doc.createElement('div');
      line.className = 'place-map-info-day';
      if (day.today) line.setAttribute('aria-current', 'date');
      const name = doc.createElement('span');
      name.textContent = day.day;
      const hours = doc.createElement('span');
      for (const range of day.hours) {
        const part = doc.createElement('span');
        part.textContent = range;
        hours.append(part);
      }
      line.append(name, hours);
      body.append(line);
    }
    more.append(row);
  }
  if (info.quotes?.length) {
    const { row, body } = infoRow(doc, QUOTE_PATH, 'place-map-info-quotes', '評論摘錄');
    for (const quote of info.quotes) {
      const line = doc.createElement('p');
      line.className = 'place-map-info-quote';
      line.textContent = `「${quote}」`;
      body.append(line);
    }
    more.append(row);
  }
  if (info.mentions?.length) {
    const { row, body } = infoRow(doc, MENTIONS_PATH, 'place-map-info-mentions', '評論常提到');
    const label = doc.createElement('span');
    label.className = 'place-map-info-mentions-label';
    label.textContent = '評論常提到';
    body.append(label);
    for (const mention of info.mentions) {
      const item = doc.createElement('span');
      item.className = 'place-map-info-mention';
      item.textContent = mention.text;
      if (mention.count != null) {
        const count = doc.createElement('span');
        count.className = 'place-map-info-mention-count';
        count.textContent = mention.count.toLocaleString('zh-TW');
        item.append(count);
      }
      body.append(item);
    }
    more.append(row);
  }
  const tabelog = info.tabelog;
  if (tabelog) {
    const rows = [];
    const lines = (path, className, label, texts) => {
      if (!texts.length) return;
      const { row, body } = infoRow(doc, path, className, label);
      for (const text of texts) {
        const line = doc.createElement('div');
        line.textContent = text;
        body.append(line);
      }
      rows.push(row);
    };
    lines(TRAIN_PATH, 'place-map-info-access', '交通方式', tabelog.access ?? []);
    lines(BOOKING_PATH, 'place-map-info-booking', '訂位', tabelog.reservation ? [tabelog.reservation] : []);
    lines(PAYMENT_PATH, 'place-map-info-payment', '付款方式', tabelog.payment ?? []);
    lines(SEATS_PATH, 'place-map-info-seats', '座位', [[tabelog.seats, tabelog.smoking].filter(Boolean).join(' · ')].filter(Boolean));
    lines(AWARD_PATH, 'place-map-info-awards', '獎項', tabelog.awards ?? []);
    if (tabelog.titles?.length) {
      const { row, body } = infoRow(doc, QUOTE_PATH, 'place-map-info-titles', 'Tabelog 評論標題');
      for (const title of tabelog.titles) {
        const line = doc.createElement('p');
        line.className = 'place-map-info-quote';
        line.textContent = `「${title}」`;
        body.append(line);
      }
      rows.push(row);
    }
    if (rows.length) {
      // Tabelog's rows under their own name, after Google's.
      const label = doc.createElement('div');
      label.className = 'place-map-info-source';
      label.textContent = 'Tabelog';
      more.append(label, ...rows);
    }
  }
  if (!more.childElementCount) return null;
  // Its own scroll, when it is taller than the room it has, never the map's.
  const scrolls = () => more.scrollHeight > more.clientHeight + 1;
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'mousedown', 'wheel', 'dblclick']) {
    more.addEventListener(type, (event) => {
      if (scrolls()) event.stopPropagation();
    });
  }
  return more;
}

/** An award by its short name: 「百名店 2026」, 「Award 2020 Bronze」. */
function awardShort(text) {
  const hundred = text.match(/百名店"?\s*(\d{4})/);
  if (hundred) return `百名店 ${hundred[1]}`;
  const award = text.match(/Award (\d{4}) (Gold|Silver|Bronze)/i);
  return award ? `Award ${award[1]} ${award[2]}` : text;
}

/**
 * Tabelog's part of the card, for a restaurant in Japan Tabelog lists
 * (「如果是日本餐廳的話，可以多一些tabelog 的情報在資訊卡」, 2026-12-02): its score
 * and reviews and kind, its awards, the dinner and lunch budgets, the nearest
 * station and the day it closes. It opens the restaurant on Tabelog.
 */
function tabelogBlock(doc, tabelog) {
  const block = externalLink(doc, 'place-map-info-tabelog', tabelog.url, '');
  block.removeAttribute('aria-label');
  const line = (className) => {
    const element = doc.createElement('span');
    element.className = `place-map-info-tabelog-line ${className}`;
    block.append(element);
    return element;
  };
  const head = line('place-map-info-tabelog-head');
  const brand = doc.createElement('span');
  brand.className = 'place-map-info-tabelog-brand';
  brand.textContent = 'Tabelog';
  head.append(brand);
  if (tabelog.score != null) {
    const star = doc.createElement('span');
    star.className = 'place-map-info-tabelog-star';
    star.textContent = '★';
    star.setAttribute('aria-hidden', 'true');
    const score = doc.createElement('span');
    score.className = 'place-map-info-rating';
    score.textContent = tabelog.score.toFixed(2);
    head.append(star, score);
  }
  if (tabelog.reviews != null) {
    const count = doc.createElement('span');
    count.className = 'place-map-info-count';
    count.textContent = `(${tabelog.reviews.toLocaleString('zh-TW')})`;
    count.setAttribute('aria-label', `${tabelog.reviews} 則評論`);
    head.append(count);
  }
  if (tabelog.genre) {
    const kind = doc.createElement('span');
    kind.className = 'place-map-info-kind';
    kind.textContent = tabelog.genre;
    head.append(kind);
  }
  if (tabelog.awards?.length) {
    const awards = line('place-map-info-tabelog-awards');
    const text = doc.createElement('span');
    text.textContent = tabelog.awards.map(awardShort).join(' · ');
    awards.append(svgIcon(doc, AWARD_PATH), text);
  }
  const budgets = [
    [DINNER_PATH, '晚餐預算', tabelog.dinner],
    [LUNCH_PATH, '午餐預算', tabelog.lunch],
  ].filter(([, , value]) => value);
  if (budgets.length) {
    const budget = line('place-map-info-tabelog-budget');
    for (const [path, label, value] of budgets) {
      const item = doc.createElement('span');
      item.className = 'place-map-info-budget';
      const text = doc.createElement('span');
      text.textContent = value;
      text.setAttribute('aria-label', `${label} ${value}`);
      item.append(svgIcon(doc, path), text);
      budget.append(item);
    }
  }
  const where = [tabelog.station, tabelog.holiday && `公休日 ${tabelog.holiday}`].filter(Boolean);
  if (where.length) line('place-map-info-tabelog-where').textContent = where.join(' · ');
  return block;
}

/**
 * The card: photos, name, rating and kind, what it is, open or not; Tabelog's
 * part for a restaurant in Japan; then call / website / reviews / 更多, which
 * opens the rest (`onToggle(open)`).
 */
export function placeInfoCard(doc, info, { onToggle = () => {} } = {}) {
  const card = doc.createElement('div');
  card.className = 'place-map-info';
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', `Google 地圖：${info.name}`);
  const main = externalLink(doc, 'place-map-info-main', info.mapsUrl, '');
  main.removeAttribute('aria-label');
  const photos = infoPhotoUrls(doc, info.photos);
  if (photos.length) {
    // Google's photos of it, side by side; one that does not load leaves the others the room.
    const strip = doc.createElement('span');
    strip.className = 'place-map-info-photos';
    for (const url of photos) {
      const img = doc.createElement('img');
      img.alt = '';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.draggable = false;
      img.addEventListener('error', () => {
        img.remove();
        if (!strip.childElementCount) strip.remove();
      });
      img.src = url;
      strip.append(img);
    }
    main.append(strip);
  }
  const name = doc.createElement('span');
  name.className = 'place-map-info-name';
  name.textContent = info.name;
  main.append(name);
  if (info.rating != null || info.category) {
    const meta = doc.createElement('span');
    meta.className = 'place-map-info-meta';
    if (info.rating != null) {
      const rating = doc.createElement('span');
      rating.className = 'place-map-info-rating';
      rating.textContent = info.rating.toFixed(1);
      const stars = doc.createElement('span');
      stars.className = 'place-map-info-stars';
      stars.style.setProperty('--rating', String(info.rating));
      stars.textContent = '★★★★★';
      stars.setAttribute('aria-label', `${info.rating.toFixed(1)} 顆星`);
      stars.setAttribute('role', 'img');
      meta.append(rating, stars);
      if (info.reviews != null) {
        const count = doc.createElement('span');
        count.className = 'place-map-info-count';
        count.textContent = `(${info.reviews.toLocaleString('zh-TW')})`;
        count.setAttribute('aria-label', `${info.reviews} 則評論`);
        meta.append(count);
      }
    }
    if (info.category) {
      const kind = doc.createElement('span');
      kind.className = 'place-map-info-kind';
      kind.textContent = info.category;
      meta.append(kind);
    }
    main.append(meta);
  }
  if (info.summary) {
    const summary = doc.createElement('span');
    summary.className = 'place-map-info-summary';
    summary.textContent = info.summary;
    main.append(summary);
  }
  if (info.status?.text) {
    const status = doc.createElement('span');
    status.className = 'place-map-info-status';
    // Google's own colours for 營業中 / 即將打烊 / 已打烊, one pair per theme.
    let at = 0;
    for (const span of info.status.spans ?? []) {
      if (span.start < at) continue;
      if (span.start > at) status.append(info.status.text.slice(at, span.start));
      const mark = doc.createElement('span');
      mark.className = 'place-map-info-mark';
      mark.style.setProperty('--mark-light', span.light);
      mark.style.setProperty('--mark-dark', span.dark);
      mark.textContent = info.status.text.slice(span.start, span.end);
      status.append(mark);
      at = span.end;
    }
    status.append(info.status.text.slice(at));
    main.append(status);
  }
  card.append(main);
  if (info.tabelog?.url) card.append(tabelogBlock(doc, info.tabelog));
  const more = placeInfoMore(doc, info);
  if (more) {
    more.id = `place-map-info-more-${++infoSerial}`;
    more.hidden = !infoOpen;
    card.append(more);
  }

  const actions = [
    info.phone && { href: `tel:${info.phone.replace(/[^\d+]/g, '')}`, path: PHONE_PATH, text: '撥號', label: `撥號 ${info.phone}` },
    info.website && { href: info.website.url, path: GLOBE_PATH, text: '網站', label: `網站 ${info.website.label}` },
    info.reviewsUrl && { href: info.reviewsUrl, path: REVIEWS_PATH, text: '評論', label: 'Google 評論' },
  ].filter(Boolean);
  if (actions.length || more) {
    const row = doc.createElement('div');
    row.className = 'place-map-info-actions';
    for (const action of actions) {
      const link = externalLink(doc, 'place-map-info-action', action.href, action.label);
      if (action.href.startsWith('tel:')) link.removeAttribute('target');
      const text = doc.createElement('span');
      text.textContent = action.text;
      link.append(svgIcon(doc, action.path), text);
      row.append(link);
    }
    if (more) {
      const toggle = doc.createElement('button');
      toggle.type = 'button';
      toggle.className = 'place-map-info-action place-map-info-toggle';
      toggle.setAttribute('aria-controls', more.id);
      const text = doc.createElement('span');
      const show = (open) => {
        more.hidden = !open;
        card.toggleAttribute('data-open', open);
        toggle.setAttribute('aria-expanded', String(open));
        text.textContent = open ? '收起' : '更多';
      };
      show(infoOpen);
      toggle.append(svgIcon(doc, MORE_PATH), text);
      toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        infoOpen = more.hidden;
        show(infoOpen);
        if (infoOpen) more.scrollTop = 0;
        onToggle(infoOpen);
      });
      row.append(toggle);
    }
    card.append(row);
  }
  return card;
}

/**
 * Compact frosted card for a tapped nearby POI while Google Maps details are
 * loading or when Google has no extra card for that spot.
 */
function nearbyPoiCard(doc, poi, query, { loading = false } = {}) {
  const card = doc.createElement('div');
  card.className = 'place-map-info place-map-info-poi';
  card.setAttribute('role', 'group');
  card.setAttribute('aria-label', `${poi.kindLabel}：${poi.displayName}`);
  const main = externalLink(doc, 'place-map-info-main', placeSearchUrl(query), '');
  main.removeAttribute('aria-label');
  const badge = doc.createElement('span');
  badge.className = 'place-map-info-poi-badge';
  const dot = doc.createElement('span');
  dot.className = 'place-map-info-poi-dot';
  if (poi.bg) dot.style.background = poi.bg;
  const kind = doc.createElement('span');
  kind.textContent = poi.kindLabel;
  badge.append(dot, kind);
  const name = doc.createElement('span');
  name.className = 'place-map-info-name';
  name.textContent = poi.displayName;
  main.append(badge, name);
  if (loading) {
    const status = doc.createElement('span');
    status.className = 'place-map-info-meta place-map-info-poi-loading';
    status.textContent = '載入詳細資訊…';
    main.append(status);
  }
  card.append(main);
  const row = doc.createElement('div');
  row.className = 'place-map-info-actions';
  const maps = externalLink(doc, 'place-map-info-action', placeSearchUrl(query), `在 Google 地圖開啟 ${poi.displayName}`);
  const mapsText = doc.createElement('span');
  mapsText.textContent = 'Google 地圖';
  maps.append(svgIcon(doc, ADDRESS_PATH), mapsText);
  const dir = externalLink(doc, 'place-map-info-action', placeDirectionsUrl(query), `導航到 ${poi.displayName}`);
  const dirText = doc.createElement('span');
  dirText.textContent = '導航';
  dir.append(svgIcon(doc, GO_PATH), dirText);
  row.append(maps, dir);
  card.append(row);
  return card;
}

function loadMapLibreCss(doc) {
  const href = `${MAPLIBRE_DIR}maplibre-gl.css`;
  let link = doc.querySelector(`link[href="${href}"]`);
  if (!link) {
    link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    doc.head.append(link);
  }
  if (link.sheet) return Promise.resolve();
  return new Promise((done) => {
    link.addEventListener('load', done, { once: true });
    link.addEventListener('error', done, { once: true });
    setTimeout(done, 3000);
  });
}

/**
 * A 2D teardrop pin for a tapped nearby POI — same silhouette, white border,
 * pressed scale and shadow as a reply pin, with the POI's category icon in its
 * head and tinted in its theme-matched category colour.
 */
function poiPinMarkerElement(doc, poi, onTap) {
  const pin = doc.createElement('button');
  pin.type = 'button';
  pin.className = 'place-map-marker place-map-poi-pin';
  pin.setAttribute('aria-pressed', 'true');
  pin.setAttribute('aria-label', `${poi.kindLabel}：${poi.displayName}`);
  if (poi.bg) pin.style.setProperty('--poi-pin-color', poi.bg);
  pin.append(svgIcon(doc, PIN_PATH, 'place-map-marker-shape', PIN_VIEWBOX));
  const glyph = doc.createElement('span');
  glyph.className = 'place-map-poi-pin-icon';
  glyph.append(poiGlyphSvg(doc, poi.icon));
  pin.append(glyph);
  pin.addEventListener('click', (event) => {
    event.stopPropagation();
    onTap();
  });
  return pin;
}

/**
 * Bottom frosted bar for a tapped nearby POI — mirrors the reply map's bottom
 * card (badge, name, address/category, Google Maps tap, 44px directions arrow)
 * with a 44px back button returning to the reply's cards strip.
 */
function poiBottomBar(doc, poi, query, found, areaLabel, onBack) {
  const bar = doc.createElement('div');
  bar.className = 'place-map-poi-bar';
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', `已選擇附近地點：${found?.name || poi.displayName}`);
  const item = doc.createElement('div');
  item.className = 'place-map-card place-map-poi-card';
  item.dataset.active = 'true';

  const back = doc.createElement('button');
  back.type = 'button';
  back.className = 'place-map-poi-back';
  back.setAttribute('aria-label', '返回地點清單');
  back.append(svgIcon(doc, BACK_PATH));
  back.addEventListener('click', (event) => {
    event.stopPropagation();
    onBack();
  });

  const title = found?.name || poi.displayName;
  const sub = found?.address || [poi.kindLabel, areaLabel].filter(Boolean).join(' · ');
  const mapsHref = found?.mapsUrl || placeSearchUrl(query);
  const dirTarget = found?.address ? { name: title, address: found.address } : query;
  const main = externalLink(doc, 'place-map-card-main', mapsHref, `${title}${sub ? `，${sub}` : ''}，在 Google 地圖開啟`);

  const badge = doc.createElement('span');
  badge.className = 'place-map-num place-map-poi-num';
  if (poi.bg) badge.style.background = poi.bg;
  badge.append(poiGlyphSvg(doc, poi.icon));

  const text = doc.createElement('span');
  text.className = 'place-map-text';
  const nameEl = doc.createElement('span');
  nameEl.className = 'place-map-name';
  nameEl.textContent = title;
  text.append(nameEl);
  if (sub) {
    const addrEl = doc.createElement('span');
    addrEl.className = 'place-map-address';
    addrEl.textContent = sub;
    text.append(addrEl);
  }
  main.append(badge, text);

  const go = externalLink(doc, 'place-map-go', placeDirectionsUrl(dirTarget), `導航到 ${title}`);
  go.append(goIcon(doc));

  item.append(back, main, go);
  bar.append(item);
  bar.addEventListener('touchstart', (event) => event.stopPropagation(), { passive: true });
  return bar;
}

export async function openPlaceMapViewer(card, { initialPoi = null, initialCamera = null } = {}) {
  const state = states.get(card);
  if (viewer || !state?.located.length) return;
  // One live map at a time: the one moved in the transcript lets go.
  if (liveCard) void rest(liveCard);
  const doc = card.ownerDocument;
  const overlay = doc.createElement('div');
  overlay.className = 'place-map-viewer';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '地圖');
  overlay.dataset.places = String(state.places.length);
  const host = doc.createElement('div');
  host.className = 'place-map-viewer-map';
  // Inline: MapLibre's own stylesheet, loaded after app.css, makes its container `position: relative`.
  host.style.cssText = 'position:absolute;inset:0';
  const close = doc.createElement('button');
  close.type = 'button';
  close.className = 'place-map-viewer-close';
  close.setAttribute('aria-label', '關閉地圖');
  close.append(svgIcon(doc, CLOSE_PATH));
  const credit = doc.createElement('span');
  credit.className = 'place-map-credit';
  credit.textContent = 'OpenFreeMap © OpenMapTiles © OpenStreetMap';
  const lost = doc.createElement('span');
  lost.className = 'place-map-lost';
  lost.textContent = '地圖上找不到這個地點';
  lost.hidden = true;
  let map = null;
  let lib = null;
  let nearby = null;
  const pins = [];
  // Google's card over the place in front (placeInfo), or over a tapped nearby
  // POI (with its own 2D teardrop pin and bottom card, just like a map pin),
  // one at a time. A tap on the map elsewhere puts it away.
  let info = null;
  let infoFor = -1;
  let poiPin = null;
  let poiBar = null;
  let activePoi = null;
  let movedByHand = false;
  const clearPoiPin = ({ restoreReply = true } = {}) => {
    activePoi = null;
    poiPin?.remove();
    poiPin = null;
    poiBar?.remove();
    poiBar = null;
    cards.hidden = false;
    nearby?.setSelectedPoi(null);
    if (restoreReply) {
      for (const pin of pins) pin.setAttribute('aria-pressed', String(Number(pin.dataset.index) === shown));
      lost.hidden = state.located.some((p) => p.index === shown);
    }
    nearby?.refresh();
  };
  const hideInfo = ({ restoreReply = true } = {}) => {
    infoFor = -1;
    info?.remove();
    info = null;
    if (activePoi) clearPoiPin({ restoreReply });
    else nearby?.setSelectedPoi(null);
  };
  /**
   * Where `element` lies in the overlay, in the map's own pixels: the overlay
   * scales in from 0.97 as it opens, and a card measured then (a tall one, with
   * Tabelog's part) was panned 8px short, its top left under ✕.
   */
  const placeIn = (element) => {
    const frame = overlay.getBoundingClientRect();
    const scale = frame.width / overlay.offsetWidth || 1;
    const box = element.getBoundingClientRect();
    return {
      left: (box.left - frame.left) / scale,
      right: (box.right - frame.left) / scale,
      top: (box.top - frame.top) / scale,
      bottom: (box.bottom - frame.top) / scale,
    };
  };
  // Pan the card into view when it lands out of sight, unless a finger has moved the map since.
  const keepInSight = (element) => {
    const check = () => {
      if (movedByHand || viewer !== record || !element.isConnected) return;
      const box = placeIn(element);
      const width = overlay.offsetWidth;
      const top = placeIn(close).bottom + 8;
      const dx = box.left < 8 ? box.left - 8 : box.right > width - 8 ? box.right - width + 8 : 0;
      const dy = box.top < top ? box.top - top : 0;
      if (dx || dy) map.panBy([dx, dy], { duration: reducedMotion() ? 0 : 300 });
    };
    if (map.isMoving()) map.once('moveend', check);
    else check();
  };
  /**
   * How far below the middle place-and-card stand to be in sight together:
   * centred between ✕ and the cards, the card's top never under ✕, the pin
   * never under the cards.
   */
  const lowerFor = (anchor) => {
    const top = placeIn(close).bottom + 8;
    const footEl = poiBar ?? cards;
    const bottom = placeIn(footEl).top - 8;
    const tall = INFO_LIFT + (anchor?.firstElementChild?.offsetHeight ?? 0);
    const tip = Math.min(bottom, Math.max(top + tall, (top + bottom + tall) / 2));
    return Math.round(tip - overlay.offsetHeight / 2);
  };
  /** The map takes the place (and its card) there: one move, or the rest of the one under way. */
  const bringInSight = (place, anchor, duration) => {
    map.easeTo({ center: [place.point[1], place.point[0]], offset: [0, anchor ? lowerFor(anchor) : 0], duration: reducedMotion() ? 0 : duration });
  };
  /** Google's card over `place`, now; the one already there when it is this place's. */
  const putInfo = (place, found) => {
    if (infoFor === place.index && info) return info.getElement();
    hideInfo();
    infoFor = place.index;
    // MapLibre moves the wrapper; the card fades in inside it.
    const anchor = doc.createElement('div');
    anchor.className = 'place-map-info-anchor';
    // Opened, it grows upwards: the map moves until all of it is in sight.
    const onToggle = (open) => {
      if (!open) return;
      movedByHand = false;
      keepInSight(anchor);
    };
    anchor.append(placeInfoCard(doc, found, { onToggle }));
    info = new lib.Marker({ element: anchor, anchor: 'bottom', offset: [0, -INFO_LIFT] })
      .setLngLat([place.point[1], place.point[0]])
      .addTo(map);
    return anchor;
  };
  /**
   * Google's card for `place` once it answers. `bringing`: the map is on its
   * way there, and changes course to where place and card fit; otherwise the
   * card is only panned into sight.
   */
  const showInfo = async (place, { bringing = false } = {}) => {
    if (infoFor === place.index && info) return;
    hideInfo();
    infoFor = place.index;
    movedByHand = false;
    const found = await placeInfo(place);
    if (viewer !== record || !map || infoFor !== place.index || !found) return;
    const anchor = putInfo(place, found);
    if (bringing && !movedByHand) bringInSight(place, anchor, 350);
    else keepInSight(anchor);
  };
  /**
   * Select a tapped nearby POI just like a map pin: pop a 2D teardrop pin on
   * it (dimming reply pins), switch the bottom frosted card to it, show its
   * Google/Tabelog card directly over the pin head, and smoothly centre pin
   * and card together in view.
   */
  const showNearbyPoi = async (poi) => {
    if (infoFor === poi.id && info && activePoi) {
      bringInSight({ point: [poi.lat, poi.lon] }, info.getElement(), 350);
      return;
    }
    hideInfo({ restoreReply: false });
    infoFor = poi.id;
    activePoi = poi;
    movedByHand = false;
    // Step reply pins back so the tapped POI's teardrop pin stands out in front.
    for (const pin of pins) pin.setAttribute('aria-pressed', 'false');
    lost.hidden = true;

    const areaCtx = nearestAreaContext(map, [poi.lon, poi.lat]);
    const primaryQuery = poiLookupQuery(poi, areaCtx.full);
    const cityFallbackQuery = areaCtx.district && areaCtx.city ? poiLookupQuery(poi, areaCtx.city) : null;
    const poiPlace = { point: [poi.lat, poi.lon] };

    // 2D teardrop pin standing on the tapped POI.
    const pinWrap = doc.createElement('div');
    pinWrap.className = 'place-map-viewer-pin place-map-viewer-poi-pin';
    pinWrap.append(
      poiPinMarkerElement(doc, poi, () => {
        if (infoFor === poi.id && info) bringInSight(poiPlace, info.getElement(), 350);
        else void showNearbyPoi(poi);
      }),
    );
    poiPin = new lib.Marker({ element: pinWrap, anchor: 'bottom' }).setLngLat([poi.lon, poi.lat]).addTo(map);
    nearby?.refresh();

    const mountBottomBar = (found) => {
      poiBar?.remove();
      poiBar = poiBottomBar(doc, poi, primaryQuery, found, areaCtx.full || areaCtx.city, () => hideInfo());
      cards.hidden = true;
      overlay.insertBefore(poiBar, close);
    };

    const onToggle = (open) => {
      if (!open) return;
      movedByHand = false;
      keepInSight(anchor);
    };

    const anchor = doc.createElement('div');
    anchor.className = 'place-map-info-anchor';
    const cached =
      infoAtHand(primaryQuery) ?? (cityFallbackQuery ? infoAtHand(cityFallbackQuery) : undefined);
    mountBottomBar(cached ?? null);
    if (cached) anchor.append(placeInfoCard(doc, cached, { onToggle }));
    else anchor.append(nearbyPoiCard(doc, poi, primaryQuery, { loading: cached === undefined }));
    info = new lib.Marker({ element: anchor, anchor: 'bottom', offset: [0, -INFO_LIFT] })
      .setLngLat([poi.lon, poi.lat])
      .addTo(map);

    if (cached !== undefined) {
      bringInSight(poiPlace, anchor, 450);
      return;
    }

    // Guess room above the pin while Google/Tabelog answers, then refine cleanly once it lands.
    map.easeTo({
      center: [poi.lon, poi.lat],
      offset: [0, INFO_ROOM / 2],
      duration: reducedMotion() ? 0 : 450,
    });
    let found = await placeInfo(primaryQuery);
    if (!found && cityFallbackQuery && viewer === record && infoFor === poi.id) {
      found = await placeInfo(cityFallbackQuery);
    }
    if (viewer !== record || !map || infoFor !== poi.id || !anchor.isConnected) return;
    mountBottomBar(found);
    anchor.replaceChildren(
      found ? placeInfoCard(doc, found, { onToggle }) : nearbyPoiCard(doc, poi, primaryQuery, { loading: false }),
    );
    if (!movedByHand) bringInSight(poiPlace, anchor, 350);
    else keepInSight(anchor);
  };
  /** Card `index` in front: its pin stands out; another place's Google card goes. */
  const front = (index) => {
    for (const pin of pins) pin.setAttribute('aria-pressed', String(Number(pin.dataset.index) === index));
    lost.hidden = state.located.some((p) => p.index === index);
    if (infoFor !== index) hideInfo();
  };
  /**
   * The map goes to place `index` with its Google card (「這顯示有點lag」,
   * 2026-11-29): a card already here goes up first and comes along in the one
   * move; one not here yet has room guessed, and the move changes course when
   * it comes.
   */
  const bring = (index) => {
    const place = state.located.find((p) => p.index === index);
    if (!place || !map) return;
    movedByHand = false;
    const found = infoAtHand(place);
    if (found === undefined) {
      map.easeTo({ center: [place.point[1], place.point[0]], offset: [0, INFO_ROOM / 2], duration: reducedMotion() ? 0 : 450 });
      void showInfo(place, { bringing: true });
      return;
    }
    if (!found) hideInfo();
    bringInSight(place, found ? putInfo(place, found) : null, 450);
  };
  /** A pin tapped: its card comes, and the map goes there at once. */
  const pick = (index) => {
    shown = index;
    showCard(cards, index, true);
    front(index);
    bring(index);
  };
  let shown = state.active ?? 0;
  // A swipe through the cards only shows which is in front; the map moves
  // once they are at rest, to the one they stopped on.
  const cards = placeCards(
    doc,
    state.places,
    (i) => {
      if (i === shown) return;
      shown = i;
      showCard(cards, i, false);
      front(i);
    },
    bring,
  );
  state.places.forEach((_, i) => {
    if (state.cards.children[i]?.dataset.unlocated) cards.children[i].dataset.unlocated = 'true';
  });
  overlay.append(host, credit, lost, cards, close);
  // The overlay's touches are the map's: not the drawer's or Life's edge swipes.
  overlay.addEventListener('touchstart', (event) => event.stopPropagation(), { passive: true });

  const back = doc.activeElement;
  const onKey = (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    teardown();
  };
  const teardown = () => {
    if (viewer !== record) return;
    viewer = null;
    doc.removeEventListener('keydown', onKey, true);
    poiPin?.remove();
    poiPin = null;
    poiBar?.remove();
    poiBar = null;
    nearby?.dispose();
    nearby = null;
    map?.remove();
    overlay.remove();
    photosAhead.clear();
    (back?.isConnected ? back : state.view).focus?.({ preventScroll: true });
  };
  const record = { overlay, close: teardown };
  viewer = record;
  // Every place's card is asked for while the map is open, the one in front
  // first, then its neighbours, a couple at a time, with its photos: a swipe
  // or a pin then finds its card here (「這顯示有點lag」, 2026-11-29).
  const photosAhead = new Map();
  const askAhead = () => {
    const queue = [...state.located].sort((a, b) => Math.abs(a.index - shown) - Math.abs(b.index - shown));
    const next = async () => {
      for (let place = queue.shift(); place && viewer === record; place = queue.shift()) {
        const found = await placeInfo(place);
        if (viewer !== record) return;
        for (const url of infoPhotoUrls(doc, found?.photos)) {
          if (photosAhead.has(url)) continue;
          const img = new (doc.defaultView?.Image ?? Image)();
          img.decoding = 'async';
          img.referrerPolicy = 'no-referrer';
          img.src = url;
          photosAhead.set(url, img);
        }
      }
    };
    for (let i = 0; i < INFO_AHEAD; i++) void next();
  };
  close.addEventListener('click', (event) => {
    event.stopPropagation();
    teardown();
  });
  doc.addEventListener('keydown', onKey, true);
  doc.body.append(overlay);
  showCard(cards, shown, 'instant');
  // Google is asked while the map loads.
  askAhead();
  close.focus({ preventScroll: true });

  try {
    let style;
    [lib, style] = await Promise.all([loadMapLibre(), loadStyle(themeNow()), loadMapLibreCss(doc)]);
    if (viewer !== record) return;
    const lonLats = state.located.map(({ point: [lat, lon] }) => [lon, lat]);
    const span = boundsOf(lonLats);
    const padding = { ...FIT_PADDING, top: 64, bottom: Math.round(cards.offsetHeight + 40) };
    const single = span[0][0] === span[1][0] && span[0][1] === span[1][1];
    const cameraInit = initialCamera?.center
      ? { center: initialCamera.center, zoom: initialCamera.zoom }
      : single
        ? { center: lonLats[0], zoom: 15 }
        : { bounds: span, fitBoundsOptions: { padding, maxZoom: CLOSE_ZOOM } };
    map = new lib.Map({
      container: host,
      style: structuredClone(style),
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      fadeDuration: 0,
      localIdeographFontFamily: CJK_FONT,
      ...cameraInit,
    });
    map.touchZoomRotate.disableRotation();
    if (single && !initialCamera?.center)
      map.jumpTo({ center: lonLats[0], zoom: 15, padding: { top: 0, left: 0, right: 0, bottom: padding.bottom - 26 } });
    for (const place of state.located) {
      const pin = marker(doc, place, pick);
      pins.push(pin);
      // MapLibre moves the wrapper; the pin keeps its own scale for the place in front.
      const wrap = doc.createElement('div');
      wrap.className = 'place-map-viewer-pin';
      wrap.append(pin);
      new lib.Marker({ element: wrap, anchor: 'bottom' }).setLngLat([place.point[1], place.point[0]]).addTo(map);
    }
    for (const pin of pins) pin.setAttribute('aria-pressed', String(Number(pin.dataset.index) === shown));
    lost.hidden = state.located.some((p) => p.index === shown);
    nearby = attachNearbyPois(map, {
      doc,
      theme: themeNow(),
      mode: 'viewer',
      getProtectedBoxes: () =>
        pinProtectedBoxes(map, [
          ...state.located.map((p) => p.point),
          ...(activePoi ? [[activePoi.lat, activePoi.lon]] : []),
        ]),
      getInsets: () => ({
        top: Math.max(54, placeIn(close).bottom + 6),
        bottom: Math.max(76, overlay.offsetHeight - placeIn(poiBar ?? cards).top + 8),
        left: 10,
        right: 10,
      }),
      onUpdate: ({ selected, stats }) => {
        overlay.dataset.nearbyPois = String(selected.length);
        overlay.dataset.nearbyTier = String(stats.maxTier);
      },
    });
    map.on('movestart', (event) => {
      if (event.originalEvent) movedByHand = true;
    });
    map.on('click', (event) => {
      if (event.originalEvent?.target?.closest?.('.place-map-viewer-pin, .place-map-info-anchor')) return;
      const hit = nearby?.pickAt(event.point);
      if (hit) {
        void showNearbyPoi(hit);
        return;
      }
      hideInfo();
    });
    overlay.dataset.state = 'ready';
    if (initialPoi) {
      void showNearbyPoi(initialPoi);
    } else {
      const front = state.located.find((p) => p.index === shown);
      if (front) void showInfo(front);
    }
  } catch {
    teardown();
  }
}

// ── a still for a chat that cannot hold a live map ─────────────────────────
//
// piscord (the Discord bridge) posts a ```map block as a picture with buttons
// that move it: the next place, zoom, pan, every place (「我想要讓discord 也可以
// 操作…操作地圖」, 2026-11-28). Each press draws a new still here, so Discord's
// map looks like this one: the same colours, pins and card.

/**
 * Draw `places` ({ name, address, point: [lat, lon] | null }, numbered by
 * position) into `host`, which the caller sizes, and resolve once the map has
 * settled. `camera` is null for every place in one frame, `{ place, zoom }` to
 * bring a place to the middle above the card, or `{ center: [lon, lat], zoom }`
 * with that point there; `pan: [x, y]` (CSS px) then moves it. `selected` is the place in front: its
 * card at the foot, its pin standing out. Resolves to the camera drawn, to
 * build the next press on, and a `remove()` that lets the map go.
 */
export async function placeMapStill(host, places, { camera = null, pan = null, selected = 0, theme = 'dark' } = {}) {
  const doc = host.ownerDocument;
  const numbered = places.map((place, index) => ({ ...place, index }));
  const located = numbered.filter((place) => Array.isArray(place.point));
  host.classList.add('place-map-still');
  host.dataset.places = String(places.length);
  const mapHost = doc.createElement('div');
  // Inline: MapLibre's own stylesheet makes its container `position: relative`.
  mapHost.style.cssText = 'position:absolute;inset:0';
  const credit = doc.createElement('span');
  credit.className = 'place-map-credit';
  credit.textContent = 'OpenFreeMap © OpenMapTiles © OpenStreetMap';
  const lost = doc.createElement('span');
  lost.className = 'place-map-lost';
  lost.textContent = '地圖上找不到這個地點';
  lost.hidden = located.some((place) => place.index === selected);
  const cards = placeCards(doc, numbered, () => {});
  numbered.forEach((place, i) => {
    if (!place.point) cards.children[i].dataset.unlocated = 'true';
  });
  showCard(cards, selected, false);
  host.replaceChildren(mapHost, credit, lost, cards);

  const [lib, style] = await Promise.all([loadMapLibre(), loadStyle(theme), loadMapLibreCss(doc)]);
  // The card lies 10px above the foot (app.css .place-map-cards).
  const room = Math.round(cards.offsetHeight + 10);
  const lonLats = located.map(({ point: [lat, lon] }) => [lon, lat]);
  const map = new lib.Map({
    container: mapHost,
    style: structuredClone(style),
    interactive: false,
    attributionControl: false,
    fadeDuration: 0,
    localIdeographFontFamily: CJK_FONT,
    canvasContextAttributes: { preserveDrawingBuffer: true },
    center: lonLats[0] ?? [120.97, 23.6],
    zoom: lonLats.length ? 15 : 6.5,
  });
  try {
    // A camera's centre is the middle of the map the card leaves (half the
    // card's room above the canvas's own middle), so a place there stays in
    // sight as the map zooms about it.
    const lift = Math.round(room / 2);
    const middle = () => [host.clientWidth / 2, host.clientHeight / 2 - lift];
    const lookAt = (center, zoom) => {
      map.jumpTo({ center, zoom });
      map.panBy([0, lift], { duration: 0 });
    };
    const target = camera?.place != null ? located.find((place) => place.index === camera.place) : null;
    if (camera?.center) lookAt(camera.center, camera.zoom);
    else if (target) lookAt([target.point[1], target.point[0]], camera.zoom ?? 15);
    else if (lonLats.length > 1) {
      const span = boundsOf(lonLats);
      const fit = map.cameraForBounds(span, { padding: { ...FIT_PADDING, bottom: Math.round(cards.offsetHeight + CARD_CLEARANCE) }, maxZoom: CLOSE_ZOOM });
      if (fit) map.jumpTo(fit);
    } else if (lonLats.length) lookAt(lonLats[0], 15);
    if (pan) map.panBy(pan, { duration: 0 });
    for (const place of located) {
      const pin = marker(doc, place, () => {});
      pin.tabIndex = -1;
      pin.setAttribute('aria-pressed', String(place.index === selected));
      const wrap = doc.createElement('div');
      wrap.className = 'place-map-viewer-pin';
      wrap.append(pin);
      new lib.Marker({ element: wrap, anchor: 'bottom' }).setLngLat([place.point[1], place.point[0]]).addTo(map);
    }
    const nearby = attachNearbyPois(map, {
      doc,
      theme,
      mode: 'inline',
      getProtectedBoxes: () => pinProtectedBoxes(map, located.map((p) => p.point)),
      getInsets: () => ({ top: 24, bottom: Math.max(24, room + 10), left: 8, right: 8 }),
    });
    await new Promise((done) => {
      const timer = setTimeout(done, DRAW_TIMEOUT_MS);
      map.once('idle', () => {
        clearTimeout(timer);
        done();
      });
    });
    const refreshed = nearby.refresh();
    if (refreshed?.changed) await settled(map, 'idle', 1500);
    const { lng, lat } = map.unproject(middle());
    return {
      camera: { center: [lng, lat], zoom: map.getZoom() },
      remove: () => {
        nearby.dispose();
        map.remove();
      },
    };
  } catch (error) {
    map.remove();
    throw error;
  }
}

/** The card for a ```map block, or null when it names no place. */
export function renderPlaceMap(code, doc = document) {
  const places = parsePlaces(code);
  if (places.length === 0) return null;

  const card = doc.createElement('figure');
  card.className = 'place-map';
  card.dataset.places = String(places.length);
  card.dataset.state = 'waiting';

  const view = doc.createElement('div');
  view.className = 'place-map-view';
  view.setAttribute('role', 'button');
  view.tabIndex = 0;
  view.setAttribute('aria-label', `打開地圖：${places.map((p, i) => `${i + 1}. ${p.name}`).join('、')}`);
  const image = doc.createElement('img');
  image.className = 'place-map-image';
  image.alt = '';
  image.draggable = false;
  const pins = doc.createElement('div');
  pins.className = 'place-map-pins';
  const credit = doc.createElement('span');
  credit.className = 'place-map-credit';
  credit.textContent = 'OpenFreeMap © OpenMapTiles © OpenStreetMap';
  const expand = doc.createElement('span');
  expand.className = 'place-map-expand';
  expand.append(svgIcon(doc, EXPAND_PATH));
  const lost = doc.createElement('span');
  lost.className = 'place-map-lost';
  lost.textContent = '地圖上找不到這個地點';
  lost.hidden = true;
  view.append(image, pins, credit, expand, lost);
  // The map moves where it is (bindMoves); a tap on it (a pin's picks its
  // place), or Enter, opens it full screen, where it is bigger. Tapping a
  // nearby POI on a live inline map opens full screen directly on that POI.
  const open = (event, opts) => {
    event.preventDefault();
    if (card.dataset.state !== 'ready') return;
    event.stopPropagation();
    void openPlaceMapViewer(card, opts);
  };
  view.addEventListener('click', (event) => {
    // A mouse's click after it dragged the map is not a tap.
    if (performance.now() - (states.get(card)?.movedAt ?? -Infinity) < 300) {
      event.preventDefault();
      return;
    }
    const state = states.get(card);
    if (state?.live?.shown && state.live.nearby) {
      const box = view.getBoundingClientRect();
      const scale = box.width / (view.offsetWidth || box.width) || 1;
      const hit = state.live.nearby.pickAt({
        x: (event.clientX - box.left) / scale,
        y: (event.clientY - box.top) / scale,
      });
      if (hit) {
        const c = state.live.map.getCenter();
        open(event, { initialPoi: hit, initialCamera: { center: [c.lng, c.lat], zoom: state.live.map.getZoom() } });
        return;
      }
    }
    open(event);
  });
  view.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') open(event);
  });

  const cards = placeCards(
    doc,
    places,
    (i) => {
      if (card.dataset.state !== 'list' && i !== states.get(card).active) select(card, i);
    },
    (i) => {
      if (card.dataset.state === 'ready') bringIntoSight(card, i);
    },
  );

  card.append(view, cards);
  states.set(card, {
    places,
    view,
    image,
    pins,
    cards,
    lost,
    located: [],
    active: 0,
    // The picture shown: where its pins stand, the camera it was drawn at,
    // and how far a gesture has moved it.
    at: [],
    camera: null,
    shift: NO_SHIFT,
    ownUrl: null,
    live: null,
    gesture: false,
    resting: false,
    movedAt: -Infinity,
    onWheel: null,
  });
  cards.firstElementChild.dataset.active = 'true';
  bindMoves(card);
  whenShown(card, () => void fill(card));
  return card;
}
