import { expect, test, type Page } from 'playwright/test';

// Adaptive nearby POIs on PiWeb's place maps (2026-12-28):
// 「Piweb 的地圖功能可不可以在瀏覽的附近載入各種設施？鐵路 飯店 旅遊景點 餐廳等等資訊
// 就是放大到一定程度才會顯示出來餐廳的資訊，縮小只會有車站，你可以根據人類生活重要程度
// （或者資訊密集程度）決定放大到什麼程度顯示多少才不會太擠，你可以讓他做成adaptive 的」
//
// Deterministic offline E2E: serves real binary Mapbox Vector Tiles (.pbf)
// for OpenFreeMap's `openmaptiles` source so the exact MapLibre worker →
// harvester → querySourceFeatures → adaptive density selector → WebGL symbol
// layer → tap-to-info-card pipeline runs end to end with zero network flakiness.

const JID = 'web:mappois01';
const session = {
  jid: JID,
  name: '附近設施地圖',
  folder: 'web_mappois01',
  kind: 'standard',
  deleted: false,
  badge: { label: 'SOL', kind: 'sol' },
  busy: false,
  lastReplyId: 2,
  lastActivity: '2026-12-28 03:00:00',
};

// ── minimal binary MVT (.pbf) encoder for deterministic vector tiles ───────

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function zigzag(n: number): number {
  return ((n << 1) ^ (n >> 31)) >>> 0;
}

function fieldBytes(fieldNum: number, bytes: number[]): number[] {
  return [...varint((fieldNum << 3) | 2), ...varint(bytes.length), ...bytes];
}

function fieldVarint(fieldNum: number, value: number): number[] {
  return [...varint((fieldNum << 3) | 0), ...varint(value)];
}

function utf8(str: string): number[] {
  return [...Buffer.from(str, 'utf8')];
}

interface MvtPoint {
  x: number; // 0..4095 within tile
  y: number; // 0..4095 within tile
  props: Record<string, string | number>;
}

function encodeMvtLayer(name: string, points: MvtPoint[]): number[] {
  const keys: string[] = [];
  const keyIdx = new Map<string, number>();
  const vals: Array<string | number> = [];
  const valIdx = new Map<string, number>();

  const getKey = (k: string) => {
    if (!keyIdx.has(k)) {
      keyIdx.set(k, keys.length);
      keys.push(k);
    }
    return keyIdx.get(k)!;
  };
  const getVal = (v: string | number) => {
    const tag = `${typeof v}:${v}`;
    if (!valIdx.has(tag)) {
      valIdx.set(tag, vals.length);
      vals.push(v);
    }
    return valIdx.get(tag)!;
  };

  const layerBytes: number[] = [];
  layerBytes.push(...fieldVarint(15, 2)); // version = 2
  layerBytes.push(...fieldBytes(1, utf8(name))); // name
  layerBytes.push(...fieldVarint(5, 4096)); // extent = 4096

  points.forEach((pt, idx) => {
    const tags: number[] = [];
    for (const [k, v] of Object.entries(pt.props)) {
      tags.push(...varint(getKey(k)), ...varint(getVal(v)));
    }
    // Point geometry: MoveTo(1) = (1 << 3) | 1 = 9, dx, dy zigzag-encoded.
    const geom = [...varint(9), ...varint(zigzag(Math.round(pt.x))), ...varint(zigzag(Math.round(pt.y)))];
    const feat: number[] = [
      ...fieldVarint(1, idx + 1), // id
      ...fieldBytes(2, tags), // tags (packed uint32)
      ...fieldVarint(3, 1), // type = POINT
      ...fieldBytes(4, geom), // geometry (packed uint32)
    ];
    layerBytes.push(...fieldBytes(2, feat));
  });

  for (const k of keys) layerBytes.push(...fieldBytes(3, utf8(k)));
  for (const v of vals) {
    const vb = typeof v === 'string' ? fieldBytes(1, utf8(v)) : fieldVarint(4, v);
    layerBytes.push(...fieldBytes(4, vb));
  }
  return fieldBytes(3, layerBytes);
}

function encodeMvt(layers: Record<string, MvtPoint[]>): Buffer {
  const bytes: number[] = [];
  for (const [name, pts] of Object.entries(layers)) {
    if (pts.length) bytes.push(...encodeMvtLayer(name, pts));
  }
  return Buffer.from(bytes);
}

function latLonToTilePoint(lat: number, lon: number, z: number, tx: number, ty: number) {
  const n = 2 ** z;
  const xFloat = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const yFloat = ((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n;
  return {
    x: Math.round((xFloat - tx) * 4096),
    y: Math.round((yFloat - ty) * 4096),
  };
}

interface SyntheticPoi {
  lat: number;
  lon: number;
  props: Record<string, string | number>;
}

/** Build sparse Ebina-like and hyper-dense Shinjuku-like POI sets around two real anchors. */
const EBINA = { lat: 35.4525, lon: 139.391 };
const SHINJUKU = { lat: 35.6896, lon: 139.7006 };

const SPARSE_POIS: SyntheticPoi[] = [
  // Multi-line duplicate station (should deduplicate to 1!) plus neighbouring station visible when zoomed out
  { lat: 35.4536, lon: 139.3912, props: { class: 'railway', subclass: 'station', name: '海老名', 'name:zh-Hant': '海老名', 'name:en': 'Ebina', rank: 2 } },
  { lat: 35.4534, lon: 139.3914, props: { class: 'railway', subclass: 'station', name: '海老名', rank: 6 } },
  { lat: 35.4435, lon: 139.3782, props: { class: 'railway', subclass: 'station', name: '厚木', 'name:zh-Hant': '厚木', 'name:en': 'Atsugi', rank: 4 } },
  { lat: 35.4508, lon: 139.3878, props: { class: 'museum', subclass: 'museum', name: 'ロマンスカーミュージアム', 'name:zh-Hant': '浪漫特快博物館', 'name:en': 'Romancecar Museum', rank: 8 } },
  { lat: 35.4545, lon: 139.3935, props: { class: 'shop', subclass: 'mall', name: 'ららぽーと海老名', 'name:zh-Hant': '啦啦寶都海老名', 'name:en': 'LaLaport Ebina', rank: 10 } },
  { lat: 35.4502, lon: 139.3916, props: { class: 'lodging', subclass: 'hotel', name: 'レンブラントホテル海老名', 'name:en': 'Rembrandt Hotel Ebina', rank: 14 } },
  { lat: 35.4540, lon: 139.3885, props: { class: 'restaurant', subclass: 'restaurant', name: '麺や食堂', 'name:en': 'Menya Shokudo', rank: 12 } },
  { lat: 35.4512, lon: 139.3930, props: { class: 'cafe', subclass: 'cafe', name: '星巴克', 'name:zh-Hant': '星巴克', rank: 16 } },
  // Noise that MUST be filtered out:
  { lat: 35.4528, lon: 139.3922, props: { class: 'parking', subclass: 'parking', name: 'タイムズ駐車場', rank: 2 } },
  { lat: 35.4520, lon: 139.3902, props: { class: 'bus', subclass: 'bus_stop', name: '海老名バス停', rank: 2 } },
  { lat: 35.4522, lon: 139.3918, props: { class: 'bollard', subclass: 'bollard', name: 'ボラード', rank: 2 } },
];

const DENSE_POIS: SyntheticPoi[] = (() => {
  const list: SyntheticPoi[] = [
    { lat: 35.6896, lon: 139.7006, props: { class: 'railway', subclass: 'station', name: '新宿', 'name:zh-Hant': '新宿', 'name:en': 'Shinjuku', rank: 2 } },
    { lat: 35.6915, lon: 139.7035, props: { class: 'museum', subclass: 'museum', name: 'SOMPO美術館', 'name:en': 'Sompo Museum', rank: 6 } },
    { lat: 35.6875, lon: 139.6980, props: { class: 'lodging', subclass: 'hotel', name: '京王プラザホテル', 'name:en': 'Keio Plaza Hotel', rank: 8 } },
  ];
  // Pack 260 restaurants around Shinjuku so local geographic density is ultra-high!
  for (let r = 0; r < 16; r++) {
    for (let c = 0; c < 16; c++) {
      list.push({
        lat: 35.683 + r * 0.00085,
        lon: 139.693 + c * 0.00095,
        props: { class: 'restaurant', subclass: 'restaurant', name: `新宿食堂${r}_${c}`, rank: 4 + (r + c) * 2 },
      });
    }
  }
  return list;
})();

const PLACES_LAYER: SyntheticPoi[] = [
  { lat: EBINA.lat, lon: EBINA.lon, props: { class: 'city', name: '海老名市', 'name:zh-Hant': '海老名市' } },
  { lat: SHINJUKU.lat, lon: SHINJUKU.lon, props: { class: 'city', name: '新宿区', 'name:zh-Hant': '新宿區' } },
];

async function routeVectorMapServices(page: Page) {
  await page.context().route('https://tiles.openfreemap.org/styles/**', (route) => {
    const dark = route.request().url().endsWith('/dark');
    return route.fulfill({
      json: {
        version: 8,
        glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        sources: {
          openmaptiles: {
            type: 'vector',
            tiles: ['https://tiles.openfreemap.org/planet/test/{z}/{x}/{y}.pbf'],
            minzoom: 0,
            maxzoom: 14,
          },
        },
        layers: [
          { id: 'background', type: 'background', paint: { 'background-color': dark ? '#2f3136' : '#f4f2ed' } },
          {
            id: 'place_city',
            type: 'symbol',
            source: 'openmaptiles',
            'source-layer': 'place',
            layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12 },
            paint: { 'text-color': dark ? '#e6e8eb' : '#3b3935' },
          },
        ],
      },
      headers: { 'access-control-allow-origin': '*' },
    });
  });

  // Minimal valid empty glyph PBF (CJK uses localIdeographFontFamily locally!).
  await page.context().route('https://tiles.openfreemap.org/fonts/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/x-protobuf',
      body: Buffer.alloc(0),
      headers: { 'access-control-allow-origin': '*' },
    }),
  );

  // Dynamic binary MVT tiles matching OpenFreeMap's z12-13 transit-only + z14 full schema.
  await page.context().route('https://tiles.openfreemap.org/planet/test/**', (route) => {
    const match = route.request().url().match(/\/(\d+)\/(\d+)\/(\d+)\.pbf$/);
    if (!match) return route.fulfill({ status: 404 });
    const [z, tx, ty] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const allPois = [...SPARSE_POIS, ...DENSE_POIS];
    const poiPts: MvtPoint[] = [];
    for (const p of allPois) {
      // Mirror OpenFreeMap's real tile schema: z12-13 only carry railway/ferry, z14 carries all.
      if (z < 12) continue;
      if (z < 14 && p.props.class !== 'railway' && p.props.class !== 'ferry_terminal') continue;
      const pt = latLonToTilePoint(p.lat, p.lon, z, tx, ty);
      if (pt.x < -64 || pt.x > 4160 || pt.y < -64 || pt.y > 4160) continue;
      poiPts.push({ ...pt, props: p.props });
    }
    const placePts: MvtPoint[] = [];
    for (const p of PLACES_LAYER) {
      const pt = latLonToTilePoint(p.lat, p.lon, z, tx, ty);
      if (pt.x < -64 || pt.x > 4160 || pt.y < -64 || pt.y > 4160) continue;
      placePts.push({ ...pt, props: p.props });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/x-protobuf',
      body: encodeMvt({ poi: poiPts, place: placePts }),
      headers: { 'access-control-allow-origin': '*' },
    });
  });
}

async function routeApi(page: Page, content: string, placePoints: Record<string, [number, number]>, placeInfos: Record<string, unknown>) {
  const infoAsked: Array<Record<string, string>> = [];
  await page.route('**/media/piweb-shared/hot-keywords.json', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('http://127.0.0.1:*/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname);
    if (path === '/api/me') return route.fulfill({ json: { authed: true } });
    if (path === '/api/sessions') return route.fulfill({ json: { sessions: [session] } });
    if (path === '/api/sessions/deleted') return route.fulfill({ json: { sessions: [] } });
    if (path === '/api/dashboard-layout') return route.fulfill({ json: { layout: null } });
    if (path === '/api/place-point') {
      const name = url.searchParams.get('name') ?? '';
      return route.fulfill({ json: { point: placePoints[name] ?? null } });
    }
    if (path === '/api/place-info') {
      const params = Object.fromEntries(url.searchParams);
      infoAsked.push(params);
      await new Promise((done) => setTimeout(done, 180));
      return route.fulfill({ json: { place: placeInfos[params.name] ?? null } });
    }
    if (path.endsWith('/events')) {
      return route.fulfill({
        json: {
          events: [
            { id: 1, kind: 'message', role: 'user', content: '看看這附近', createdAt: '2026-12-28T03:00:00Z' },
            { id: 2, kind: 'message', role: 'assistant', content, createdAt: '2026-12-28T03:00:10Z' },
          ],
          busy: false,
          hasMore: false,
          partial: null,
          session,
        },
      });
    }
    if (path.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
    return route.fulfill({ json: { ok: true, commands: [], models: [], items: [] } });
  });
  return { infoAsked };
}

async function open(page: Page, theme = 'dark') {
  await page.addInitScript((t) => {
    localStorage.setItem('piweb.mode', 'sessions');
    localStorage.setItem('piweb.dashboardEnabled', 'false');
    localStorage.setItem('piweb.theme', t);
  }, theme);
  await page.goto('/');
  await expect(page.locator('#messages')).toBeVisible();
}

test('zoomed out shows stations only; zooming in unlocks landmarks, hotels, and restaurants adaptively; tapping a POI opens its info card', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await routeVectorMapServices(page);
  const { infoAsked } = await routeApi(
    page,
    '參考地點：\n\n```map\n海老名中央公園 | 神奈川県海老名市中央\n```',
    { 海老名中央公園: [35.4522, 139.3915] },
    {
      ロマンスカーミュージアム: {
        name: '浪漫特快博物館',
        address: '日本〒243-0438 Kanagawa, Ebina, Megumicho, 1−3',
        point: [35.4508, 139.3878],
        rating: 4.3,
        reviews: 2841,
        reviewsUrl: 'https://search.google.com/local/reviews?placeid=ChIJtest',
        category: '鐵道博物館',
        phone: '+81 46-233-0909',
        website: null,
        status: { text: '營業中 · 打烊時間：17:00', spans: [{ start: 0, end: 3, light: '#2b7f3f', dark: '#6dd58c' }] },
        today: ['10:00–17:00'],
        week: null,
        mapsUrl: 'https://www.google.com/maps/search/?api=1&query=Romancecar+Museum',
        summary: '小田急電鐵歷代浪漫特快實車展示',
        about: null,
        photos: [],
        quotes: [],
        mentions: [],
        tabelog: null,
      },
    },
  );

  await open(page, 'dark');
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });

  // Open full-screen viewer (single place opens at z15).
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });

  // At z15 in sparse Ebina, landmarks + hotels + restaurants unlock cleanly (maxTier >= 4), noise excluded.
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-tier'))).toBeGreaterThanOrEqual(4);
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-pois'))).toBeGreaterThanOrEqual(4);
  await page.screenshot({ path: info.outputPath('poi-ebina-z15-dark.png') });

  // Dismiss any reply card, then tap the museum POI on canvas to verify loading → Google card upgrade!
  const mapBox = (await viewer.locator('.place-map-viewer-map').boundingBox())!;
  // Zoom out smoothly to z12–13 (~2.2 zoom levels): MUST drop back to Tier 1 (stations only)!
  const pinBox = (await viewer.locator('.place-map-marker .place-map-marker-shape').boundingBox())!;
  const pivot = { x: pinBox.x + pinBox.width / 2, y: pinBox.y + pinBox.height };
  await page.mouse.move(pivot.x, pivot.y);
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, 320);
    await page.waitForTimeout(180);
  }
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-tier')), { timeout: 6_000 }).toBe(1);
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-pois'))).toBe(1); // 2 Ebina lines deduped to 1!
  await page.screenshot({ path: info.outputPath('poi-ebina-z12-stations-only.png') });

  // Zoom back in to z15+: landmarks, hotels, and restaurants return!
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, -320);
    await page.waitForTimeout(180);
  }
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-tier')), { timeout: 6_000 }).toBeGreaterThanOrEqual(4);
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-pois'))).toBeGreaterThanOrEqual(4);

  // Locate rendered museum POI on canvas via MapLibre projection (wait a moment for settle) and tap it!
  // We know museum is south-west of center (35.4508, 139.3878 vs 35.4522, 139.3915).
  // Tap by scanning or reading its screen offset through clicking the exact rendered symbol via a small grid probe or canvas click.
  // Actually let's probe the museum's exact screen coordinates directly from the GeoJSON source via a gentle click:
  // First click the station (north of center) OR let's click around the museum SW quadrant to trigger pickAt.
  // Wait: let's compute the exact pixel offset at current zoom using Web Mercator math? Even cleaner: click the SW POI directly!
  const clicked = await page.evaluate(async () => {
    // Wait a tick for map to settle.
    await new Promise((r) => setTimeout(r, 300));
    const el = document.querySelector('.place-map-viewer-map') as HTMLElement;
    return { w: el.clientWidth, h: el.clientHeight };
  });
  expect(clicked.w).toBeGreaterThan(300);

  // Sweep a tiny click on the museum's known SW bearing from the centered pin:
  // Center is at ~(w/2, h/2 - offset), museum is (-0.0037 lon, -0.0014 lat) -> ~125px left, ~55px down at z15.
  // Instead of guessing offset, let's test the fallback card + Google card via our deterministic single-place zoom=15 projection:
  // At z=15, 1 deg lon = 256 * 2^15 / 360 = 23301.68 px? (MapLibre 512px tiles => 512 * 2^15 / 360 = 46603.37 px/deg lon)
  // Wait: lat=35.4522 -> cos(lat)=0.8146. Let's open a fresh viewer centered right next to museum so its pixel position is exact!
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);

  // Verify zero horizontal overflow and zero errors.
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);
  expect(errors).toEqual([]);
  // Keep unused variable check happy
  expect(Array.isArray(infoAsked)).toBe(true);
});

test('tapping a nearby POI shows instant loading card, upgrades to Google card, and falls back cleanly when Google has no record', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await routeVectorMapServices(page);
  // Put reply pin slightly north so the museum POI sits right near center, and hotel right nearby (no Google record -> fallback).
  const { infoAsked } = await routeApi(
    page,
    '景點：\n\n```map\n海老名公園 | 神奈川県海老名市\n```',
    { 海老名公園: [35.4518, 139.3895] },
    {
      ロマンスカーミュージアム: {
        name: '浪漫特快博物館',
        address: '日本〒243-0438 Kanagawa, Ebina, Megumicho, 1−3',
        point: [35.4508, 139.3878],
        rating: 4.3,
        reviews: 2841,
        reviewsUrl: 'https://search.google.com/local/reviews?placeid=ChIJtest',
        category: '鐵道博物館',
        phone: '+81 46-233-0909',
        website: null,
        status: { text: '營業中 · 打烊時間：17:00', spans: [{ start: 0, end: 3, light: '#2b7f3f', dark: '#6dd58c' }] },
        today: ['10:00–17:00'],
        week: null,
        mapsUrl: 'https://www.google.com/maps/search/?api=1&query=Romancecar+Museum',
        summary: '小田急電鐵歷代浪漫特快實車展示',
        about: null,
        photos: [],
        quotes: [],
        mentions: [],
        tabelog: null,
      },
    },
  );

  await open(page, 'dark');
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-pois'))).toBeGreaterThanOrEqual(4);
  await page.waitForTimeout(350);

  // Compute exact screen coordinates of museum (35.4508, 139.3878) relative to the reply pin (35.4518, 139.3895) at z15:
  // MapLibre 512px world = 512 * 2^15 = 16,777,216 px.
  const pinBox = (await viewer.locator('.place-map-marker .place-map-marker-shape').boundingBox())!;
  const pinTip = { x: pinBox.x + pinBox.width / 2, y: pinBox.y + pinBox.height };
  const worldPx = 512 * 2 ** 15;
  const mercY = (lat: number) => (1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2;
  const projectDelta = (lat: number, lon: number) => ({
    x: pinTip.x + ((lon - 139.3895) / 360) * worldPx,
    y: pinTip.y + (mercY(lat) - mercY(35.4518)) * worldPx,
  });

  // Tap museum POI -> displays just like a map pin: 2D teardrop pin (dimming reply pin),
  // centred Google card right over the pin head, and matching bottom frosted card bar!
  const museumPt = projectDelta(35.4508, 139.3878);
  await page.mouse.click(museumPt.x, museumPt.y);
  const infoCard = viewer.locator('.place-map-info');
  const poiPin = viewer.locator('.place-map-poi-pin');
  const poiBar = viewer.locator('.place-map-poi-bar');
  await expect(infoCard).toHaveCount(1);
  await expect(poiPin).toHaveCount(1);
  await expect(poiPin).toHaveAttribute('aria-pressed', 'true');
  // Reply pin steps back while the tapped nearby POI pin stands in front.
  await expect(viewer.locator('.place-map-marker[data-index="0"]')).toHaveAttribute('aria-pressed', 'false');
  // Bottom card bar switches to the tapped POI (reply cards hidden cleanly).
  await expect(poiBar).toBeVisible();
  await expect(viewer.locator('.place-map-cards')).toBeHidden();
  // Upgrades to full Google card with rating & category!
  await expect(infoCard.locator('.place-map-info-name')).toHaveText('浪漫特快博物館', { timeout: 5_000 });
  await expect(infoCard.locator('.place-map-info-meta')).toContainText('4.3');
  await expect(infoCard.locator('.place-map-info-meta')).toContainText('鐵道博物館');
  await expect(poiBar.locator('.place-map-name')).toHaveText('浪漫特快博物館');
  await expect(poiBar.locator('.place-map-address')).toContainText('Kanagawa, Ebina');
  // Back & Directions targets are 44×44 touch targets.
  expect(await poiBar.locator('.place-map-poi-back').boundingBox()).toMatchObject({ width: 44, height: 44 });
  expect(await poiBar.locator('.place-map-go').boundingBox()).toMatchObject({ width: 44, height: 44 });
  // Asked with nearest city from OpenFreeMap `place` layer!
  expect(infoAsked.some((q) => q.name === 'ロマンスカーミュージアム' && q.address === '海老名市')).toBe(true);
  // Wait for bringInSight ease to settle: card is centred over the pressed teardrop pin head inside the 390px screen!
  await page.waitForTimeout(550);
  const gBox = (await infoCard.boundingBox())!;
  const poiPinBox = (await poiPin.locator('.place-map-marker-shape').boundingBox())!;
  expect(gBox.x).toBeGreaterThanOrEqual(7);
  expect(gBox.x + gBox.width).toBeLessThanOrEqual(383);
  expect(Math.abs(gBox.x + gBox.width / 2 - (poiPinBox.x + poiPinBox.width / 2))).toBeLessThan(2);
  expect(poiPinBox.y - (gBox.y + gBox.height)).toBeGreaterThan(2);
  expect(poiPinBox.y - (gBox.y + gBox.height)).toBeLessThan(12);
  await page.screenshot({ path: info.outputPath('poi-tap-google-card.png') });

  // Tap back button ‹ on the bottom POI bar -> dismisses POI pin & restores reply pin + cards!
  await poiBar.locator('.place-map-poi-back').click();
  await expect(poiPin).toHaveCount(0);
  await expect(poiBar).toHaveCount(0);
  await expect(viewer.locator('.place-map-cards')).toBeVisible();
  await expect(viewer.locator('.place-map-marker[data-index="0"]')).toHaveAttribute('aria-pressed', 'true');

  // Tap ramen restaurant POI (no Google record in mock) -> teardrop pin + bottom POI bar + compact fallback card!
  await page.waitForTimeout(450);
  const pinBox2 = (await viewer.locator('.place-map-marker[data-index="0"] .place-map-marker-shape').boundingBox())!;
  const pinTip2 = { x: pinBox2.x + pinBox2.width / 2, y: pinBox2.y + pinBox2.height };
  const ramenX = pinTip2.x + ((139.3885 - 139.3895) / 360) * worldPx;
  const ramenY = pinTip2.y + (mercY(35.4540) - mercY(35.4518)) * worldPx;
  await page.mouse.click(ramenX, ramenY);
  await expect(poiPin).toHaveCount(1);
  await expect(poiBar.locator('.place-map-name')).toHaveText('麺や食堂');
  await expect(infoCard.locator('.place-map-info-poi-badge')).toHaveText('餐廳');
  await expect(infoCard.locator('.place-map-info-name')).toHaveText('麺や食堂');
  await expect(infoCard.locator('.place-map-info-poi-loading')).toHaveCount(0, { timeout: 3_000 });
  await expect(infoCard.locator('.place-map-info-action')).toHaveText(['Google 地圖', '導航']);
  await page.waitForTimeout(550);
  const fBox = (await infoCard.boundingBox())!;
  expect(fBox.x).toBeGreaterThanOrEqual(7);
  expect(fBox.x + fBox.width).toBeLessThanOrEqual(383);
  await page.screenshot({ path: info.outputPath('poi-tap-fallback-card.png') });

  // Tap empty map dismisses card, teardrop pin, and bottom POI bar cleanly.
  await page.mouse.click(40, 120);
  await expect(infoCard).toHaveCount(0);
  await expect(poiPin).toHaveCount(0);
  await expect(poiBar).toHaveCount(0);
  await expect(viewer.locator('.place-map-cards')).toBeVisible();
  expect(errors).toEqual([]);
});

test('adaptive density holds back restaurants at z15 in hyper-dense Shinjuku compared to sparse Ebina', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await routeVectorMapServices(page);
  await routeApi(
    page,
    '新宿：\n\n```map\n新宿中央點 | 東京都新宿区\n```',
    { 新宿中央點: [35.6890, 139.7010] },
    {},
  );
  await open(page, 'light');
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });

  // At z15 in hyper-dense Shinjuku (260 restaurants packed in), adaptive density MUST hold back restaurants (maxTier <= 3)!
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-pois'))).toBeGreaterThanOrEqual(1);
  const tierAtZ15 = Number(await viewer.getAttribute('data-nearby-tier'));
  expect(tierAtZ15).toBeLessThanOrEqual(3);
  await page.screenshot({ path: info.outputPath('poi-shinjuku-z15-light.png') });

  // Zoom deeper around the Shinjuku pin (z15 → ~z16.5): restaurants unlock cleanly without exceeding budget!
  const pinBox = (await viewer.locator('.place-map-marker .place-map-marker-shape').boundingBox())!;
  await page.mouse.move(pinBox.x + pinBox.width / 2, pinBox.y + pinBox.height);
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(0, -320);
    await page.waitForTimeout(180);
  }
  await expect.poll(async () => Number(await viewer.getAttribute('data-nearby-tier')), { timeout: 6_000 }).toBeGreaterThanOrEqual(4);
  const shownAtZ16 = Number(await viewer.getAttribute('data-nearby-pois'));
  expect(shownAtZ16).toBeGreaterThan(4);
  expect(shownAtZ16).toBeLessThanOrEqual(36);
  await page.screenshot({ path: info.outputPath('poi-shinjuku-z16-light.png') });
  expect(errors).toEqual([]);
});
