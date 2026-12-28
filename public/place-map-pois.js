/**
 * Adaptive nearby facilities (POIs) for PiWeb's OpenFreeMap place maps.
 *
 * OpenFreeMap's `openmaptiles` vector tiles already stream a complete `poi`
 * layer (rail stations/ferries at z12–13; full facilities from z14+) and
 * `aerodrome_label` (z8–14) inside the exact tiles the map already fetches.
 * The dark and positron basemaps simply omit all POI layers.
 *
 * Rather than dumping hundreds of colliding icons or using a rigid zoom cutoff
 * that floods Shinjuku while leaving Hakone bare, this module:
 *   1. Classifies POIs into 5 human-importance tiers (transit → landmarks &
 *      major anchors → lodging & culture → dining & daily needs → nightlife &
 *      specialty shops), discarding micro-noise (bollards, parking, bus stops,
 *      ATMs, toilets, generic offices, statues).
 *   2. Measures the viewport's geographic-normalized local POI density and
 *      shifts the tier unlock thresholds continuously — holding back lower
 *      tiers in hyper-dense city centres while surfacing helpful facilities
 *      earlier in sparse rural areas.
 *   3. Places icons + labels in priority order with exact 2D screen-space
 *      collision avoidance, trying right-of-icon then left-of-icon placement
 *      (like Apple Maps), while preserving protected exclusion zones around
 *      the reply's own numbered pins and map chrome.
 *   4. Renders crisp, high-DPI category-coloured badges via MapLibre WebGL
 *      symbol layers, and supports tapping any POI on the full-screen map to
 *      open PiWeb's Google Maps + Tabelog info card.
 */

export const POI_SOURCE_ID = 'piweb-nearby-pois';
export const POI_LAYER_ID = 'piweb-poi-layer';
export const POI_SELECTED_SOURCE_ID = 'piweb-poi-selected';
export const POI_SELECTED_LAYER_ID = 'piweb-poi-selected-ring';
export const POI_HARVEST_LAYER_ID = 'piweb-poi-harvest';
export const AIRPORT_HARVEST_LAYER_ID = 'piweb-airport-harvest';

/** Reference geographic density (eligible Tier 1–4 POIs per 100k px² at z14). */
const REF_GEO_DENSITY = 140;
/** Zoom-threshold shift bounds from local density (negative = sparse unlocks earlier). */
const MIN_DENSITY_SHIFT = -0.7;
const MAX_DENSITY_SHIFT = 0.85;
/** Effective zoom thresholds at which each importance tier unlocks (for z >= 14). */
const TIER_EFF_ZOOM = {
  1: 11.0,
  2: 13.7,
  3: 14.3,
  4: 15.1,
  5: 16.0,
};
/** Stability bonus within the same tier for POIs already shown on the previous frame. */
const HYSTERESIS_BONUS = 14;
/** Maximum visual width in CJK-character equivalents before ellipsis (keeps every label 1-line). */
const MAX_LABEL_UNITS = 10.5;

/**
 * Category visual styles harmonised with PiWeb's own themes (public/app.css):
 * - Dark: Discord-flavoured muted slate neutrals, soft lavender (--thinking),
 *   forest green (--tool), warm terracotta (claude/terra), and motorway amber
 *   (--star), keeping the reply's blurple (--accent #5865f2) pins distinct.
 * - Light: Japanese minimal washi (#f4f2ed) & aizome (#3f5f6f) with traditional
 *   muted washi tones (藍鉄, 蘇芳, 鳩羽紫, 柿渋, 利休茶, 千歳緑, 茜, 藍鼠).
 */
export const POI_PALETTE = {
  dark: {
    transit: { bg: '#4e78b5', text: '#8cb8f0', rim: 'rgba(242,243,245,0.24)' },
    landmark: { bg: '#b86485', text: '#e6a4be', rim: 'rgba(242,243,245,0.22)' },
    lodging: { bg: '#836ec4', text: '#c4b5fd', rim: 'rgba(242,243,245,0.22)' },
    food: { bg: '#cf7a46', text: '#f0b48c', rim: 'rgba(242,243,245,0.22)' },
    shop: { bg: '#b49242', text: '#e2c77c', rim: 'rgba(242,243,245,0.22)' },
    park: { bg: '#3e8e5c', text: '#86d1a0', rim: 'rgba(242,243,245,0.22)' },
    medical: { bg: '#bd525a', text: '#ec9ba1', rim: 'rgba(242,243,245,0.22)' },
    civic: { bg: '#68788c', text: '#b5c1cf', rim: 'rgba(242,243,245,0.22)' },
    glyph: '#f2f3f5',
    shadow: 'rgba(0,0,0,0.34)',
    halo: '#1e1f22',
  },
  light: {
    transit: { bg: '#3d637d', text: '#2c4d64', rim: '#fbfaf7' },
    landmark: { bg: '#965169', text: '#7a3a52', rim: '#fbfaf7' },
    lodging: { bg: '#6e5c87', text: '#574570', rim: '#fbfaf7' },
    food: { bg: '#b8682e', text: '#914d1b', rim: '#fbfaf7' },
    shop: { bg: '#8f7934', text: '#6e5b1e', rim: '#fbfaf7' },
    park: { bg: '#3d7557', text: '#2b5b41', rim: '#fbfaf7' },
    medical: { bg: '#a83e3e', text: '#8a2d2d', rim: '#fbfaf7' },
    civic: { bg: '#5d6c77', text: '#45525c', rim: '#fbfaf7' },
    glyph: '#fbfaf7',
    shadow: 'rgba(45,43,38,0.22)',
    halo: '#f9f8f4',
  },
};

/** Every icon key and the category group whose palette it uses. */
const ICON_SPECS = [
  { key: 'rail', group: 'transit', shape: 'rounded' },
  { key: 'ferry', group: 'transit', shape: 'rounded' },
  { key: 'bus', group: 'transit', shape: 'rounded' },
  { key: 'airport', group: 'transit', shape: 'rounded' },
  { key: 'museum', group: 'landmark', shape: 'circle' },
  { key: 'attraction', group: 'landmark', shape: 'circle' },
  { key: 'worship', group: 'landmark', shape: 'circle' },
  { key: 'hotel', group: 'lodging', shape: 'circle' },
  { key: 'restaurant', group: 'food', shape: 'circle' },
  { key: 'cafe', group: 'food', shape: 'circle' },
  { key: 'fast_food', group: 'food', shape: 'circle' },
  { key: 'bar', group: 'food', shape: 'circle' },
  { key: 'mall', group: 'shop', shape: 'circle' },
  { key: 'market', group: 'shop', shape: 'circle' },
  { key: 'park', group: 'park', shape: 'circle' },
  { key: 'medical', group: 'medical', shape: 'circle' },
  { key: 'civic', group: 'civic', shape: 'circle' },
];

const CJK_CHAR = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const KANA_OR_JP = /[\u3040-\u30ff]/;

/** Clean a raw name string; strip Wikipedia disambiguation suffixes like ` (京都府)`. */
function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').replace(/\s*[（(][^）)]{1,14}[）)]$/, '').trim();
}

/** Pick the best human-readable display name (Traditional Chinese when tagged, else local name). */
export function pickPoiDisplayName(props) {
  const zhHant = cleanName(props['name:zh-Hant']);
  const local = cleanName(props.name);
  const latin = cleanName(props['name:latin'] ?? props['name:en']);
  return zhHant || local || latin || '';
}

/** Truncate long POI labels by visual width so every map label stays crisp on a single line. */
export function truncateLabel(text, maxUnits = MAX_LABEL_UNITS) {
  const chars = [...String(text ?? '')];
  let units = 0;
  for (let i = 0; i < chars.length; i++) {
    const u = CJK_CHAR.test(chars[i]) ? 1.0 : /[A-ZMW@#%&]/.test(chars[i]) ? 0.68 : 0.56;
    if (units + u > maxUnits) {
      return `${chars.slice(0, Math.max(1, i - 1)).join('').trimEnd()}…`;
    }
    units += u;
  }
  return String(text ?? '');
}

/**
 * Estimate a single-line map label's CSS pixel width (at 11.8px font) without
 * touching layout, so 2D collision culling stays pure and fast.
 */
export function estimateLabelWidth(text) {
  let width = 0;
  for (const ch of String(text ?? '')) {
    width += CJK_CHAR.test(ch) ? 12.2 : /[A-ZMW@#%&]/.test(ch) ? 8.0 : 6.6;
  }
  return Math.max(20, Math.min(144, Math.ceil(width)));
}

/**
 * Multilingual prominence bonus: in OpenStreetMap, major transit hubs, famous
 * attractions, large hotels, malls and well-known eateries carry translated
 * `name:en` / `name:zh-Hant` / `name:zh` tags while minor alley shops do not.
 */
function prominenceBonus(props) {
  let bonus = 0;
  if (typeof props['name:zh-Hant'] === 'string' && props['name:zh-Hant'].trim()) bonus += 24;
  else if (typeof props['name:zh'] === 'string' && props['name:zh'].trim()) bonus += 16;
  if (typeof props['name:en'] === 'string' && props['name:en'].trim()) bonus += 22;
  const rank = Number(props.rank);
  if (Number.isFinite(rank) && rank > 0) {
    // OpenMapTiles rank is a small positive integer per cell (lower = better).
    bonus += Math.max(0, 14 - Math.min(rank, 56) * 0.25);
  }
  if (props.indoor === 1 || props.indoor === true) bonus -= 18;
  return bonus;
}

/**
 * Classify an OpenMapTiles `poi` or `aerodrome_label` feature's properties
 * into a semantic tier (1–5), icon, category group, kind label and priority
 * score — or `null` if it is noise that should not clutter the map.
 */
export function classifyPoi(props, sourceLayer = 'poi') {
  if (!props || typeof props !== 'object') return null;
  const displayName = pickPoiDisplayName(props);
  if (!displayName) return null;
  const rawName = (typeof props.name === 'string' && props.name.trim()) || displayName;

  if (sourceLayer === 'aerodrome_label') {
    const cls = String(props.class ?? '');
    const hasIata = typeof props.iata === 'string' && props.iata.trim().length >= 3;
    if (!hasIata && cls !== 'international' && cls !== 'regional' && cls !== 'public') return null;
    return {
      tier: 1,
      group: 'transit',
      icon: 'airport',
      kindLabel: '機場',
      displayName,
      rawName,
      label: truncateLabel(displayName),
      score: 180 + (hasIata ? 40 : 0) + prominenceBonus(props),
      dedupeMeters: 600,
      minZoomHard: 9.0,
    };
  }

  const cls = String(props.class ?? '');
  const sub = String(props.subclass ?? '');
  const hasIntl = Boolean(
    (typeof props['name:en'] === 'string' && props['name:en'].trim()) ||
      (typeof props['name:zh-Hant'] === 'string' && props['name:zh-Hant'].trim()),
  );
  const rank = Number(props.rank);
  const baseBonus = prominenceBonus(props);

  // ── Tier 1: Rail / Metro stations, ferry terminals, major bus stations ──
  if (cls === 'railway') {
    if (sub === 'station' || !sub) {
      return makePoi(1, 'transit', 'rail', '鐵路車站', displayName, rawName, 145 + baseBonus, 380, 11.5);
    }
    if (sub === 'subway') {
      return makePoi(1, 'transit', 'rail', '地鐵站', displayName, rawName, 130 + baseBonus, 260, 11.5);
    }
    if (sub === 'halt' || sub === 'tram_stop' || sub === 'light_rail') {
      return makePoi(1, 'transit', 'rail', '車站', displayName, rawName, 108 + baseBonus, 200, 12.2);
    }
    return null;
  }
  if (cls === 'ferry_terminal') {
    return makePoi(1, 'transit', 'ferry', '渡輪碼頭', displayName, rawName, 118 + baseBonus, 200, 12.0);
  }
  if (cls === 'bus' && sub === 'bus_station') {
    return makePoi(1, 'transit', 'bus', '轉運站', displayName, rawName, 105 + baseBonus, 180, 12.8);
  }

  // ── Tier 2: Major landmarks, museums, malls, universities, hospitals, big parks ──
  if (cls === 'museum') {
    return makePoi(2, 'landmark', 'museum', '博物館', displayName, rawName, 110 + baseBonus, 90);
  }
  if (cls === 'theme_park' || cls === 'zoo' || cls === 'aquarium') {
    const kindLabel = cls === 'zoo' ? '動物園' : cls === 'aquarium' ? '水族館' : '主題樂園';
    return makePoi(2, 'landmark', 'attraction', kindLabel, displayName, rawName, 115 + baseBonus, 120);
  }
  if (cls === 'castle' || cls === 'monument' || cls === 'stadium') {
    const kindLabel = cls === 'castle' ? '古蹟城堡' : cls === 'stadium' ? '體育場館' : '歷史地標';
    return makePoi(2, 'landmark', 'museum', kindLabel, displayName, rawName, 96 + baseBonus, 90);
  }
  if (cls === 'attraction' && (sub === 'attraction' || sub === 'viewpoint' || !sub)) {
    return makePoi(
      2,
      'landmark',
      'attraction',
      sub === 'viewpoint' ? '觀景台' : '旅遊景點',
      displayName,
      rawName,
      (sub === 'viewpoint' ? 92 : 95) + baseBonus,
      80,
    );
  }
  if ((cls === 'shop' && sub === 'mall') || (cls === 'grocery' && sub === 'department_store')) {
    return makePoi(
      2,
      'shop',
      'mall',
      sub === 'department_store' ? '百貨公司' : '購物中心',
      displayName,
      rawName,
      100 + baseBonus,
      100,
    );
  }
  if (cls === 'college' && sub === 'university') {
    return makePoi(2, 'civic', 'civic', '大學', displayName, rawName, 88 + baseBonus, 140);
  }
  if (cls === 'hospital' && sub === 'hospital') {
    // Major international/general hospitals appear in Tier 2; small local clinics
    // tagged as hospital in OSM wait until Tier 3 behind museums and hotels.
    const major = hasIntl || /総合病院|大學醫院|大学病院|醫學中心|醫院|醫療中心|Hospital|Medical Center/i.test(displayName);
    return makePoi(major ? 2 : 3, 'medical', 'medical', '醫院', displayName, rawName, (major ? 86 : 62) + baseBonus, 100);
  }
  if (cls === 'park') {
    // Major named parks belong in Tier 2; small neighbourhood parks/playgrounds
    // wait for Tier 4 so museums, landmarks and hotels win mid-zoom space.
    const major = hasIntl || /公園$/.test(displayName) && (Number.isFinite(rank) && rank <= 2);
    return makePoi(major ? 2 : 4, 'park', 'park', '公園', displayName, rawName, (major ? 80 : 54) + baseBonus, 110);
  }

  // ── Tier 3: Hotels / lodging, shrines & temples, supermarkets, culture venues ──
  if (cls === 'lodging') {
    if (sub === 'hotel' || sub === 'ryokan' || sub === 'resort' || !sub) {
      return makePoi(3, 'lodging', 'hotel', '飯店住宿', displayName, rawName, 102 + baseBonus, 70);
    }
    if (sub === 'hostel' || sub === 'guest_house' || sub === 'motel' || sub === 'chalet') {
      return makePoi(3, 'lodging', 'hotel', '旅宿', displayName, rawName, 88 + baseBonus, 65);
    }
    return null;
  }
  if (cls === 'place_of_worship') {
    const kindLabel =
      sub === 'shinto' ? '神社' : sub === 'buddhist' ? '寺院' : sub === 'christian' ? '教堂' : '寺廟';
    return makePoi(3, 'landmark', 'worship', kindLabel, displayName, rawName, 82 + baseBonus, 85);
  }
  if (cls === 'theatre' || cls === 'cinema') {
    return makePoi(3, 'landmark', 'attraction', cls === 'cinema' ? '電影院' : '劇院', displayName, rawName, 80 + baseBonus, 70);
  }
  if (cls === 'art_gallery' && (sub === 'gallery' || sub === 'arts_centre')) {
    return makePoi(3, 'landmark', 'museum', '美術館・藝廊', displayName, rawName, 78 + baseBonus, 70);
  }
  if (cls === 'grocery' && (sub === 'supermarket' || sub === 'marketplace')) {
    return makePoi(3, 'shop', 'market', sub === 'marketplace' ? '市場' : '超市', displayName, rawName, 78 + baseBonus, 70);
  }
  if (cls === 'library' && sub === 'library') {
    return makePoi(3, 'civic', 'civic', '圖書館', displayName, rawName, 74 + baseBonus, 70);
  }

  // ── Tier 4: Restaurants, cafes, fast food, bakeries, convenience, pharmacies ──
  if (cls === 'restaurant') {
    return makePoi(4, 'food', 'restaurant', '餐廳', displayName, rawName, 86 + baseBonus, 45);
  }
  if (cls === 'cafe') {
    return makePoi(4, 'food', 'cafe', '咖啡廳', displayName, rawName, 82 + baseBonus, 45);
  }
  if (cls === 'fast_food') {
    return makePoi(4, 'food', 'fast_food', sub === 'food_court' ? '美食街' : '餐飲速食', displayName, rawName, 76 + baseBonus, 45);
  }
  if (cls === 'bakery' || cls === 'ice_cream') {
    return makePoi(4, 'food', 'cafe', cls === 'bakery' ? '烘焙麵包' : '甜點冰品', displayName, rawName, 72 + baseBonus, 45);
  }
  if (cls === 'shop' && sub === 'convenience') {
    return makePoi(4, 'shop', 'market', '便利商店', displayName, rawName, 68 + baseBonus, 40);
  }
  if (cls === 'pharmacy') {
    return makePoi(4, 'medical', 'medical', '藥局・藥妝', displayName, rawName, 66 + baseBonus, 45);
  }
  if (cls === 'post' && sub === 'post_office') {
    return makePoi(4, 'civic', 'civic', '郵局', displayName, rawName, 64 + baseBonus, 50);
  }

  // ── Tier 5: Bars / izakaya, specialty shops, bookstores, clinics, banks ──
  if (cls === 'bar' || cls === 'beer') {
    return makePoi(5, 'food', 'bar', cls === 'beer' ? '居酒屋・酒館' : '酒吧', displayName, rawName, 72 + baseBonus, 40);
  }
  if (cls === 'clothing_store') {
    return makePoi(5, 'shop', 'mall', '服飾商店', displayName, rawName, 62 + baseBonus, 40);
  }
  if (cls === 'library' && sub === 'books') {
    return makePoi(5, 'shop', 'mall', '書店', displayName, rawName, 66 + baseBonus, 45);
  }
  if (cls === 'shop' && (sub === 'gift' || sub === 'confectionery' || sub === 'chemist')) {
    const kindLabel = sub === 'gift' ? '伴手禮店' : sub === 'confectionery' ? '甜點伴手禮' : '藥妝店';
    return makePoi(5, 'shop', 'mall', kindLabel, displayName, rawName, 64 + baseBonus, 40);
  }
  if (cls === 'grocery' && sub === 'deli') {
    return makePoi(5, 'food', 'fast_food', '熟食店', displayName, rawName, 58 + baseBonus, 40);
  }
  if (cls === 'alcohol_shop') {
    return makePoi(5, 'shop', 'mall', '酒類專賣', displayName, rawName, 56 + baseBonus, 40);
  }
  if (cls === 'garden') {
    return makePoi(5, 'park', 'park', '庭園', displayName, rawName, 60 + baseBonus, 60);
  }
  if (cls === 'hospital' && sub === 'clinic') {
    return makePoi(5, 'medical', 'medical', '診所', displayName, rawName, 54 + baseBonus, 45);
  }
  if (cls === 'bank') {
    return makePoi(5, 'civic', 'civic', '銀行', displayName, rawName, 52 + baseBonus, 45);
  }

  return null;
}

function makePoi(tier, group, icon, kindLabel, displayName, rawName, score, dedupeMeters, minZoomHard = 14.0) {
  return {
    tier,
    group,
    icon,
    kindLabel,
    displayName,
    rawName,
    label: truncateLabel(displayName),
    score,
    dedupeMeters,
    minZoomHard,
  };
}

/** Approximate equirectangular distance in metres (fast, plenty accurate at < 2 km). */
function approxMeters(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * 111_320;
  const dLon = (lon2 - lon1) * 111_320 * Math.cos(((lat1 + lat2) * Math.PI) / 360);
  return Math.hypot(dLat, dLon);
}

/** Deterministic tie-breaker hash from POI identity so labels stay steady while panning. */
function stableHash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0xffffffff;
}

/** Normalized deduplication key: same place across multi-line stations or tile seams. */
function dedupeKey(poi) {
  const norm = poi.displayName
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s・\-_]/g, '')
    .replace(/(?:車站|駅|station|站)$/u, '');
  return `${poi.group}:${norm}`;
}

/** Deduplicate same-name POIs within `dedupeMeters`, keeping the highest-scored instance. */
export function deduplicatePois(candidates) {
  const ordered = [...candidates].sort((a, b) => a.tier - b.tier || b.score - a.score);
  const buckets = new Map();
  const kept = [];
  for (const item of ordered) {
    const key = dedupeKey(item);
    const list = buckets.get(key);
    let duplicate = false;
    if (list) {
      for (const prev of list) {
        const limit = Math.max(prev.dedupeMeters ?? 60, item.dedupeMeters ?? 60);
        if (approxMeters(prev.lat, prev.lon, item.lat, item.lon) <= limit) {
          duplicate = true;
          break;
        }
      }
    }
    if (duplicate) continue;
    if (list) list.push(item);
    else buckets.set(key, [item]);
    kept.push(item);
  }
  return kept;
}

/**
 * Compute adaptive visibility threshold (`maxTier`) and spacing from zoom +
 * local geographic POI density.
 *
 * `densityGeo` is eligible Tier 1–4 POIs per 100,000 CSS px² normalized to z14
 * (so panning from Shinjuku into a quiet park smoothly adapts without sudden
 * feedback jumps during zooming).
 */
export function computeAdaptiveThresholds(zoom, densityGeo, { denseCount = 0 } = {}) {
  if (zoom < 11.5) {
    return { maxTier: zoom >= 9.0 ? 1 : 0, airportsOnly: true, densityShift: 0, effectiveZoom: zoom };
  }
  if (zoom < 14.0) {
    return { maxTier: 1, airportsOnly: false, densityShift: 0, effectiveZoom: zoom };
  }
  const shiftRaw = Math.log2(Math.max(densityGeo, 1) / REF_GEO_DENSITY) * 0.3;
  const densityShift = Math.max(MIN_DENSITY_SHIFT, Math.min(MAX_DENSITY_SHIFT, shiftRaw));
  const effectiveZoom = zoom - densityShift;
  let maxTier = 1;
  if (effectiveZoom >= TIER_EFF_ZOOM[2]) maxTier = 2;
  if (effectiveZoom >= TIER_EFF_ZOOM[3]) maxTier = 3;
  if (effectiveZoom >= TIER_EFF_ZOOM[4]) maxTier = 4;
  if (effectiveZoom >= TIER_EFF_ZOOM[5]) maxTier = 5;
  // Truly sparse viewport (<= 14 total POIs on screen at z14+): allow dining so
  // rural/mountain spots still show helpful facilities rather than looking empty.
  if (denseCount > 0 && denseCount <= 14 && zoom >= 14.3 && maxTier < 4) {
    maxTier = 4;
  }
  return { maxTier, airportsOnly: false, densityShift, effectiveZoom };
}

/** Two axis-aligned boxes overlap. */
function overlaps(a, b) {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
}

/**
 * Adaptive POI selection and 2D screen-space placement.
 *
 * Each candidate in `candidates` has:
 *   `{ id, lat, lon, x, y, tier, group, icon, kindLabel, displayName, rawName, label, score, dedupeMeters, minZoomHard }`
 *
 * Returns `{ selected, stats }` where each selected item gains:
 *   `anchor` (`'left'` = label right of icon, `'right'` = label left of icon),
 *   `box` (`{ x1, y1, x2, y2 }` in CSS px).
 */
export function selectAdaptivePois(
  candidates,
  {
    zoom,
    width,
    height,
    insets = { top: 44, bottom: 84, left: 10, right: 10 },
    protectedBoxes = [],
    previouslyShownIds = null,
    mode = 'viewer',
  },
) {
  const usableW = Math.max(120, width - insets.left - insets.right);
  const usableH = Math.max(100, height - insets.top - insets.bottom);
  const usableArea = usableW * usableH;

  const minX = insets.left;
  const maxX = width - insets.right;
  const minY = insets.top;
  const maxY = height - insets.bottom;

  // Keep candidates whose icon falls inside the usable viewport.
  const visible = [];
  for (const c of candidates) {
    if (c.x < minX + 10 || c.x > maxX - 10 || c.y < minY + 10 || c.y > maxY - 10) continue;
    visible.push(c);
  }
  const unique = deduplicatePois(visible);

  // Measure local density of Tier 1–4 POIs normalized to z14 ground scale.
  const tier14Count = unique.filter((p) => p.tier <= 4).length;
  const screenDensity = (tier14Count / Math.max(usableArea, 10_000)) * 100_000;
  const scaleFactor = zoom >= 14 ? 4 ** (zoom - 14) : 1;
  const densityGeo = screenDensity * scaleFactor;
  const policy = computeAdaptiveThresholds(zoom, densityGeo, { denseCount: tier14Count });

  if (policy.maxTier === 0) {
    return { selected: [], stats: { ...policy, densityGeo, candidates: unique.length, budget: 0 } };
  }

  // Filter by adaptive tier + hard zoom floor.
  const eligible = unique.filter((p) => {
    if (policy.airportsOnly) return p.icon === 'airport' && zoom >= p.minZoomHard;
    if (p.tier > policy.maxTier) return false;
    if (p.tier === 1 && zoom < p.minZoomHard) return false;
    return true;
  });

  // Sort strictly by importance tier, then score (+ hysteresis for stability).
  eligible.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const sa = a.score + (previouslyShownIds?.has(a.id) ? HYSTERESIS_BONUS : 0);
    const sb = b.score + (previouslyShownIds?.has(b.id) ? HYSTERESIS_BONUS : 0);
    if (Math.abs(sb - sa) > 0.01) return sb - sa;
    return stableHash(a.id) - stableHash(b.id);
  });

  // Adaptive max count scaled to usable screen area and map mode.
  const areaUnits = usableArea / 100_000; // ~2.7 on 390×844 phone, ~0.7 on inline card
  const zoomBonus = zoom >= 16 ? 1.2 : zoom >= 15 ? 1.05 : zoom >= 14 ? 0.92 : 0.72;
  const rawBudget =
    mode === 'inline'
      ? Math.round(6 + areaUnits * 7.5 * zoomBonus)
      : Math.round(9 + areaUnits * 7.2 * zoomBonus);
  const budget =
    mode === 'inline'
      ? Math.max(5, Math.min(14, rawBudget))
      : Math.max(10, Math.min(48, rawBudget));

  // Adaptive breathing room: roomier at wide/mid zoom, slightly snugger at street level.
  const padX = mode === 'inline' ? 10 : zoom >= 16.5 ? 7 : zoom >= 15 ? 9 : 11;
  const padY = mode === 'inline' ? 8 : zoom >= 16.5 ? 6 : zoom >= 15 ? 8 : 10;
  const iconHalf = mode === 'inline' ? 9 : 10;
  const labelGap = 4;
  const boxHalfH = 11;

  const occupied = [...protectedBoxes];
  const selected = [];

  for (const poi of eligible) {
    if (selected.length >= budget) break;
    const labelW = estimateLabelWidth(poi.label);

    // Try label on the RIGHT of icon (`anchor: 'left'`), then LEFT (`anchor: 'right'`).
    const candidatesPlacement = [
      {
        anchor: 'left',
        box: {
          x1: poi.x - iconHalf - padX / 2,
          y1: poi.y - boxHalfH - padY / 2,
          x2: poi.x + iconHalf + labelGap + labelW + padX / 2,
          y2: poi.y + boxHalfH + padY / 2,
        },
        inner: {
          x1: poi.x - iconHalf,
          x2: poi.x + iconHalf + labelGap + labelW,
        },
      },
      {
        anchor: 'right',
        box: {
          x1: poi.x - iconHalf - labelGap - labelW - padX / 2,
          y1: poi.y - boxHalfH - padY / 2,
          x2: poi.x + iconHalf + padX / 2,
          y2: poi.y + boxHalfH + padY / 2,
        },
        inner: {
          x1: poi.x - iconHalf - labelGap - labelW,
          x2: poi.x + iconHalf,
        },
      },
    ];

    for (const attempt of candidatesPlacement) {
      if (attempt.inner.x1 < minX || attempt.inner.x2 > maxX) continue;
      if (poi.y - boxHalfH < minY || poi.y + boxHalfH > maxY) continue;
      if (occupied.some((other) => overlaps(attempt.box, other))) continue;
      occupied.push(attempt.box);
      selected.push({ ...poi, anchor: attempt.anchor, box: attempt.box });
      break;
    }
  }

  return {
    selected,
    stats: {
      ...policy,
      densityGeo: Math.round(densityGeo * 10) / 10,
      candidates: unique.length,
      eligible: eligible.length,
      shown: selected.length,
      budget,
    },
  };
}

/**
 * Append lightweight invisible harvester layers to an OpenFreeMap style so
 * MapLibre retains `poi` and `aerodrome_label` vector features from the tiles
 * it already downloads (MapLibre drops unreferenced source-layers during parse).
 */
export function ensurePoiHarvesterLayers(style) {
  if (!style?.sources?.openmaptiles) return style;
  const layers = (style.layers ??= []);
  if (!layers.some((l) => l.id === POI_HARVEST_LAYER_ID)) {
    layers.push({
      id: POI_HARVEST_LAYER_ID,
      type: 'circle',
      source: 'openmaptiles',
      'source-layer': 'poi',
      minzoom: 11,
      filter: ['any', ['has', 'name'], ['has', 'name:zh-Hant'], ['has', 'name:latin']],
      paint: { 'circle-radius': 0.5, 'circle-opacity': 0 },
    });
  }
  if (!layers.some((l) => l.id === AIRPORT_HARVEST_LAYER_ID)) {
    layers.push({
      id: AIRPORT_HARVEST_LAYER_ID,
      type: 'circle',
      source: 'openmaptiles',
      'source-layer': 'aerodrome_label',
      minzoom: 8,
      filter: ['any', ['has', 'name'], ['has', 'name:zh-Hant'], ['has', 'name:latin']],
      paint: { 'circle-radius': 0.5, 'circle-opacity': 0 },
    });
  }
  return style;
}

// ── crisp Apple-Maps-style Canvas icons ────────────────────────────────────

function drawGlyph(ctx, key, glyphColor = '#ffffff') {
  ctx.save();
  ctx.fillStyle = glyphColor;
  ctx.strokeStyle = glyphColor;
  ctx.lineWidth = 1.65;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  switch (key) {
    case 'rail': {
      // Train front: rounded body + windshield + headlights + rail legs.
      roundRect(ctx, -4.5, -5.2, 9, 9.2, 2.2);
      ctx.fill();
      ctx.fillStyle = 'rgba(0,0,0,0.28)';
      roundRect(ctx, -3.1, -3.8, 6.2, 3.6, 1);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(-2.1, 1.8, 0.9, 0, Math.PI * 2);
      ctx.arc(2.1, 1.8, 0.9, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-2.5, 4.2);
      ctx.lineTo(-4.1, 6.1);
      ctx.moveTo(2.5, 4.2);
      ctx.lineTo(4.1, 6.1);
      ctx.stroke();
      break;
    }
    case 'airport': {
      // Classic top-down airplane silhouette.
      ctx.beginPath();
      ctx.moveTo(0, -6);
      ctx.lineTo(1.4, -1.6);
      ctx.lineTo(6, 0.8);
      ctx.lineTo(6, 2.2);
      ctx.lineTo(1.4, 1.2);
      ctx.lineTo(1.1, 4.4);
      ctx.lineTo(3, 5.5);
      ctx.lineTo(3, 6.3);
      ctx.lineTo(0, 5.4);
      ctx.lineTo(-3, 6.3);
      ctx.lineTo(-3, 5.5);
      ctx.lineTo(-1.1, 4.4);
      ctx.lineTo(-1.4, 1.2);
      ctx.lineTo(-6, 2.2);
      ctx.lineTo(-6, 0.8);
      ctx.lineTo(-1.4, -1.6);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'ferry': {
      // Boat cabin + hull + wave.
      roundRect(ctx, -3.2, -4.8, 6.4, 3.6, 1);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-5.5, -0.5);
      ctx.lineTo(5.5, -0.5);
      ctx.lineTo(3.8, 3.2);
      ctx.lineTo(-3.8, 3.2);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(-5.2, 5.2);
      ctx.quadraticCurveTo(-2.5, 4, 0, 5.2);
      ctx.quadraticCurveTo(2.5, 6.4, 5.2, 5.2);
      ctx.stroke();
      break;
    }
    case 'bus': {
      roundRect(ctx, -4.6, -4.8, 9.2, 8.6, 1.8);
      ctx.fill();
      ctx.fillStyle = 'rgba(0,0,0,0.28)';
      roundRect(ctx, -3.3, -3.5, 6.6, 3.5, 0.8);
      ctx.fill();
      ctx.fillStyle = glyphColor;
      ctx.fillRect(-3.6, 3.6, 1.8, 1.8);
      ctx.fillRect(1.8, 3.6, 1.8, 1.8);
      break;
    }
    case 'hotel': {
      // Bed frame + pillow + mattress.
      ctx.beginPath();
      ctx.moveTo(-5.6, -3.5);
      ctx.lineTo(-5.6, 4.8);
      ctx.moveTo(5.6, 0.2);
      ctx.lineTo(5.6, 4.8);
      ctx.moveTo(-5.6, 2.5);
      ctx.lineTo(5.6, 2.5);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(-2.8, -0.8, 1.5, 0, Math.PI * 2);
      ctx.fill();
      roundRect(ctx, -0.6, -2.0, 6.2, 3.8, 1.4);
      ctx.fill();
      break;
    }
    case 'museum': {
      // Classical pediment + 3 pillars + base.
      ctx.beginPath();
      ctx.moveTo(0, -5.6);
      ctx.lineTo(5.6, -2.2);
      ctx.lineTo(-5.6, -2.2);
      ctx.closePath();
      ctx.fill();
      ctx.fillRect(-4.2, -1.4, 1.6, 4.8);
      ctx.fillRect(-0.8, -1.4, 1.6, 4.8);
      ctx.fillRect(2.6, -1.4, 1.6, 4.8);
      ctx.fillRect(-5.6, 3.8, 11.2, 1.5);
      break;
    }
    case 'attraction': {
      // 5-point landmark star.
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? 5.6 : 2.5;
        const a = (i * Math.PI) / 5 - Math.PI / 2;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'worship': {
      // Torii / shrine arch.
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(-5.6, -4.2);
      ctx.quadraticCurveTo(0, -3.2, 5.6, -4.2);
      ctx.moveTo(-4.4, -1.4);
      ctx.lineTo(4.4, -1.4);
      ctx.moveTo(-3.0, -3.6);
      ctx.lineTo(-3.0, 5.0);
      ctx.moveTo(3.0, -3.6);
      ctx.lineTo(3.0, 5.0);
      ctx.stroke();
      break;
    }
    case 'restaurant': {
      // Fork (left) + knife (right).
      ctx.lineWidth = 1.45;
      ctx.beginPath();
      ctx.moveTo(-2.8, -5.0);
      ctx.lineTo(-2.8, 5.2);
      ctx.moveTo(-4.6, -5.0);
      ctx.lineTo(-4.6, -1.4);
      ctx.quadraticCurveTo(-4.6, 0.2, -2.8, 0.2);
      ctx.moveTo(-1.0, -5.0);
      ctx.lineTo(-1.0, -1.4);
      ctx.quadraticCurveTo(-1.0, 0.2, -2.8, 0.2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(2.4, -5.0);
      ctx.quadraticCurveTo(4.8, -3.8, 4.4, 0.8);
      ctx.lineTo(2.4, 0.8);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(3.0, 0.4);
      ctx.lineTo(3.0, 5.2);
      ctx.stroke();
      break;
    }
    case 'cafe': {
      // Coffee cup + handle + saucer.
      roundRect(ctx, -4.4, -3.2, 6.8, 6.0, 1.8);
      ctx.fill();
      ctx.lineWidth = 1.45;
      ctx.beginPath();
      ctx.arc(2.6, -0.4, 2.0, -Math.PI / 2, Math.PI / 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-5.0, 4.4);
      ctx.lineTo(4.0, 4.4);
      ctx.stroke();
      break;
    }
    case 'fast_food': {
      // Bowl / burger silhouette.
      ctx.beginPath();
      ctx.arc(0, -1.0, 4.8, Math.PI, 0);
      ctx.closePath();
      ctx.fill();
      ctx.fillRect(-5.0, 0.3, 10.0, 1.5);
      roundRect(ctx, -4.6, 2.7, 9.2, 2.0, 1);
      ctx.fill();
      break;
    }
    case 'bar': {
      // Cocktail glass silhouette.
      ctx.beginPath();
      ctx.moveTo(-4.8, -4.5);
      ctx.lineTo(4.8, -4.5);
      ctx.lineTo(0, 0.8);
      ctx.closePath();
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, 0.4);
      ctx.lineTo(0, 4.8);
      ctx.moveTo(-2.8, 4.8);
      ctx.lineTo(2.8, 4.8);
      ctx.stroke();
      break;
    }
    case 'mall': {
      // Shopping bag.
      roundRect(ctx, -4.6, -1.8, 9.2, 7.0, 1.4);
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(0, -2.0, 2.4, Math.PI, 0);
      ctx.stroke();
      break;
    }
    case 'market': {
      // Shopping cart.
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(-5.4, -4.2);
      ctx.lineTo(-3.6, -4.2);
      ctx.lineTo(-2.2, 1.8);
      ctx.lineTo(4.2, 1.8);
      ctx.lineTo(5.2, -2.4);
      ctx.lineTo(-3.1, -2.4);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(-1.8, 4.4, 1.15, 0, Math.PI * 2);
      ctx.arc(3.4, 4.4, 1.15, 0, Math.PI * 2);
      ctx.fill();
      break;
    }
    case 'park': {
      // Deciduous tree crown + trunk.
      ctx.beginPath();
      ctx.arc(0, -1.8, 4.1, 0, Math.PI * 2);
      ctx.arc(-2.5, 0.3, 2.6, 0, Math.PI * 2);
      ctx.arc(2.5, 0.3, 2.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillRect(-1.0, 1.8, 2.0, 3.8);
      break;
    }
    case 'medical': {
      // Bold medical cross.
      roundRect(ctx, -1.7, -4.8, 3.4, 9.6, 0.8);
      ctx.fill();
      roundRect(ctx, -4.8, -1.7, 9.6, 3.4, 0.8);
      ctx.fill();
      break;
    }
    default: {
      // Open book / civic badge.
      roundRect(ctx, -4.6, -3.6, 4.0, 7.4, 0.8);
      ctx.fill();
      roundRect(ctx, 0.6, -3.6, 4.0, 7.4, 0.8);
      ctx.fill();
      break;
    }
  }
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function makeBadgeImage(doc, spec, palette, ratio) {
  const cssSize = 22;
  const px = Math.round(cssSize * ratio);
  const canvas = doc.createElement('canvas');
  canvas.width = px;
  canvas.height = px;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.scale(ratio, ratio);
  const cx = cssSize / 2;
  const cy = cssSize / 2;
  const tone = palette[spec.group];

  // Subtle ground shadow so badges pop cleanly over roads and parks.
  ctx.save();
  ctx.shadowColor = palette.shadow ?? 'rgba(0,0,0,0.34)';
  ctx.shadowBlur = 2.4;
  ctx.shadowOffsetY = 0.8;
  ctx.fillStyle = tone.bg;
  if (spec.shape === 'rounded') {
    roundRect(ctx, 1.5, 1.5, cssSize - 3, cssSize - 3, 5.2);
  } else {
    ctx.beginPath();
    ctx.arc(cx, cy, cx - 1.5, 0, Math.PI * 2);
  }
  ctx.fill();
  ctx.restore();

  // Crisp contrasting rim.
  ctx.strokeStyle = tone.rim;
  ctx.lineWidth = 1.25;
  if (spec.shape === 'rounded') {
    roundRect(ctx, 1.5, 1.5, cssSize - 3, cssSize - 3, 5.2);
  } else {
    ctx.beginPath();
    ctx.arc(cx, cy, cx - 1.5, 0, Math.PI * 2);
  }
  ctx.stroke();

  // Centred theme-matched category icon glyph.
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(0.86, 0.86);
  drawGlyph(ctx, spec.key, palette.glyph ?? '#ffffff');
  ctx.restore();

  return ctx.getImageData(0, 0, px, px);
}

/** Register crisp themed POI badge icons on `map`. */
export function registerPoiIcons(map, doc, theme) {
  const ratio = Math.min(3, Math.max(2, Math.round(globalThis.devicePixelRatio || 2)));
  const palette = POI_PALETTE[theme] ?? POI_PALETTE.dark;
  for (const spec of ICON_SPECS) {
    const id = `piweb-poi-${spec.key}`;
    if (map.hasImage(id)) continue;
    const img = makeBadgeImage(doc, spec, palette, ratio);
    if (img) map.addImage(id, img, { pixelRatio: ratio });
  }
}

// ── MapLibre integration & interactive querying ────────────────────────────

const EMPTY_FC = { type: 'FeatureCollection', features: [] };

/** Extract Point [lon, lat] from a GeoJSON Feature geometry. */
function pointOf(geometry) {
  if (!geometry) return null;
  if (geometry.type === 'Point') return geometry.coordinates;
  if (geometry.type === 'MultiPoint' && geometry.coordinates?.[0]) return geometry.coordinates[0];
  return null;
}

/** Build the `/api/place-info` query string for a tapped nearby POI. */
export function poiLookupQuery(poi, areaName = '') {
  let name = poi.rawName || poi.displayName;
  // OpenStreetMap Japanese rail stations omit `駅` (e.g. `海老名`): appending it
  // lets Google Maps match the station instead of the surrounding city.
  if (
    poi.icon === 'rail' &&
    !/[駅站]$|station$/i.test(name) &&
    (KANA_OR_JP.test(name) || /[市区町村都府県]$/.test(areaName))
  ) {
    name = `${name}駅`;
  }
  return {
    name,
    address: areaName || '',
    point: [poi.lat, poi.lon],
  };
}

/** Clean minimalist SVG icon paths (24×24 viewBox) for POI teardrop pins and bottom cards. */
export const POI_GLYPH_PATHS = {
  rail: 'M8 3.1V7a4 4 0 0 0 8 0V3.1M9 15l-1-1M15 15l1-1M9 19c-2.8 0-5-2.2-5-5v-4a8 8 0 0 1 16 0v4c0 2.8-2.2 5-5 5zM8 19l-2 3M16 19l2 3',
  airport: 'M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z',
  ferry: 'M2 21c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1 .6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1M19.38 20A11.6 11.6 0 0 0 21 14l-9-4-9 4c0 2.9.94 5.34 2.81 7.76M19 13V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v6M12 10v4M12 2v3',
  bus: 'M8 6v6M15 6v6M2 12h19.6M18 18h3s.5-1.7.8-2.8c.1-.4.2-.8.2-1.2 0-.4-.1-.8-.2-1.2l-1.4-5C20.1 6.8 19.1 6 18 6H4a2 2 0 0 0-2 2v10h3M7 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0M15 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  hotel: 'M2 4v16M2 8h18a2 2 0 0 1 2 2v10M2 17h20M6 8v9',
  museum: 'M3 22h18M6 18v-7M10 18v-7M14 18v-7M18 18v-7M12 2 2 7h20z',
  attraction: 'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z',
  worship: 'M4 5c4 1.5 12 1.5 16 0M5 9h14M8 5v15M16 5v15',
  restaurant: 'M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2M7 2v20M21 15V2v0a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3zm0 0v7',
  cafe: 'M17 8h1a4 4 0 1 1 0 8h-1M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4ZM6 2v2M10 2v2M14 2v2',
  fast_food: 'M4 11h16M4 15h16M6 11a6 6 0 0 1 12 0M5 15v2a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3v-2',
  bar: 'M8 22h8M12 11v11M19 3l-7 8-7-8z',
  mall: 'M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4zM3 6h18M16 10a4 4 0 0 1-8 0',
  market: 'M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4zM3 6h18M16 10a4 4 0 0 1-8 0',
  park: 'M12 22v-7M17 15H7l5-11zM19 19H5l3-6',
  medical: 'M12 5v14M5 12h14',
  civic: 'M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20',
};

/** Create an inline SVG glyph for a POI category icon (used in teardrop pins and cards). */
export function poiGlyphSvg(doc, iconKey, className = '') {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.classList.add(className);
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', POI_GLYPH_PATHS[iconKey] ?? POI_GLYPH_PATHS.attraction);
  svg.append(path);
  return svg;
}

/**
 * Find the nearest city/town and (when close) quarter/neighbourhood name from
 * OpenFreeMap's already-loaded `place` vector layer so Google Maps can match
 * both landmarks and local chain branches accurately (e.g. `海老名市 中央`).
 */
export function nearestAreaContext(map, [lon, lat]) {
  if (!map.getSource('openmaptiles')) return { city: '', district: '', full: '' };
  let features;
  try {
    features = map.querySourceFeatures('openmaptiles', { sourceLayer: 'place' });
  } catch {
    return { city: '', district: '', full: '' };
  }
  const cityPriority = { city: 1, town: 2, suburb: 3, village: 4 };
  const districtPriority = { quarter: 1, neighbourhood: 2, hamlet: 3 };
  let bestCity = null;
  let bestDistrict = null;
  for (const f of features) {
    const cls = f.properties?.class;
    const pt = pointOf(f.geometry);
    if (!pt) continue;
    const name = cleanName(f.properties?.name) || cleanName(f.properties?.['name:zh-Hant']);
    if (!name) continue;
    const dist = approxMeters(lat, lon, pt[1], pt[0]);
    if (cityPriority[cls] && dist <= 25_000) {
      const score = dist + cityPriority[cls] * 900;
      if (!bestCity || score < bestCity.score) bestCity = { name, score };
    } else if (districtPriority[cls] && dist <= 1_800) {
      const score = dist + districtPriority[cls] * 200;
      if (!bestDistrict || score < bestDistrict.score) bestDistrict = { name, score };
    }
  }
  const city = bestCity?.name ?? '';
  const district = bestDistrict?.name && bestDistrict.name !== city ? bestDistrict.name : '';
  const full = [city, district].filter(Boolean).join(' ');
  return { city, district, full };
}

/** Convenience string returning the best local area context for a map coordinate. */
export function nearestAreaName(map, lonLat) {
  return nearestAreaContext(map, lonLat).full;
}

/** Protected screen-space exclusion boxes around the reply's own numbered pins. */
export function pinProtectedBoxes(map, points) {
  const boxes = [];
  for (const pt of points ?? []) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const { x, y } = map.project([pt[1], pt[0]]);
    // 28×36 teardrop pin standing with its tip on (x, y), plus comfortable clearance.
    boxes.push({ x1: x - 20, y1: y - 44, x2: x + 20, y2: y + 8 });
  }
  return boxes;
}

/**
 * Attach adaptive nearby POIs to a MapLibre `map`.
 *
 * Options:
 *   - `doc`: Document for canvas icon generation
 *   - `theme`: `'dark' | 'light'`
 *   - `mode`: `'viewer' | 'inline'`
 *   - `getProtectedBoxes`: () => Array<{x1,y1,x2,y2}> (e.g. reply pins)
 *   - `getInsets`: () => { top, bottom, left, right }
 *   - `extraFeatures`: optional static test/override GeoJSON features
 *   - `onUpdate`: optional debug/test hook receiving `{ selected, stats }`
 */
export function attachNearbyPois(
  map,
  {
    doc = globalThis.document,
    theme = 'dark',
    mode = 'viewer',
    getProtectedBoxes = () => [],
    getInsets = () => ({ top: 44, bottom: 84, left: 10, right: 10 }),
    extraFeatures = null,
    onUpdate = null,
  } = {},
) {
  const palette = POI_PALETTE[theme] ?? POI_PALETTE.dark;
  let installed = false;
  let disposed = false;
  let lastShownIds = new Set();
  let lastSignature = '';
  let lastSelected = [];
  let lastStats = null;
  let selectedPoiId = null;
  let zoomTimer = 0;

  const onEnter = () => {
    map.getCanvas().style.cursor = 'pointer';
  };
  const onLeave = () => {
    map.getCanvas().style.cursor = '';
  };

  function installLayers() {
    if (installed || disposed) return false;
    if (!map.getSource('openmaptiles') && !extraFeatures) return false;
    registerPoiIcons(map, doc, theme);
    if (!map.getSource(POI_SOURCE_ID)) {
      map.addSource(POI_SOURCE_ID, { type: 'geojson', data: EMPTY_FC });
    }
    if (!map.getSource(POI_SELECTED_SOURCE_ID)) {
      map.addSource(POI_SELECTED_SOURCE_ID, { type: 'geojson', data: EMPTY_FC });
    }
    if (!map.getLayer(POI_SELECTED_LAYER_ID)) {
      map.addLayer({
        id: POI_SELECTED_LAYER_ID,
        type: 'circle',
        source: POI_SELECTED_SOURCE_ID,
        paint: {
          'circle-radius': 15,
          'circle-color': ['get', 'bg'],
          'circle-opacity': 0.24,
          'circle-stroke-width': 2.2,
          'circle-stroke-color': ['get', 'bg'],
          'circle-stroke-opacity': 0.9,
        },
      });
    }
    if (!map.getLayer(POI_LAYER_ID)) {
      const style = map.getStyle?.();
      const hasGlyphs = Boolean(style?.glyphs);
      const layout = {
        'icon-image': ['concat', 'piweb-poi-', ['get', 'icon']],
        'icon-size': mode === 'inline' ? 0.88 : 0.96,
        'icon-allow-overlap': true,
        'icon-ignore-placement': true,
        'symbol-sort-key': ['get', 'sortKey'],
      };
      if (hasGlyphs) {
        Object.assign(layout, {
          'text-field': ['get', 'label'],
          'text-font': ['Noto Sans Bold'],
          'text-size': mode === 'inline' ? 11 : 11.8,
          'text-anchor': ['get', 'anchor'],
          'text-justify': ['get', 'justify'],
          'text-offset': ['get', 'offset'],
          'text-max-width': 24,
          'text-allow-overlap': true,
          'text-ignore-placement': true,
        });
      }
      const paint = hasGlyphs
        ? {
            'text-color': ['get', 'color'],
            'text-halo-color': palette.halo,
            'text-halo-width': theme === 'light' ? 1.6 : 1.7,
            'text-halo-blur': 0.3,
          }
        : {};
      map.addLayer({
        id: POI_LAYER_ID,
        type: 'symbol',
        source: POI_SOURCE_ID,
        layout,
        paint,
      });
    }
    if (mode === 'viewer') {
      map.on('mouseenter', POI_LAYER_ID, onEnter);
      map.on('mouseleave', POI_LAYER_ID, onLeave);
    }
    installed = true;
    return true;
  }

  function gatherCandidates() {
    const raw = [];
    if (extraFeatures) {
      for (const f of extraFeatures) {
        const pt = pointOf(f.geometry);
        if (!pt) continue;
        const classified = classifyPoi(f.properties, f.properties?._sourceLayer ?? 'poi');
        if (!classified) continue;
        raw.push({ ...classified, lon: pt[0], lat: pt[1] });
      }
    }
    if (map.getSource('openmaptiles')) {
      for (const sourceLayer of ['poi', 'aerodrome_label']) {
        let features;
        try {
          features = map.querySourceFeatures('openmaptiles', { sourceLayer });
        } catch {
          continue;
        }
        for (const f of features) {
          const pt = pointOf(f.geometry);
          if (!pt) continue;
          const classified = classifyPoi(f.properties, sourceLayer);
          if (!classified) continue;
          raw.push({ ...classified, lon: pt[0], lat: pt[1] });
        }
      }
    }
    const candidates = [];
    for (const item of raw) {
      const projected = map.project([item.lon, item.lat]);
      const id = `${item.group}:${item.rawName}:${item.lat.toFixed(4)},${item.lon.toFixed(4)}`;
      candidates.push({ ...item, id, x: projected.x, y: projected.y });
    }
    return candidates;
  }

  function refresh() {
    if (disposed) return null;
    if (!installed) {
      if (!map.isStyleLoaded?.() && !map.getSource('openmaptiles') && !extraFeatures) return null;
      try {
        if (!installLayers()) return null;
      } catch {
        return null;
      }
    }
    const container = map.getContainer();
    const width = container?.clientWidth || 0;
    const height = container?.clientHeight || 0;
    if (!width || !height) return null;

    const zoom = map.getZoom();
    const candidates = gatherCandidates();
    const { selected, stats } = selectAdaptivePois(candidates, {
      zoom,
      width,
      height,
      insets: getInsets(),
      protectedBoxes: getProtectedBoxes(),
      previouslyShownIds: lastShownIds,
      mode,
    });

    lastSelected = selected;
    lastStats = stats;
    lastShownIds = new Set(selected.map((p) => p.id));

    const signature = selected.map((p) => `${p.id}@${p.anchor}`).join('|');
    if (signature === lastSignature) {
      onUpdate?.({ selected, stats });
      return { selected, stats, changed: false };
    }
    lastSignature = signature;

    const features = selected.map((poi) => {
      const tone = palette[poi.group] ?? palette.civic;
      const rightSide = poi.anchor === 'left';
      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [poi.lon, poi.lat] },
        properties: {
          id: poi.id,
          tier: poi.tier,
          group: poi.group,
          icon: poi.icon,
          kindLabel: poi.kindLabel,
          displayName: poi.displayName,
          rawName: poi.rawName,
          label: poi.label,
          lat: poi.lat,
          lon: poi.lon,
          anchor: poi.anchor,
          justify: rightSide ? 'left' : 'right',
          offset: rightSide ? [1.05, 0] : [-1.05, 0],
          color: tone.text,
          bg: tone.bg,
          sortKey: poi.tier * 1000 - Math.round(poi.score),
        },
      };
    });

    const source = map.getSource(POI_SOURCE_ID);
    source?.setData({ type: 'FeatureCollection', features });
    onUpdate?.({ selected, stats });
    return { selected, stats, changed: true };
  }

  function scheduleZoomRefresh() {
    if (zoomTimer || disposed) return;
    zoomTimer = setTimeout(() => {
      zoomTimer = 0;
      refresh();
    }, 110);
  }

  const onIdle = () => refresh();
  const onMoveEnd = () => refresh();
  const onZoom = () => scheduleZoomRefresh();
  const onSourceData = (event) => {
    if (event.sourceId === 'openmaptiles' && event.isSourceLoaded) scheduleZoomRefresh();
  };

  map.on('idle', onIdle);
  map.on('moveend', onMoveEnd);
  map.on('zoom', onZoom);
  map.on('zoomend', onMoveEnd);
  map.on('sourcedata', onSourceData);

  if (map.isStyleLoaded?.()) refresh();
  else map.once('load', () => refresh());

  /** Pick the closest rendered nearby POI: exact hit on icon/label first, else within touch radius. */
  function pickAt(point, radius = 16) {
    if (!installed || !map.getLayer(POI_LAYER_ID)) return null;
    const toPoi = (p) => ({
      id: p.id,
      tier: Number(p.tier),
      group: p.group,
      icon: p.icon,
      kindLabel: p.kindLabel,
      displayName: p.displayName,
      rawName: p.rawName,
      label: p.label,
      lat: Number(p.lat),
      lon: Number(p.lon),
      bg: p.bg,
    });
    const bestFrom = (hits) => {
      let best = null;
      for (const hit of hits ?? []) {
        const p = hit.properties;
        if (!p?.displayName) continue;
        const lat = Number(p.lat);
        const lon = Number(p.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const screen = map.project([lon, lat]);
        const dist = Math.hypot(screen.x - point.x, screen.y - point.y);
        if (!best || dist < best.dist) best = { dist, poi: toPoi(p) };
      }
      return best?.poi ?? null;
    };
    try {
      // Exact point hits the rendered icon or any character of its label directly.
      const exact = bestFrom(map.queryRenderedFeatures(point, { layers: [POI_LAYER_ID] }));
      if (exact) return exact;
      const bbox = [
        [point.x - radius, point.y - radius],
        [point.x + radius, point.y + radius],
      ];
      return bestFrom(map.queryRenderedFeatures(bbox, { layers: [POI_LAYER_ID] }));
    } catch {
      return null;
    }
  }

  function setSelectedPoi(poi) {
    selectedPoiId = poi?.id ?? null;
    const source = map.getSource(POI_SELECTED_SOURCE_ID);
    if (!source) return;
    if (!poi) {
      source.setData(EMPTY_FC);
      return;
    }
    const tone = palette[poi.group] ?? palette.civic;
    source.setData({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [poi.lon, poi.lat] },
          properties: { bg: poi.bg || tone.bg },
        },
      ],
    });
  }

  function dispose() {
    disposed = true;
    clearTimeout(zoomTimer);
    map.off('idle', onIdle);
    map.off('moveend', onMoveEnd);
    map.off('zoom', onZoom);
    map.off('zoomend', onMoveEnd);
    map.off('sourcedata', onSourceData);
    if (installed && mode === 'viewer') {
      map.off('mouseenter', POI_LAYER_ID, onEnter);
      map.off('mouseleave', POI_LAYER_ID, onLeave);
    }
  }

  return {
    refresh,
    pickAt,
    setSelectedPoi,
    getSelectedPoiId: () => selectedPoiId,
    getState: () => ({ selected: lastSelected, stats: lastStats }),
    dispose,
  };
}
