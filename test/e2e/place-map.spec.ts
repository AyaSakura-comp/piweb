import { createServer, type Server, type ServerResponse } from 'node:http';
import { expect, test, type Page } from 'playwright/test';
import { placeQueries } from '../../public/place-map.js';

// The user, 2026-11-28 (a Life reply listing this weekend's markets and fairs,
// each with its venue): 「如果有偵測到地址，他就會 embedded google map pin 著，如果
// 有多個地址就一起 pin in same map」, then 「你可以用 system prompt drive agent 回覆
// 的時候要滿足某種特別的格式，他就會把多個地址包起來」, then of Google's route
// embed 「這個很醜，改好看一點」, then of the list under the map 「重新設計這個東西」.
// A Pi reply ends with a ```map block, one `name | address` per line; the
// transcript shows one still map in the app's colours with a numbered pin per
// place and, over its foot, a card per place: one in view, a swipe or a pin
// for the next. A card opens the place in Google Maps, its arrow directions. The geocoder (Nominatim) and the
// map style are faked: the test records what the page asks them.

const JID = 'web:map01';
const session = {
  jid: JID,
  name: '週末市集',
  folder: 'web_map01',
  kind: 'standard',
  deleted: false,
  badge: { label: 'SOL', kind: 'sol' },
  busy: false,
  lastReplyId: 2,
  lastActivity: '2026-11-28 01:00:00',
};

// Made-up coordinates: north to south, 1 → 3. Photon knows venues by name;
// Nominatim (KNOWN) knows streets, and some names too.
const PHOTON_KNOWN: Record<string, [number, number]> = {
  中埔穀倉農創園區: [23.447, 120.494],
  總爺藝文中心: [23.186, 120.269],
};
const KNOWN: Record<string, [number, number]> = {
  中埔穀倉農創園區: [23.447, 120.494],
  總爺藝文中心: [23.186, 120.269],
  '臺南市中西區民族路二段': [22.997, 120.201],
};
// Photon's cities and counties (asked with layer=city…): where an address is.
const PHOTON_AREAS: Record<string, { at: [number, number]; type: string }> = {
  嘉義縣: { at: [23.459, 120.293], type: 'county' },
  臺南市: { at: [22.991, 120.185], type: 'city' },
  台北市: { at: [25.0375, 121.5637], type: 'city' },
};
/** Photon is down for these names (a 503), or for everything (`*`), as it was once on a phone. */
const PHOTON_DOWN = new Set<string>();
const PLACES = [
  { name: '中埔穀倉農創園區', address: '嘉義縣中埔鄉頂山門36號' },
  { name: '總爺藝文中心', address: '臺南市麻豆區南勢里總爺5號' },
  // Neither the event nor the house number is known: the street is.
  { name: '府城市集', address: '臺南市中西區民族路二段76號' },
];
const block = (places: { name: string; address: string }[]) =>
  ['```map', ...places.map((p) => (p.address ? `${p.name} | ${p.address}` : p.name)), '```'].join('\n');
const REPLY = [
  '這週末可以去：',
  '',
  '- **中埔穀倉 11–12月市集** — 11/21–12/20，中埔穀倉農創園區，免費',
  '- **2026 Mattauw大地藝術季** — 9/5–12/6，麻豆總爺藝文中心',
  '- **府城市集** — 11/29（六），民族路二段',
  '',
  block(PLACES),
].join('\n');

const searchUrl = (p: { name: string; address: string }) =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.address ? `${p.name} ${p.address}` : p.name)}`;
const directionsUrl = (p: { name: string; address: string }) =>
  `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(p.address ? `${p.name} ${p.address}` : p.name)}`;

/** Fake Nominatim, Photon and map style; Google Maps pages for the links. */
async function fakeServices(page: Page) {
  const lookups: Array<{ q: string; at: number }> = [];
  const photon: Array<{ q: string; at: number }> = [];
  const areas: Array<{ q: string; layers: string[] }> = [];
  const styles: string[] = [];
  await page.context().route('https://photon.komoot.io/**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const q = params.get('q') ?? '';
    const layers = params.getAll('layer');
    const headers = { 'access-control-allow-origin': '*' };
    const feature = ([lat, lon]: [number, number], properties: object) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties,
    });
    if (PHOTON_DOWN.has('*')) return route.fulfill({ status: 503, body: 'busy', headers });
    if (layers.length) {
      areas.push({ q, layers });
      const area = PHOTON_AREAS[q];
      return route.fulfill({
        json: { type: 'FeatureCollection', features: area ? [feature(area.at, { name: q, type: area.type })] : [] },
        headers,
      });
    }
    photon.push({ q, at: Date.now() });
    if (PHOTON_DOWN.has(q)) return route.fulfill({ status: 503, body: 'busy', headers });
    const hit = PHOTON_KNOWN[q];
    return route.fulfill({
      json: { type: 'FeatureCollection', features: hit ? [feature(hit, { name: q })] : [] },
      headers,
    });
  });
  await page.context().route('https://nominatim.openstreetmap.org/**', (route) => {
    const q = new URL(route.request().url()).searchParams.get('q') ?? '';
    lookups.push({ q, at: Date.now() });
    const hit = KNOWN[q];
    const addresstype = /縣$/.test(q) ? 'county' : /市$/.test(q) ? 'city' : 'shop';
    return route.fulfill({
      json: hit ? [{ lat: String(hit[0]), lon: String(hit[1]), display_name: q, addresstype }] : [],
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  await page.context().route('https://tiles.openfreemap.org/styles/**', (route) => {
    styles.push(new URL(route.request().url()).pathname);
    const dark = route.request().url().endsWith('/dark');
    return route.fulfill({
      json: { version: 8, sources: {}, layers: [{ id: 'land', type: 'background', paint: { 'background-color': dark ? '#3b4a5a' : '#dfe6da' } }] },
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  await page.context().route('https://www.google.com/maps/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>Google Maps</title>' }),
  );
  return { lookups, photon, areas, styles };
}

async function routeApi(page: Page, events: unknown[], ssePort?: number) {
  await page.route('**/media/piweb-shared/hot-keywords.json', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('http://127.0.0.1:*/api/**', (route) => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname);
    if (path === '/api/me') return route.fulfill({ json: { authed: true } });
    if (path === '/api/sessions') return route.fulfill({ json: { sessions: [session] } });
    if (path === '/api/sessions/deleted') return route.fulfill({ json: { sessions: [] } });
    if (path === '/api/dashboard-layout') return route.fulfill({ json: { layout: null } });
    if (path.endsWith('/events'))
      return route.fulfill({ json: { events, busy: false, hasMore: false, partial: null, session } });
    if (path.endsWith('/stream')) {
      if (ssePort) return route.continue({ url: `http://127.0.0.1:${ssePort}/stream?${url.searchParams}` });
      return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
    }
    return route.fulfill({ json: { ok: true, commands: [], models: [], items: [] } });
  });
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

const reply = (content: string) => [
  { id: 1, kind: 'message', role: 'user', content: '這週末台南嘉義有什麼市集？', createdAt: '2026-11-28T01:00:00Z' },
  { id: 2, kind: 'message', role: 'assistant', content, createdAt: '2026-11-28T01:01:00Z' },
];

/**
 * Each pin's tip relative to the map (where it points), the place it was put
 * on, its top, and where the cards begin.
 */
const pinTips = (page: Page) =>
  page.locator('#messages .place-map').evaluate((card) => {
    const view = card.querySelector('.place-map-view')!.getBoundingClientRect();
    const cards = card.querySelector('.place-map-cards')!.getBoundingClientRect();
    return [...card.querySelectorAll<HTMLElement>('.place-map-marker')].map((pin) => {
      const r = pin.querySelector('.place-map-marker-shape')!.getBoundingClientRect();
      return {
        n: pin.textContent,
        x: r.left + r.width / 2 - view.left,
        y: r.bottom - view.top,
        at: { x: parseFloat(pin.style.left), y: parseFloat(pin.style.top) },
        top: r.top - view.top,
        tall: r.height,
        creditBottom: card.querySelector('.place-map-credit')!.getBoundingClientRect().bottom - view.top,
        w: view.width,
        cardsTop: cards.top - view.top,
      };
    });
  });

/** Which card is fully in view across the map, and which pin stands out. */
const inFront = (page: Page) =>
  page.locator('#messages .place-map').evaluate((card) => {
    const frame = card.getBoundingClientRect();
    const shown = [...card.querySelectorAll<HTMLElement>('.place-map-card')].findIndex((item) => {
      const r = item.getBoundingClientRect();
      return r.left >= frame.left - 1 && r.right <= frame.right + 1;
    });
    const active = [...card.querySelectorAll<HTMLElement>('.place-map-card')].findIndex((item) => item.dataset.active);
    const pressed = card.querySelector('.place-map-marker[aria-pressed="true"]')?.textContent ?? null;
    return { shown, active, pressed };
  });

test('a reply\'s places are numbered pins on one map with a card each over its foot', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const { lookups, photon, areas, styles } = await fakeServices(page);
  await routeApi(page, reply(REPLY));
  await open(page);

  const card = page.locator('#messages .place-map');
  await expect(card).toHaveCount(1);
  const shownAt = Date.now();
  // The block is the map, not a code listing of its lines.
  await expect(page.locator('#messages .msg-text pre')).toHaveCount(0);
  // The list is there at once; the map once the places are found.
  await expect(card.locator('.place-map-name')).toHaveText(PLACES.map((p) => p.name));
  await expect(card.locator('.place-map-address')).toHaveText(PLACES.map((p) => p.address));
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  // Five lookups one a second took over five seconds; names and streets side by side, about one.
  expect(Date.now() - shownAt).toBeLessThan(3500);
  expect(styles).toEqual(['/styles/dark']);

  // 「那個地圖要載入好久」: every name goes to Photon at once (it knows venues);
  // Nominatim, one request a second as its policy asks, takes the streets
  // (OpenStreetMap rarely has Taiwan's house numbers) of the places Photon did
  // not know, and never a name Photon found.
  expect(photon.map((l) => l.q).sort()).toEqual(PLACES.map((p) => p.name).sort());
  expect(photon.at(-1)!.at - photon[0].at).toBeLessThan(500);
  const asked = lookups.map((l) => l.q);
  expect(asked).toContain('臺南市中西區民族路二段');
  for (const q of ['中埔穀倉農創園區', '總爺藝文中心', '府城市集', '臺南市中西區民族路二段76號']) expect(asked).not.toContain(q);
  for (let i = 1; i < lookups.length; i++) expect(lookups[i].at - lookups[i - 1].at).toBeGreaterThanOrEqual(1000);
  // 「這個標錯了」: each address's county or city is asked of Photon too, as a
  // city, county, state or district only, so a name is pinned only near it.
  expect([...new Set(areas.map((a) => a.q))].sort()).toEqual(['嘉義縣', '臺南市']);
  for (const { layers } of areas) expect(layers.sort()).toEqual(['city', 'county', 'district', 'state']);

  // Three pins, numbered as the cards, inside the frame and clear of the cards
  // over its foot, north above south and east right of west, as the places lie.
  // 「標記我想要改成2D圖針加上號碼」: each is a 2D map pin standing on its
  // place, the tip (not the middle) on the point the map put it at.
  const pins = await pinTips(page);
  expect(pins.map((p) => p.n)).toEqual(['1', '2', '3']);
  for (const p of pins) {
    expect(Math.abs(p.x - p.at.x)).toBeLessThan(1);
    expect(Math.abs(p.y - p.at.y)).toBeLessThan(1);
    expect(p.tall).toBeGreaterThan(30);
    // (Its head stays clear of the credit chip at the top.)
    expect(p.top).toBeGreaterThanOrEqual(p.creditBottom);
    expect(p.x).toBeGreaterThanOrEqual(14);
    expect(p.x).toBeLessThanOrEqual(p.w - 14);
    expect(p.y).toBeLessThanOrEqual(p.cardsTop - 16);
  }
  expect(pins[0].y).toBeLessThan(pins[1].y);
  expect(pins[1].y).toBeLessThan(pins[2].y);
  expect(pins[0].x).toBeGreaterThan(pins[1].x);
  expect(pins[1].x).toBeGreaterThan(pins[2].x);

  // The first place is in front: its card in view, its pin standing out.
  expect(await inFront(page)).toEqual({ shown: 0, active: 0, pressed: '1' });
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('place-map-dark.png') });
  // A pin brings its card...
  await card.locator('.place-map-marker', { hasText: '3' }).click();
  await expect.poll(() => inFront(page)).toEqual({ shown: 2, active: 2, pressed: '3' });
  // ...and a swipe through the cards moves the pins.
  await card.locator('.place-map-cards').evaluate((strip) => {
    const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
    strip.scrollTo({ left: items[1].offsetLeft - items[0].offsetLeft, behavior: 'instant' });
  });
  await expect.poll(() => inFront(page)).toEqual({ shown: 1, active: 1, pressed: '2' });
  await page.screenshot({ path: info.outputPath('place-map-dark-second.png') });

  // A swipe on the cards is theirs: the drawer and Life edge gestures never see it.
  expect(
    await card.locator('.place-map-cards').evaluate((strip) => {
      let seen = 0;
      const count = () => seen++;
      document.addEventListener('touchstart', count);
      const r = strip.getBoundingClientRect();
      const touch = new Touch({ identifier: 1, target: strip, clientX: r.right - 20, clientY: r.top + 20 });
      strip.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch], changedTouches: [touch] }));
      document.removeEventListener('touchstart', count);
      return seen;
    }),
  ).toBe(0);

  // A card opens the place in Google Maps, its arrow directions to it; 44px targets.
  const mains = card.locator('.place-map-card-main');
  const gos = card.locator('.place-map-go');
  for (const [i, place] of PLACES.entries()) {
    await expect(mains.nth(i)).toHaveAttribute('href', searchUrl(place));
    await expect(gos.nth(i)).toHaveAttribute('href', directionsUrl(place));
  }
  expect((await mains.nth(1).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await gos.nth(1).boundingBox()).toMatchObject({ width: 44, height: 44 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);

  const [opened] = await Promise.all([page.context().waitForEvent('page'), mains.nth(1).click()]);
  expect(opened.url()).toBe(searchUrl(PLACES[1]));
  await opened.close();
  const [route] = await Promise.all([page.context().waitForEvent('page'), gos.nth(1).click()]);
  expect(route.url()).toBe(directionsUrl(PLACES[1]));
  await route.close();
  // Opened, not copied (a transcript link copies on tap).
  await expect(page.locator('#toast')).toBeHidden();

  // The theme switch redraws in the day colours; the places are not asked again.
  const lookedUp = lookups.length + photon.length;
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
  await expect.poll(() => styles).toEqual(['/styles/dark', '/styles/positron']);
  await expect(card).toHaveAttribute('data-state', 'ready');
  await page.waitForTimeout(800);
  await page.screenshot({ path: info.outputPath('place-map-light.png') });

  // A reload finds them in this browser's cache.
  await page.reload();
  await expect(page.locator('#messages .place-map')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  expect(lookups.length + photon.length).toBe(lookedUp);
  expect(errors).toEqual([]);
});

// 「想要手指可以自由操作地圖」 (2026-11-28): a tap on the map (the expand mark at
// its top left says so) opens it full screen as a live map that a finger drags
// and a pinch (here the wheel) zooms, with the cards.
test('a tap opens the map full screen, where it moves with the finger and zooms', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fakeServices(page);
  await routeApi(page, reply(REPLY));
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  const canvases = await page.locator('canvas').count();
  const appClass = await page.locator('#app').getAttribute('class');

  // The expand mark at the top left; a 44px target.
  await card.scrollIntoViewIfNeeded();
  const expand = card.locator('.place-map-expand');
  expect(
    await expand.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const target = getComputedStyle(el, '::before');
      // (Its top-left corner is the frame's rounded one.)
      return [target.width, target.height, document.elementFromPoint(r.left - 7, r.top + 14) === el, document.elementFromPoint(r.right + 7, r.bottom + 7) === el];
    }),
  ).toEqual(['44px', '44px', true, true]);
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(viewer).toHaveAttribute('role', 'dialog');
  await expect(viewer.locator('.maplibregl-canvas')).toHaveCount(1);
  // Opening the map is not the transcript's tap for full-screen reading.
  expect(await page.locator('#app').getAttribute('class')).toBe(appClass);
  expect(await viewer.locator('.place-map-viewer-close').evaluate((el) => [el.offsetWidth, el.offsetHeight])).toEqual([44, 44]);
  const pins = viewer.locator('.place-map-marker');
  await expect(pins).toHaveText(['1', '2', '3']);
  await expect(viewer.locator('.place-map-marker[aria-pressed="true"]')).toHaveText('1');
  await page.waitForTimeout(400);
  await page.screenshot({ path: info.outputPath('viewer-open.png') });

  const centre = async (n: number) => {
    const box = (await pins.nth(n).boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  // A drag moves the map, pins and all, with the finger.
  const map = (await viewer.locator('.place-map-viewer-map').boundingBox())!;
  const before = await centre(0);
  await page.mouse.move(map.x + map.width / 2, map.y + map.height / 3);
  await page.mouse.down();
  await page.mouse.move(map.x + map.width / 2 - 60, map.y + map.height / 3 + 50, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(600);
  const after = await centre(0);
  // (MapLibre waits out a few pixels before a drag, and lets it glide on after.)
  expect(Math.abs(after.x - before.x + 60)).toBeLessThan(15);
  expect(Math.abs(after.y - before.y - 50)).toBeLessThan(15);
  // Zooming in spreads the pins apart.
  const spread = async () => {
    const [a, b] = [await centre(0), await centre(1)];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  const near = await spread();
  await page.mouse.move(map.x + map.width / 2, map.y + map.height / 2);
  await page.mouse.wheel(0, -500);
  await page.waitForTimeout(900);
  expect(await spread()).toBeGreaterThan(near * 1.3);

  // A card in front brings its place to the middle of the map.
  await viewer.locator('.place-map-cards').evaluate((strip) => {
    const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
    strip.scrollTo({ left: items[2].offsetLeft - items[0].offsetLeft, behavior: 'instant' });
  });
  await expect(viewer.locator('.place-map-marker[aria-pressed="true"]')).toHaveText('3');
  await page.waitForTimeout(800);
  expect(Math.abs((await centre(2)).x - map.x - map.width / 2)).toBeLessThan(30);
  await page.screenshot({ path: info.outputPath('viewer-third.png') });

  // Its touches are the map's: the drawer and Life edge swipes never see them.
  expect(
    await viewer.evaluate((overlay) => {
      let seen = 0;
      const count = () => seen++;
      document.addEventListener('touchstart', count);
      const r = overlay.getBoundingClientRect();
      const touch = new Touch({ identifier: 1, target: overlay, clientX: r.right - 10, clientY: r.top + r.height / 2 });
      overlay.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch], changedTouches: [touch] }));
      document.removeEventListener('touchstart', count);
      return seen;
    }),
  ).toBe(0);

  // Escape (or ✕) closes it and lets the live map go.
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  expect(await page.locator('canvas').count()).toBe(canvases);
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await viewer.locator('.place-map-viewer-close').click();
  await expect(viewer).toHaveCount(0);
  expect(errors).toEqual([]);
});

// 「可以做成把一部分的Google map 資訊卡貼在這裡嗎」 (2026-11-29, the space above the
// pin in front circled on the full-screen map): Google's card for the place
// (rating, kind, open or not, call / website / reviews) stands over its pin.
// The web tier's /api/place-info is faked: what the page asks it is recorded.
const GOOGLE = {
  中埔穀倉農創園區: {
    name: '中埔穀倉農創園區',
    address: '606011嘉義縣中埔鄉金蘭村14鄰頂山門 36號',
    point: [23.4472834, 120.4929754],
    rating: 4.2,
    reviews: 3939,
    reviewsUrl: 'https://search.google.com/local/reviews?placeid=ChIJl72Gt4WVbjQRfEgA6CpoQiI',
    category: '旅遊景點',
    phone: '05 239 8798',
    website: { url: 'https://www.facebook.com/profile.php?id=61572427952095', label: 'facebook.com' },
    status: { text: '營業中 · 打烊時間：18:00', spans: [{ start: 0, end: 3, light: '#2b7f3f', dark: '#6dd58c' }] },
    today: ['09:00–18:00'],
    week: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'].map((day, i) => ({
      day,
      hours: i === 3 ? ['休息'] : i === 6 ? ['09:00–12:00', '13:00–18:00'] : ['09:00–18:00'],
      today: i === 0,
    })),
    mapsUrl: 'https://www.google.com/maps/search/?api=1&query=x&query_place_id=ChIJl72Gt4WVbjQRfEgA6CpoQiI',
    summary: '老穀倉改建的文創園區',
    about: '日治時期的穀倉群改建而成，有市集、展覽、農產品館與親子遊戲區。',
    photos: [1, 2, 3].map((n) => `https://lh3.googleusercontent.com/grass-cs/barn-${n}`),
    quotes: [
      '蹓小孩的好地方 還有親子遊樂區 還有文創市集 好逛不貴 停車收費便宜 可折抵',
      '悠閒的地方。嬰兒車友善。裡面有付費遊戲區，展覽。農產品館。廁所很特別。漂亮',
      '裡面目前只有星巴克、餐廳、園藝店跟美術館，建議規劃多一點商店才能吸引人潮',
    ],
    mentions: [
      { text: '穀倉', count: 84 },
      { text: '文創', count: 75 },
      { text: '市集', count: 71 },
      { text: '農產品', count: 60 },
      { text: '檜木', count: 42 },
    ],
  },
  府城市集: {
    name: '府城市集',
    address: '700臺南市中西區民族路二段76號',
    point: [22.997, 120.201],
    rating: 3.9,
    reviews: 87,
    reviewsUrl: 'https://search.google.com/local/reviews?placeid=ChIJx',
    category: null,
    phone: null,
    website: null,
    status: { text: '已打烊 · 開始營業時間：週六 16:00', spans: [{ start: 0, end: 3, light: '#b3261e', dark: '#f2b8b5' }] },
    today: null,
    week: null,
    mapsUrl: 'https://www.google.com/maps/search/?api=1&query=y',
    summary: null,
    about: null,
    // One that does not load: the other has the room.
    photos: ['https://lh3.googleusercontent.com/grass-cs/broken', 'https://lh3.googleusercontent.com/grass-cs/market-1'],
    quotes: [],
    mentions: [],
  },
} as Record<string, Record<string, unknown> & { mapsUrl: string }>;

/** Google's photos: a coloured picture each, numbered; `broken` is not found. */
async function fakeGooglePhotos(page: Page) {
  const asked: string[] = [];
  await page.route('https://lh3.googleusercontent.com/**', (route) => {
    const url = route.request().url();
    asked.push(url);
    if (url.includes('/broken')) return route.fulfill({ status: 404, body: '' });
    const n = Number(url.match(/-(\d+)=/)?.[1] ?? 1);
    const fill = ['#5b7fa6', '#8a6d3b', '#4f7d5a'][(n - 1) % 3];
    return route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="${fill}"/><circle cx="200" cy="150" r="60" fill="#fff" opacity=".35"/></svg>`,
    });
  });
  return asked;
}

async function fakeGoogleCards(page: Page) {
  const asked: Array<Record<string, string>> = [];
  await page.route('**/api/place-info?*', async (route) => {
    const params = Object.fromEntries(new URL(route.request().url()).searchParams);
    asked.push(params);
    await new Promise((done) => setTimeout(done, 150));
    return route.fulfill({ json: { place: GOOGLE[params.name] ?? null } });
  });
  return asked;
}

/** The card over the map, the pressed pin, ✕ and the map: where each lies. */
const cardOverPin = (page: Page) =>
  page.locator('.place-map-viewer').evaluate((overlay) => {
    const box = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, x: r.left + r.width / 2 };
    };
    return {
      card: box(overlay.querySelector('.place-map-info')),
      pin: box(overlay.querySelector('.place-map-marker[aria-pressed="true"] .place-map-marker-shape')),
      close: box(overlay.querySelector('.place-map-viewer-close')),
      cards: box(overlay.querySelector('.place-map-cards')),
      frame: box(overlay),
    };
  });

test("Google's card for the place in front stands over its pin on the full-screen map", async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fakeServices(page);
  await routeApi(page, reply(REPLY));
  const asked = await fakeGoogleCards(page);
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  // Nothing is asked of Google for the map in the transcript.
  expect(asked).toEqual([]);
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });

  const google = viewer.locator('.place-map-info');
  await expect(google).toHaveCount(1);
  await expect(google.locator('.place-map-info-name')).toHaveText('中埔穀倉農創園區');
  await expect(google.locator('.place-map-info-meta')).toHaveText('4.2★★★★★(3,939)旅遊景點');
  await expect(google.locator('.place-map-info-stars')).toHaveAttribute('aria-label', '4.2 顆星');
  await expect(google.locator('.place-map-info-status')).toHaveText('營業中 · 打烊時間：18:00');
  // 營業中 in Google's green for a dark page.
  expect(await google.locator('.place-map-info-mark').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(109, 213, 140)');
  await expect(google.locator('a.place-map-info-main')).toHaveAttribute('href', GOOGLE['中埔穀倉農創園區'].mapsUrl);
  const actions = google.locator('.place-map-info-action');
  await expect(actions).toHaveText(['撥號', '網站', '評論', '更多']);
  expect(await actions.evaluateAll((links) => links.map((a) => [a.getAttribute('href'), a.getAttribute('target'), (a as HTMLElement).offsetHeight]))).toEqual([
    ['tel:052398798', null, 44],
    ['https://www.facebook.com/profile.php?id=61572427952095', '_blank', 44],
    ['https://search.google.com/local/reviews?placeid=ChIJl72Gt4WVbjQRfEgA6CpoQiI', '_blank', 44],
    [null, null, 44],
  ]);
  // Asked with where the map pinned it; every place's card is asked for as the
  // map opens, the one in front first, each once.
  expect(asked[0]).toEqual({ name: '中埔穀倉農創園區', address: '嘉義縣中埔鄉頂山門36號', near: '23.44700,120.49400' });
  await expect.poll(() => asked.map((a) => a.name)).toEqual(['中埔穀倉農創園區', '總爺藝文中心', '府城市集']);

  // Over the pressed pin, centred on it, in sight under ✕ and above the cards.
  await page.waitForTimeout(500);
  let at = await cardOverPin(page);
  expect(Math.abs(at.card!.x - at.pin!.x)).toBeLessThan(1.5);
  expect(at.pin!.top - at.card!.bottom).toBeGreaterThan(2);
  expect(at.pin!.top - at.card!.bottom).toBeLessThan(12);
  expect(at.card!.top).toBeGreaterThanOrEqual(at.close!.bottom + 7);
  expect(at.card!.left).toBeGreaterThanOrEqual(at.frame!.left + 7);
  expect(at.card!.right).toBeLessThanOrEqual(at.frame!.right - 7);
  await page.screenshot({ path: info.outputPath('google-card-dark.png') });

  // It moves with the map.
  const map = (await viewer.locator('.place-map-viewer-map').boundingBox())!;
  await page.mouse.move(map.x + map.width / 2, map.y + map.height * 0.7);
  await page.mouse.down();
  await page.mouse.move(map.x + map.width / 2 + 40, map.y + map.height * 0.7 + 30, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(700);
  const moved = await cardOverPin(page);
  expect(Math.abs(moved.card!.x - moved.pin!.x)).toBeLessThan(1.5);
  expect(moved.card!.x - at.card!.x).toBeGreaterThan(25);

  // The next card: Google knows nothing of 總爺藝文中心, so no card.
  const toCard = (i: number) =>
    viewer.locator('.place-map-cards').evaluate((strip, n) => {
      const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
      strip.scrollTo({ left: items[n].offsetLeft - items[0].offsetLeft, behavior: 'instant' });
    }, i);
  await toCard(1);
  await expect(viewer.locator('.place-map-marker[aria-pressed="true"]')).toHaveText('2');
  await expect(google).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(google).toHaveCount(0);
  expect(asked.map((a) => a.name)).toEqual(['中埔穀倉農創園區', '總爺藝文中心', '府城市集']);

  // The third: rated, closed, only its reviews to open.
  await toCard(2);
  await expect(google.locator('.place-map-info-name')).toHaveText('府城市集');
  await expect(google.locator('.place-map-info-meta')).toHaveText('3.9★★★★★(87)');
  await expect(google.locator('.place-map-info-status')).toHaveText('已打烊 · 開始營業時間：週六 16:00');
  await expect(google.locator('.place-map-info-action')).toHaveText(['評論', '更多']);
  // Brought to the middle a little low, so its card has room above it.
  await page.waitForTimeout(700);
  at = await cardOverPin(page);
  expect(Math.abs(at.pin!.x - (map.x + map.width / 2))).toBeLessThan(30);
  expect(at.card!.top).toBeGreaterThanOrEqual(at.close!.bottom + 7);
  expect(at.pin!.bottom).toBeLessThan(at.cards!.top);
  await page.screenshot({ path: info.outputPath('google-card-closed.png') });

  // A tap on the map elsewhere puts it away; its pin brings it back, not asked again.
  await page.mouse.click(map.x + 30, map.y + map.height * 0.55);
  await expect(google).toHaveCount(0);
  await viewer.locator('.place-map-marker', { hasText: '3' }).click();
  await expect(google.locator('.place-map-info-name')).toHaveText('府城市集');
  // A tap on the card itself does not put it away (its link opens Google Maps).
  await google.locator('.place-map-info-name').evaluate((el) => {
    el.closest('a')!.addEventListener('click', (event) => event.preventDefault(), { once: true });
  });
  await google.locator('.place-map-info-name').click();
  await page.waitForTimeout(200);
  await expect(google).toHaveCount(1);
  expect(asked.filter((a) => a.name === '府城市集')).toHaveLength(1);

  // In light mode, Google's red for a light page.
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  expect(await google.locator('.place-map-info-mark').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(179, 38, 30)');
  await page.screenshot({ path: info.outputPath('google-card-light.png') });

  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("Google's card: its photos and what it is; 更多 opens the rest, scrolling on its own, the map still", async ({ page }, info) => {
  // 「點開資訊可不可以多一點」 (2026-11-29).
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fakeServices(page);
  await routeApi(page, reply(REPLY));
  await fakeGoogleCards(page);
  const photosAsked = await fakeGooglePhotos(page);
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  const google = viewer.locator('.place-map-info');
  await expect(google.locator('.place-map-info-name')).toHaveText('中埔穀倉農創園區');

  // Three photos side by side, edge to edge at its top, each asked for at its size on this screen.
  const photos = google.locator('.place-map-info-photos img');
  await expect(photos).toHaveCount(3);
  await expect.poll(() => photos.evaluateAll((list) => list.every((img) => (img as HTMLImageElement).naturalWidth > 0))).toBe(true);
  const scale = await page.evaluate(() => Math.min(3, Math.max(1, devicePixelRatio)));
  await page.waitForTimeout(400);
  const box = (await google.boundingBox())!;
  const shown = await photos.evaluateAll((list) =>
    list.map((img) => {
      const r = img.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, width: r.width, height: r.height, src: img.getAttribute('src')!, policy: (img as HTMLImageElement).referrerPolicy };
    }),
  );
  shown.forEach((photo, i) => {
    expect(photo.height).toBeCloseTo(92, 0);
    expect(photo.top).toBeCloseTo(box.y + 1, 0);
    expect(photo.policy).toBe('no-referrer');
    const [, base, w, h] = photo.src.match(/^(.*)=w(\d+)-h(\d+)-p-k-no$/)!;
    expect(base).toBe(`https://lh3.googleusercontent.com/grass-cs/barn-${i + 1}`);
    expect(Math.abs(Number(w) / scale - photo.width)).toBeLessThan(2);
    expect(Number(h)).toBe(Math.round(92 * scale));
  });
  expect(shown[0].left).toBeCloseTo(box.x + 1, 0);
  expect(shown[2].right).toBeCloseTo(box.x + box.width - 1, 0);
  // Each asked of Google once (fetched ahead, the card's own are the same).
  expect(photosAsked.filter((url) => url.includes('/barn-'))).toHaveLength(3);
  expect(new Set(photosAsked).size).toBe(photosAsked.length);
  // What it is, under its rating; 更多 among its buttons, the rest not shown yet.
  await expect(google.locator('.place-map-info-summary')).toHaveText('老穀倉改建的文創園區');
  await expect(google.locator('.place-map-info-action')).toHaveText(['撥號', '網站', '評論', '更多']);
  const toggle = google.locator('.place-map-info-toggle');
  const more = google.locator('.place-map-info-more');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(more).toBeHidden();
  await page.waitForTimeout(600);
  let at = await cardOverPin(page);
  expect(at.card!.top).toBeGreaterThanOrEqual(at.close!.bottom + 7);
  expect(at.pin!.bottom).toBeLessThan(at.cards!.top);
  await page.screenshot({ path: info.outputPath('more-closed-dark.png') });

  // 更多: its description, address, the week from today (today marked), review lines, what reviews mention.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toHaveText('收起');
  await expect(more).toBeVisible();
  await expect(google).toHaveCount(1);
  await expect(more.locator('.place-map-info-about')).toHaveText('日治時期的穀倉群改建而成，有市集、展覽、農產品館與親子遊戲區。');
  await expect(more.locator('.place-map-info-address')).toHaveText('606011嘉義縣中埔鄉金蘭村14鄰頂山門 36號');
  await expect(more.locator('.place-map-info-day')).toHaveText([
    '星期日09:00–18:00',
    '星期一09:00–18:00',
    '星期二09:00–18:00',
    '星期三休息',
    '星期四09:00–18:00',
    '星期五09:00–18:00',
    '星期六09:00–12:0013:00–18:00',
  ]);
  await expect(more.locator('.place-map-info-day[aria-current="date"]')).toHaveText('星期日09:00–18:00');
  await expect(more.locator('.place-map-info-quote')).toHaveCount(3);
  await expect(more.locator('.place-map-info-quote').first()).toHaveText('「蹓小孩的好地方 還有親子遊樂區 還有文創市集 好逛不貴 停車收費便宜 可折抵」');
  await expect(more.locator('.place-map-info-mentions')).toHaveText('評論常提到穀倉84文創75市集71農產品60檜木42');
  // The map moves until all of it is in sight, over its pin, the pin above the cards.
  await page.waitForTimeout(700);
  at = await cardOverPin(page);
  expect(at.card!.top).toBeGreaterThanOrEqual(at.close!.bottom + 7);
  expect(Math.abs(at.card!.x - at.pin!.x)).toBeLessThan(1.5);
  expect(at.pin!.bottom).toBeLessThan(at.cards!.top);
  await page.screenshot({ path: info.outputPath('more-open-dark.png') });

  // Taller than its room, it scrolls under a finger on its own; the map stays where it is.
  const room = await more.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight }));
  expect(room.scroll).toBeGreaterThan(room.client + 40);
  const area = (await more.boundingBox())!;
  const touch = await touchscreen(page);
  const from: [number, number] = [area.x + area.width / 2, area.y + area.height - 16];
  await touch.down([from]);
  await touch.move([from], [[from[0], from[1] - 120]], 12);
  await touch.up();
  await page.waitForTimeout(400);
  expect(await more.evaluate((el) => el.scrollTop)).toBeGreaterThan(40);
  const still = await cardOverPin(page);
  expect(Math.abs(still.pin!.top - at.pin!.top)).toBeLessThan(1);
  expect(Math.abs(still.pin!.x - at.pin!.x)).toBeLessThan(1);
  await expect(google).toHaveCount(1);
  // A drag on the photos still moves the map.
  const photo = shown[1];
  const start: [number, number] = [photo.left + photo.width / 2, photo.top + 40];
  await touch.down([start]);
  await touch.move([start], [[start[0] + 50, start[1] + 30]], 8);
  await touch.up();
  await page.waitForTimeout(700);
  expect((await cardOverPin(page)).pin!.x - at.pin!.x).toBeGreaterThan(25);

  const toCard = (i: number) =>
    viewer.locator('.place-map-cards').evaluate((strip, n) => {
      const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
      strip.scrollTo({ left: items[n].offsetLeft - items[0].offsetLeft, behavior: 'instant' });
    }, i);
  // Opened once, the next place's card comes open: 府城市集, Google's address its only more;
  // of its two photos one does not load, and the other has the room.
  await toCard(2);
  await expect(google.locator('.place-map-info-name')).toHaveText('府城市集');
  await expect(google.locator('.place-map-info-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(more.locator('.place-map-info-row')).toHaveText(['700臺南市中西區民族路二段76號']);
  await expect(google.locator('.place-map-info-photos img')).toHaveCount(1);
  await expect.poll(async () => (await google.locator('.place-map-info-photos img').boundingBox())?.width).toBeCloseTo(box.width - 2, 0);
  expect((await google.locator('.place-map-info-photos img').boundingBox())!.height).toBeCloseTo(92, 0);
  // 收起, and the next card comes closed.
  await google.locator('.place-map-info-toggle').click();
  await expect(more).toBeHidden();
  await toCard(0);
  await expect(google.locator('.place-map-info-name')).toHaveText('中埔穀倉農創園區');
  await expect(google.locator('.place-map-info-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(google.locator('.place-map-info-more')).toBeHidden();

  // In light mode, opened.
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await google.locator('.place-map-info-toggle').click();
  await page.waitForTimeout(700);
  await page.screenshot({ path: info.outputPath('more-open-light.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  expect(errors).toEqual([]);
});

// 「如果是日本餐廳的話，可以多一些tabelog 的情報在資訊卡」 (2026-12-02): a
// restaurant in Japan that Tabelog lists has Tabelog's part under Google's
// card, and Tabelog's rows in 更多. Two made-up restaurants in Namba.
const TABELOG_PLACES = [
  { name: '炭火焼 試作屋 難波店', address: '大阪府大阪市中央区千日前2-5-2' },
  { name: 'らーめん 架空堂', address: '大阪府大阪市中央区難波千日前14-18' },
];
const JAPAN_GOOGLE = {
  '炭火焼 試作屋 難波店': {
    ...GOOGLE['府城市集'],
    name: '炭火燒 試作屋 難波店',
    address: '日本〒542-0074 Osaka, Chuo Ward, Sennichimae, 2 Chome−5−2',
    point: [34.6667, 135.5051],
    rating: 4.3,
    reviews: 812,
    category: '燒肉餐廳',
    phone: '+81 6-0000-0000',
    status: { text: '營業中 · 打烊時間：22:00', spans: [{ start: 0, end: 3, light: '#2b7f3f', dark: '#6dd58c' }] },
    photos: [1, 2, 3].map((n) => `https://lh3.googleusercontent.com/grass-cs/grill-${n}`),
    quotes: [],
    tabelog: {
      url: 'https://tabelog.com/tw/osaka/A2701/A270202/27999999/',
      name: '炭火燒 試作屋 難波店',
      alias: '炭火焼 試作屋 難波店',
      score: 3.6,
      reviews: 1234,
      genre: '燒肉、牛舌',
      dinner: '¥4,000–4,999',
      lunch: '¥1,000–1,999',
      station: '近鐵日本橋車站 94m',
      holiday: '星期日',
      awards: ['Tabelog 燒肉 WEST "百名店" 2026入選店', 'The Tabelog Award 2025 Bronze 獲獎店'],
      access: ['從難波站步行6分鐘', '難波Walk 29號出口前'],
      reservation: '可以預訂',
      payment: ['可信用卡付款（VISA，Master，JCB）', '不接受電子貨幣', '接受二維碼支付（PayPay）'],
      seats: '30席',
      smoking: '禁止吸煙',
      titles: ['厚切牛舌值得排隊', '午餐套餐很划算'],
    },
  },
  'らーめん 架空堂': {
    ...GOOGLE['府城市集'],
    name: 'らーめん 架空堂',
    address: '日本〒542-0075 Osaka, Chuo Ward, Nanbasennichimae, 14−18',
    point: [34.6644, 135.5039],
    category: '拉麵店',
    photos: [],
    // New on Tabelog: no score yet, no budgets.
    tabelog: {
      url: 'https://tabelog.com/tw/osaka/A2701/A270202/27999998/',
      name: '拉麵 架空堂',
      alias: 'らーめん 架空堂',
      score: null,
      reviews: 3,
      genre: '拉麵',
      dinner: null,
      lunch: null,
      station: '難波車站 145m',
      holiday: null,
      awards: [],
      access: [],
      reservation: '不可預訂',
      payment: [],
      seats: null,
      smoking: null,
      titles: [],
    },
  },
} as Record<string, Record<string, unknown>>;

test("a restaurant in Japan: Tabelog's part under Google's card, and Tabelog's rows in 更多", async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fakeServices(page);
  PHOTON_AREAS['大阪府'] = { at: [34.6198813, 135.490357], type: 'state' };
  PHOTON_AREAS['大阪市 大阪府'] = { at: [34.6937569, 135.5014539], type: 'city' };
  KNOWN['大阪府大阪市中央区千日前2丁目'] = [34.6667, 135.5051];
  KNOWN['大阪府大阪市中央区難波千日前'] = [34.6644, 135.5039];
  await routeApi(page, reply(`難波：\n\n${block(TABELOG_PLACES)}`));
  await page.route('**/api/place-info?*', (route) => {
    const name = new URL(route.request().url()).searchParams.get('name')!;
    return route.fulfill({ json: { place: JAPAN_GOOGLE[name] ?? null } });
  });
  await page.context().route('https://tabelog.com/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>Tabelog</title>' }),
  );
  await fakeGooglePhotos(page);
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  const google = viewer.locator('.place-map-info');
  await expect(google.locator('.place-map-info-name')).toHaveText('炭火燒 試作屋 難波店');

  // Under Google's part: Tabelog's score and reviews and kind, its awards, the
  // dinner and lunch budgets, the station and the day it closes, a line each.
  const tabelog = google.locator('.place-map-info-tabelog');
  await expect(tabelog.locator('.place-map-info-tabelog-line')).toHaveText([
    'Tabelog★3.60(1,234)燒肉、牛舌',
    '百名店 2026 · Award 2025 Bronze',
    '¥4,000–4,999¥1,000–1,999',
    '近鐵日本橋車站 94m · 公休日 星期日',
  ]);
  await expect(tabelog).toHaveAttribute('href', 'https://tabelog.com/tw/osaka/A2701/A270202/27999999/');
  await expect(tabelog).toHaveAttribute('target', '_blank');
  const budgets = tabelog.locator('.place-map-info-budget [aria-label]');
  await expect(budgets.first()).toHaveAttribute('aria-label', '晚餐預算 ¥4,000–4,999');
  await expect(budgets.nth(1)).toHaveAttribute('aria-label', '午餐預算 ¥1,000–1,999');
  const lines = await tabelog.evaluate((block) => {
    const card = block.closest('.place-map-info')!.getBoundingClientRect();
    return {
      card: card.width,
      block: block.getBoundingClientRect().height,
      lines: [...block.querySelectorAll('.place-map-info-tabelog-line')].map((line) => {
        const r = line.getBoundingClientRect();
        return { height: r.height, right: r.right - card.left, wide: line.scrollWidth > line.clientWidth };
      }),
    };
  });
  // One line each, inside the card; the whole part a 44px target at least.
  for (const line of lines.lines) {
    expect(line.height).toBeLessThan(19);
    expect(line.right).toBeLessThanOrEqual(lines.card);
  }
  expect(lines.block).toBeGreaterThanOrEqual(44);
  await page.waitForTimeout(600);
  const at = await cardOverPin(page);
  expect(at.card!.top).toBeGreaterThanOrEqual(at.close!.bottom + 7);
  expect(at.pin!.bottom).toBeLessThan(at.cards!.top);
  await page.screenshot({ path: info.outputPath('tabelog-dark.png') });

  // 更多: after Google's address, Tabelog's rows under its name.
  await google.locator('.place-map-info-toggle').click();
  const more = google.locator('.place-map-info-more');
  await expect(more).toBeVisible();
  await expect(more.locator('.place-map-info-source')).toHaveText('Tabelog');
  await expect(more.locator('.place-map-info-access')).toHaveText('從難波站步行6分鐘難波Walk 29號出口前');
  await expect(more.locator('.place-map-info-booking')).toHaveText('可以預訂');
  await expect(more.locator('.place-map-info-payment .place-map-info-row-body > div')).toHaveText([
    '可信用卡付款（VISA，Master，JCB）',
    '不接受電子貨幣',
    '接受二維碼支付（PayPay）',
  ]);
  await expect(more.locator('.place-map-info-seats')).toHaveText('30席 · 禁止吸煙');
  await expect(more.locator('.place-map-info-awards .place-map-info-row-body > div')).toHaveText([
    'Tabelog 燒肉 WEST "百名店" 2026入選店',
    'The Tabelog Award 2025 Bronze 獲獎店',
  ]);
  await expect(more.locator('.place-map-info-titles .place-map-info-quote')).toHaveText(['「厚切牛舌值得排隊」', '「午餐套餐很划算」']);
  const order = await more.evaluate((el) => [...el.children].map((child) => child.className.replace('place-map-info-row ', '')));
  expect(order.indexOf('place-map-info-source')).toBeGreaterThan(order.indexOf('place-map-info-address'));
  await page.waitForTimeout(700);
  await page.screenshot({ path: info.outputPath('tabelog-more-dark.png') });

  // A restaurant new on Tabelog: no score or budgets, only what it has.
  await viewer.locator('.place-map-cards').evaluate((strip) => {
    const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
    strip.scrollTo({ left: items[1].offsetLeft - items[0].offsetLeft, behavior: 'instant' });
  });
  await expect(google.locator('.place-map-info-name')).toHaveText('らーめん 架空堂');
  await expect(tabelog.locator('.place-map-info-tabelog-line')).toHaveText(['Tabelog(3)拉麵', '難波車站 145m']);
  await expect(more.locator('.place-map-info-row:not(.place-map-info-address)')).toHaveText(['不可預訂']);
  await google.locator('.place-map-info-toggle').click();

  // In light mode, both.
  await viewer.locator('.place-map-cards').evaluate((strip) => strip.scrollTo({ left: 0, behavior: 'instant' }));
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await expect(google.locator('.place-map-info-name')).toHaveText('炭火燒 試作屋 難波店');
  await page.waitForTimeout(700);
  await page.screenshot({ path: info.outputPath('tabelog-light.png') });
  await google.locator('.place-map-info-toggle').click();
  await page.waitForTimeout(700);
  await page.screenshot({ path: info.outputPath('tabelog-more-light.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);

  // Tabelog's part opens the restaurant on Tabelog.
  const [tab] = await Promise.all([page.context().waitForEvent('page'), google.locator('.place-map-info-tabelog').click()]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe('https://tabelog.com/tw/osaka/A2701/A270202/27999999/');
  await tab.close();
  expect(errors).toEqual([]);
  delete PHOTON_AREAS['大阪府'];
  delete PHOTON_AREAS['大阪市 大阪府'];
  delete KNOWN['大阪府大阪市中央区千日前2丁目'];
  delete KNOWN['大阪府大阪市中央区難波千日前'];
});

test('a card already asked comes with the map in one move, place and card in sight together', async ({ page }, info) => {
  // 「這顯示有點lag」 (2026-11-29, iPhone sideways): the map went to a place and
  // stopped, Google's card came half a second later, its photos after it, and
  // then the map moved again to make room.
  await page.setViewportSize({ width: 951, height: 669 });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fakeServices(page);
  await routeApi(page, reply(REPLY));
  const asked = await fakeGoogleCards(page);
  const photosAsked = await fakeGooglePhotos(page);
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(viewer.locator('.place-map-info-name')).toHaveText('中埔穀倉農創園區');
  // Every place's card asked for as the map opened, and the photos they have.
  await expect.poll(() => asked.length).toBe(3);
  await expect.poll(() => photosAsked.filter((url) => /market-1|broken/.test(url)).length).toBe(2);

  /** Every frame from now for `ms`: the card (name, top), the pressed pin, ✕ and the cards. */
  const watch = (ms: number, then: string) =>
    viewer.evaluate(
      async (overlay, [ms, then]) => {
        const frames: Array<{ t: number; name: string | null; photos: boolean; top: number | null; pin: number; x: number }> = [];
        const t0 = performance.now();
        new Function('overlay', then)(overlay);
        while (performance.now() - t0 < ms) {
          await new Promise((done) => requestAnimationFrame(done));
          const card = overlay.querySelector('.place-map-info');
          const pin = overlay.querySelector('.place-map-marker[aria-pressed="true"] .place-map-marker-shape')!.getBoundingClientRect();
          const imgs = [...overlay.querySelectorAll<HTMLImageElement>('.place-map-info-photos img')];
          frames.push({
            t: Math.round(performance.now() - t0),
            name: card?.querySelector('.place-map-info-name')?.textContent ?? null,
            photos: imgs.length > 0 && imgs.every((img) => img.complete && img.naturalWidth > 0),
            top: card ? card.getBoundingClientRect().top : null,
            pin: pin.bottom,
            x: pin.left + pin.width / 2,
          });
        }
        return frames;
      },
      [ms, then] as const,
    );
  const toCard = (n: number) =>
    `const strip = overlay.querySelector('.place-map-cards');
     const items = strip.querySelectorAll('.place-map-card');
     strip.scrollTo({ left: items[${n}].offsetLeft - items[0].offsetLeft, behavior: 'instant' });`;
  /** Frames in which the pin moved from the one before. */
  const moving = (frames: Awaited<ReturnType<typeof watch>>) =>
    frames.map((f, i) => i > 0 && (Math.abs(f.pin - frames[i - 1].pin) > 0.5 || Math.abs(f.x - frames[i - 1].x) > 0.5));

  // To the third card: its card is up, photos and all, before the map moves,
  // and the map moves once.
  let frames = await watch(1500, toCard(2));
  let moves = moving(frames);
  const first = moves.indexOf(true);
  expect(first).toBeGreaterThan(0);
  expect(frames[first].name).toBe('府城市集');
  expect(frames[first].photos).toBe(true);
  const last = moves.lastIndexOf(true);
  // One move: no frame still in between its first and last.
  const stills = moves.slice(first, last + 1).filter((m) => !m).length;
  expect(stills).toBeLessThanOrEqual(2);
  expect(frames[last].t - frames[first].t).toBeLessThan(700);
  let at = await cardOverPin(page);
  expect(at.card!.top).toBeGreaterThanOrEqual(at.close!.bottom + 7);
  expect(at.pin!.bottom).toBeLessThan(at.cards!.top);
  expect(Math.abs(at.card!.x - at.pin!.x)).toBeLessThan(1.5);
  await page.screenshot({ path: info.outputPath('one-move-closed.png') });

  // 更多 opened, a taller card: back to the first place, still one move, all of it in sight.
  await viewer.locator('.place-map-info-toggle').click();
  await page.waitForTimeout(600);
  frames = await watch(1500, toCard(0));
  moves = moving(frames);
  const from = moves.indexOf(true);
  expect(frames[from].name).toBe('中埔穀倉農創園區');
  expect(frames[from].photos).toBe(true);
  expect(moves.slice(from, moves.lastIndexOf(true) + 1).filter((m) => !m).length).toBeLessThanOrEqual(2);
  expect(frames[moves.lastIndexOf(true)].t - frames[from].t).toBeLessThan(700);
  at = await cardOverPin(page);
  expect(at.card!.top).toBeGreaterThanOrEqual(at.close!.bottom + 7);
  expect(at.pin!.bottom).toBeLessThan(at.cards!.top);
  await page.screenshot({ path: info.outputPath('one-move-open.png') });
  // Nothing was asked twice.
  expect(asked.map((a) => a.name).sort()).toEqual(['中埔穀倉農創園區', '府城市集', '總爺藝文中心'].sort());
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

test("no card where the web tier has none to give (piscord's live map, Google not answering)", async ({ page }) => {
  await fakeServices(page);
  await routeApi(page, reply(REPLY));
  let asked = 0;
  await page.route('**/api/place-info?*', (route) => {
    asked++;
    return route.fulfill({ status: 404, json: { error: 'Not found' } });
  });
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  // Each place asked once as the map opens.
  await expect.poll(() => asked).toBe(3);
  await page.waitForTimeout(300);
  await expect(viewer.locator('.place-map-info')).toHaveCount(0);
  // Not asked again at once when the place comes back (a while later it is).
  await viewer.locator('.place-map-marker', { hasText: '1' }).click();
  await page.waitForTimeout(300);
  expect(asked).toBe(3);
  await expect(viewer.locator('.place-map-info')).toHaveCount(0);
});

// 「每次點開連接都不知道怎麼返回piweb」 (2026-11-30): in the Home Screen app the
// card's 網站 opens in piweb's own viewer, over the map (link-viewer.js); ✕
// comes back to the map as it was, Google's card still over its pin. 評論 and
// the card itself are Google Maps: they still go to its app.
test("in the Home Screen app the card's 網站 opens over the map, and ✕ comes back to it", async ({ page }) => {
  await fakeServices(page);
  await routeApi(page, reply(REPLY));
  const farm = 'https://farm.example/';
  await page.route('**/api/place-info?*', (route) => {
    const name = new URL(route.request().url()).searchParams.get('name') ?? '';
    const place = GOOGLE[name];
    return route.fulfill({
      json: { place: place && { ...place, website: { url: farm, label: 'farm.example' } } },
    });
  });
  await page.route('**/api/link-view?*', (route) =>
    route.fulfill({
      json: { view: { url: farm, mode: 'frame', site: '穀倉農場', title: '中埔穀倉', description: null, image: null, html: null } },
    }),
  );
  await page.context().route('https://farm.example/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8"><h1 id="farm">中埔穀倉</h1>' }),
  );
  await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await card.locator('.place-map-view').click({ position: { x: 22, y: 22 } });
  const map = page.locator('.place-map-viewer');
  await expect(map).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  const google = map.locator('.place-map-info');
  await expect(google.locator('.place-map-info-name')).toHaveText('中埔穀倉農創園區');

  const popups: string[] = [];
  page.context().on('page', (other) => popups.push(other.url()));
  await google.locator('.place-map-info-action', { hasText: '網站' }).click();
  const viewer = page.locator('dialog.link-viewer');
  await expect(viewer).toBeVisible();
  await expect(page.frameLocator('iframe.link-viewer-frame').locator('#farm')).toBeVisible();
  await expect(viewer.locator('.link-viewer-title')).toHaveText('中埔穀倉');
  // Over the map: what is at the middle of the screen is the viewer's.
  expect(
    await page.evaluate(() => !!document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('.link-viewer')),
  ).toBe(true);

  await viewer.locator('.link-viewer-close').click();
  await expect(page.locator('dialog.link-viewer')).toHaveCount(0);
  await expect(map).toBeVisible();
  await expect(google.locator('.place-map-info-name')).toHaveText('中埔穀倉農創園區');
  expect(popups).toEqual([]);

  // 評論 is Google Maps: still its app (a new window here), not the viewer.
  const reviews = page.context().waitForEvent('page');
  await google.locator('.place-map-info-action', { hasText: '評論' }).click();
  expect((await reviews).url()).toContain('search.google.com/local/reviews');
  await expect(page.locator('dialog.link-viewer')).toHaveCount(0);
});

/** Real touches (Chrome's own input: touch-action, scrolling, pointer events). */
async function touchscreen(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Array<[number, number]>) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  const frames = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return {
    async down(points: Array<[number, number]>) {
      await send('touchStart', points);
    },
    /** Every finger from where it is to `to`, in `steps`. */
    async move(from: Array<[number, number]>, to: Array<[number, number]>, steps = 10) {
      for (let i = 1; i <= steps; i++)
        await send(
          'touchMove',
          from.map(([x, y], n) => [x + ((to[n][0] - x) * i) / steps, y + ((to[n][1] - y) * i) / steps]),
        );
      await frames();
    },
    async up() {
      await send('touchEnd', []);
      await frames();
    },
    async tap([x, y]: [number, number]) {
      await send('touchStart', [[x, y]]);
      await send('touchEnd', []);
    },
  };
}

// 「我想操作這個，不影響效能下」 (2026-11-28, the map in a reply circled): the
// map in the transcript moves where it is. A drag any way moves it, two
// fingers pinch it, and a finger on it never scrolls the conversation
// (「操作地圖的時候不要捲動整個chat」); a tap still opens it full screen
// (「點開地圖之後，放大的功能不要拔」). It is a picture until moved, the live map
// made only then, one at a time, and let go (its view kept) once off screen.
test('the map in the transcript moves under the fingers where it is, one live map at a time', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fakeServices(page);
  const more = Array.from({ length: 30 }, (_, i) => `- 備註 ${i + 1}：營業時間以現場公告為準。`).join('\n');
  const second = block([PLACES[2]]);
  await routeApi(page, [
    ...reply(`${REPLY}\n\n${more}`),
    { id: 3, kind: 'message', role: 'user', content: '府城市集在哪？', createdAt: '2026-11-28T01:02:00Z' },
    { id: 4, kind: 'message', role: 'assistant', content: `民族路二段：\n\n${second}\n\n${more}`, createdAt: '2026-11-28T01:03:00Z' },
  ]);
  await open(page);
  const maps = page.locator('#messages .place-map');
  await expect(maps).toHaveCount(2);
  const card = maps.first();
  await card.scrollIntoViewIfNeeded();
  await card.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await page.waitForTimeout(300);
  const fingers = await touchscreen(page);
  const live = page.locator('.place-map-live');
  const pinsAt = () =>
    card.evaluate((el) =>
      [...el.querySelectorAll<HTMLElement>('.place-map-marker')].map((pin) => [parseFloat(pin.style.left), parseFloat(pin.style.top)]),
    );
  const near = (a: number[][], b: number[][], tolerance = 1.5) =>
    a.length === b.length && a.every(([x, y], i) => Math.abs(x - b[i][0]) <= tolerance && Math.abs(y - b[i][1]) <= tolerance);
  const box = (await card.locator('.place-map-view').boundingBox())!;
  const at = (x: number, y: number): [number, number] => [box.x + x, box.y + y];
  const scroller = page.locator('#messages');
  const scrolled = () => scroller.evaluate((el) => el.scrollTop);
  const start = await pinsAt();
  const src = await card.locator('.place-map-image').getAttribute('src');
  // A picture until moved: no WebGL map is held.
  await expect(live).toHaveCount(0);
  expect(await page.locator('#messages canvas').count()).toBe(0);
  // A finger on the map is the map's, in every direction.
  expect(await card.locator('.place-map-view').evaluate((el) => getComputedStyle(el).touchAction)).toBe('none');
  // A resting map holds no scroll for the main thread: nothing on it, or
  // inside it, listens to a touch or the wheel in a way that may cancel.
  const cdp = await page.context().newCDPSession(page);
  const blocking = async () => {
    const found: string[] = [];
    const { result } = await cdp.send('Runtime.evaluate', {
      expression: "[...document.querySelector('#messages .place-map').querySelectorAll('*')]",
    });
    const { result: list } = await cdp.send('Runtime.getProperties', { objectId: result.objectId!, ownProperties: true });
    for (const item of list) {
      if (!item.value?.objectId || !/^\d+$/.test(item.name)) continue;
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: item.value.objectId });
      for (const l of listeners) if (['touchstart', 'touchmove', 'wheel'].includes(l.type) && !l.passive) found.push(l.type);
    }
    return found;
  };
  expect(await blocking()).toEqual([]);

  const view = box;
  const on = at;

  // A drag up the map moves the map with the finger at once (the picture
  // itself, while the live map is made); the conversation stays where it is...
  const top = await scrolled();
  await fingers.down([on(200, 160)]);
  await fingers.move([on(200, 160)], [on(185, 70)], 12);
  expect(near(await pinsAt(), start.map(([x, y]) => [x - 15, y - 90]))).toBe(true);
  await page.screenshot({ path: info.outputPath('inline-dragging.png') });
  await fingers.up();
  expect(await scrolled()).toBe(top);
  // ...and the live map takes over once the finger lifts, showing the same.
  await expect(card).toHaveAttribute('data-live', 'true', { timeout: 5_000 });
  await expect(card.locator('.place-map-live canvas')).toHaveCount(1);
  expect(near(await pinsAt(), start.map(([x, y]) => [x - 15, y - 90]))).toBe(true);
  // Sideways too.
  const moved = await pinsAt();
  await fingers.down([on(200, 110)]);
  await fingers.move([on(200, 110)], [on(120, 150)], 10);
  // (Held still before lifting: a flick would glide on.)
  await page.waitForTimeout(200);
  await fingers.up();
  await page.waitForTimeout(300);
  expect(near(await pinsAt(), moved.map(([x, y]) => [x - 80, y + 40]), 2)).toBe(true);
  expect(await scrolled()).toBe(top);
  await expect(card.locator('.place-map-image')).toBeHidden();
  // (Only while it is live does it listen to the wheel, for a trackpad pinch,
  // as MapLibre's own listeners are there only while its map is.)
  expect(await blocking()).toContain('wheel');

  // A pinch zooms about the fingers: the pins spread three times as far apart.
  const spread = (pins: number[][]) => Math.hypot(pins[0][0] - pins[2][0], pins[0][1] - pins[2][1]);
  const before = await pinsAt();
  await fingers.down([on(170, 120), on(230, 120)]);
  await fingers.move([on(170, 120), on(230, 120)], [on(110, 120), on(290, 120)], 12);
  await fingers.up();
  await page.waitForTimeout(500);
  const pinched = await pinsAt();
  expect(spread(pinched) / spread(before)).toBeGreaterThan(2.7);
  expect(spread(pinched) / spread(before)).toBeLessThan(3.3);
  // (About the fingers' middle: a point there stays.)
  const mid = 200;
  expect(Math.abs((pinched[1][0] - mid) / (before[1][0] - mid) - 3)).toBeLessThan(0.35);

  expect(await scrolled()).toBe(top);

  // A card brought to the front whose place is out of sight brings it in.
  const third = card.locator('.place-map-marker', { hasText: '3' });
  const sight = async () => {
    const [x, y] = (await pinsAt())[2];
    const cardsTop = await card.evaluate((el) => {
      const v = el.querySelector('.place-map-view')!.getBoundingClientRect();
      return el.querySelector('.place-map-cards')!.getBoundingClientRect().top - v.top;
    });
    return x >= 14 && x <= view.width - 14 && y >= 40 && y <= cardsTop;
  };
  if (await sight()) {
    // (Push it out first.)
    await fingers.down([on(100, 100)]);
    await fingers.move([on(100, 100)], [on(380, 100)], 10);
    await fingers.up();
    await page.waitForTimeout(400);
  }
  expect(await sight()).toBe(false);
  await card.locator('.place-map-cards').evaluate((strip) => {
    const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
    strip.scrollTo({ left: items[2].offsetLeft - items[0].offsetLeft, behavior: 'instant' });
  });
  await expect(third).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(sight, { timeout: 3_000 }).toBe(true);
  await page.screenshot({ path: info.outputPath('inline-live.png') });

  // The finger on the map is the map's: the drawer and Life edge swipes never see it.
  expect(
    await card.locator('.place-map-view').evaluate((el) => {
      let seen = 0;
      const count = () => seen++;
      document.addEventListener('touchstart', count);
      const r = el.getBoundingClientRect();
      const touch = new Touch({ identifier: 1, target: el, clientX: r.right - 10, clientY: r.top + 60 });
      el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch], changedTouches: [touch] }));
      document.removeEventListener('touchstart', count);
      return seen;
    }),
  ).toBe(0);
  // Scrolled off screen, the live map lets go; its view stays as the picture.
  const kept = await pinsAt();
  await scroller.evaluate((el) => el.scrollBy(0, 900));
  await expect(live).toHaveCount(0, { timeout: 3_000 });
  await expect(card).not.toHaveAttribute('data-live', 'true');
  expect(await blocking()).toEqual([]);
  const still = await card.locator('.place-map-image').getAttribute('src');
  expect(still).not.toBe(src);
  expect(still).toMatch(/^blob:/);
  expect(near(await pinsAt(), kept)).toBe(true);
  // (A picture of the map, not of an empty canvas: the dark land, #2f3136.)
  const pixel = await card.locator('.place-map-image').evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext('2d')!;
    g.drawImage(img, 0, 0);
    return [...g.getImageData(c.width / 2, c.height / 2, 1, 1).data.slice(0, 3)];
  });
  for (const [got, want] of pixel.map((v, i) => [v, [0x2f, 0x31, 0x36][i]])) expect(Math.abs(got - want)).toBeLessThan(6);
  await card.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  expect(near(await pinsAt(), kept)).toBe(true);
  await page.screenshot({ path: info.outputPath('inline-kept.png') });

  // One live map at a time: moving the second lets the first go.
  await fingers.down([on(200, 110)]);
  await fingers.move([on(200, 110)], [on(150, 110)], 6);
  await fingers.up();
  await expect(card).toHaveAttribute('data-live', 'true', { timeout: 5_000 });
  const other = maps.nth(1);
  await other.evaluate((el) => el.scrollIntoView({ block: 'end' }));
  await expect(other).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  const otherBox = (await other.locator('.place-map-view').boundingBox())!;
  await fingers.down([[otherBox.x + 200, otherBox.y + 80]]);
  await fingers.move([[otherBox.x + 200, otherBox.y + 80]], [[otherBox.x + 140, otherBox.y + 80]], 6);
  await fingers.up();
  await expect(other).toHaveAttribute('data-live', 'true', { timeout: 5_000 });
  await expect(live).toHaveCount(1);
  await expect(card).not.toHaveAttribute('data-live', 'true');

  // A tap anywhere on the map opens it full screen (not the transcript's tap
  // for full-screen reading), and the map in the transcript lets go.
  const appClass = await page.locator('#app').getAttribute('class');
  // (A moment after the drag: a touch on a map still moving stops it rather
  // than opening it, and Chrome sends no click for a tap on a drag's heels.)
  await page.waitForTimeout(1000);
  await fingers.tap([otherBox.x + otherBox.width / 2, otherBox.y + 60]);
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(live).toHaveCount(0);
  expect(await page.locator('#app').getAttribute('class')).toBe(appClass);
  await viewer.locator('.place-map-viewer-close').click();
  await expect(viewer).toHaveCount(0);
  expect(errors).toEqual([]);
});

// iPhone recording, 2026-11-29 (「他會亂移動」, a reply's map on a phone held
// sideways, its cards flung through): the map set off to every place a fling
// passed and was left at one on the way, the card in front another's; and it was
// narrower than its frame, an empty band down its right. The map moves once the
// cards are at rest, to the one they stopped on (full screen, Google is asked of
// that one alone), and fills its frame.
test('a fling through the cards moves the map once they rest, to the card they stopped on', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewportSize({ width: 867, height: 669 });
  await fakeServices(page);
  await routeApi(page, reply(REPLY));
  const asked = await fakeGoogleCards(page);
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await card.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);

  // The map is as wide as its frame (here wider than its height lets 4:3 be).
  const sizes = await card.evaluate((el) => {
    const view = el.querySelector<HTMLElement>('.place-map-view')!;
    const image = el.querySelector<HTMLElement>('.place-map-image')!;
    return { frame: el.clientWidth, view: view.clientWidth, height: view.clientHeight, image: image.getBoundingClientRect().width };
  });
  expect(sizes.frame).toBeGreaterThan(sizes.height * (4 / 3) + 20);
  expect(sizes.view).toBe(sizes.frame);
  expect(Math.abs(sizes.image - sizes.frame)).toBeLessThan(1);
  await page.screenshot({ path: info.outputPath('fling-sideways.png') });

  // Zoomed in on the first place, the other two out of sight.
  const fingers = await touchscreen(page);
  const box = (await card.locator('.place-map-view').boundingBox())!;
  const pinsAt = () =>
    card.evaluate((el) =>
      [...el.querySelectorAll<HTMLElement>('.place-map-marker')].map((pin) => [parseFloat(pin.style.left), parseFloat(pin.style.top)]),
    );
  const cardsTop = await card.evaluate(
    (el) => el.querySelector('.place-map-cards')!.getBoundingClientRect().top - el.querySelector('.place-map-view')!.getBoundingClientRect().top,
  );
  const inSight = ([x, y]: number[]) => x >= 14 && x <= box.width - 14 && y >= 40 && y <= cardsTop;
  const [first] = await pinsAt();
  const on = (x: number, y: number): [number, number] => [box.x + x, box.y + y];
  for (let i = 0; i < 3 && (await pinsAt()).slice(1).some(inSight); i++) {
    const [x, y] = (await pinsAt())[0];
    await fingers.down([on(x - 20, y), on(x + 20, y)]);
    await fingers.move([on(x - 20, y), on(x + 20, y)], [on(x - 60, y), on(x + 60, y)], 10);
    await fingers.up();
    await page.waitForTimeout(500);
  }
  await expect(card).toHaveAttribute('data-live', 'true', { timeout: 5_000 });
  expect((await pinsAt()).map(inSight)).toEqual([true, false, false]);
  expect(first).toBeTruthy();

  // Flung from the first card to the third, past the second.
  const frames = await card.evaluate(async (el) => {
    const strip = el.querySelector<HTMLElement>('.place-map-cards')!;
    const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
    const pins = () => [...el.querySelectorAll<HTMLElement>('.place-map-marker')].map((p) => [parseFloat(p.style.left), parseFloat(p.style.top)]);
    const seen: Array<{ t: number; left: number; pins: number[][]; front: string | null }> = [];
    const t0 = performance.now();
    strip.scrollTo({ left: items[2].offsetLeft - items[0].offsetLeft, behavior: 'smooth' });
    await new Promise<void>((done) => {
      const step = () => {
        seen.push({
          t: performance.now() - t0,
          left: strip.scrollLeft,
          pins: pins(),
          front: el.querySelector('.place-map-marker[aria-pressed="true"]')?.textContent ?? null,
        });
        if (performance.now() - t0 < 2500) requestAnimationFrame(step);
        else done();
      };
      requestAnimationFrame(step);
    });
    return seen;
  });
  const lastMove = frames.findLastIndex((f, i) => i > 0 && f.left !== frames[i - 1].left);
  // (A fling: the strip moved over several frames, the second card in front on the way.)
  expect(lastMove).toBeGreaterThan(5);
  expect(frames.some((f) => f.front === '2')).toBe(true);
  // The map stayed where it was all the while the cards moved...
  const start = frames[0].pins;
  for (const f of frames.slice(0, lastMove + 1))
    expect(f.pins.every(([x, y], i) => Math.abs(x - start[i][0]) < 0.5 && Math.abs(y - start[i][1]) < 0.5)).toBe(true);
  // ...and then went to the third place, the one in front.
  const end = frames.at(-1)!;
  expect(end.front).toBe('3');
  expect(end.pins.map(inSight)[2]).toBe(true);
  expect(await inFront(page)).toEqual({ shown: 2, active: 2, pressed: '3' });
  await page.screenshot({ path: info.outputPath('fling-rested.png') });

  // A swipe let go of, back on the same card, moves nothing.
  const rested = await pinsAt();
  await card.locator('.place-map-cards').evaluate(async (strip) => {
    strip.scrollBy({ left: -60, behavior: 'instant' });
    await new Promise((done) => setTimeout(done, 50));
    strip.scrollBy({ left: 60, behavior: 'instant' });
  });
  await page.waitForTimeout(800);
  expect(await pinsAt()).toEqual(rested);

  // Full screen, a fling back to the first card: its card (asked as the map
  // opened, like every place's, each once) comes, the map takes it to the middle.
  await page.waitForTimeout(1000);
  await fingers.tap(on(22, 22));
  const viewer = page.locator('.place-map-viewer');
  await expect(viewer).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(viewer.locator('.place-map-info-name')).toHaveText('府城市集');
  await viewer.locator('.place-map-cards').evaluate((strip) => strip.scrollTo({ left: 0, behavior: 'smooth' }));
  await expect(viewer.locator('.place-map-info-name')).toHaveText('中埔穀倉農創園區', { timeout: 5_000 });
  await expect(viewer.locator('.place-map-marker[aria-pressed="true"]')).toHaveText('1');
  await page.waitForTimeout(700);
  expect(asked.map((a) => a.name)).toEqual(['府城市集', '總爺藝文中心', '中埔穀倉農創園區']);
  const middle = await viewer.evaluate((overlay) => {
    const pin = overlay.querySelector('.place-map-marker[aria-pressed="true"]')!.getBoundingClientRect();
    const frame = overlay.getBoundingClientRect();
    return pin.left + pin.width / 2 - (frame.left + frame.width / 2);
  });
  expect(Math.abs(middle)).toBeLessThan(30);
  await page.screenshot({ path: info.outputPath('fling-full-screen.png') });
  await page.keyboard.press('Escape');
  expect(errors).toEqual([]);
});

// iPhone recording, 2026-11-28 (「他不會自己切」): two toy factories on neighbouring
// streets; the second line held two addresses and a 鄰, so nothing found it and a
// swipe to its card left the map as it was. Its street is found now, and the two
// pins stand apart, the one in front standing out.
test('a swipe to the next card moves the map to that place, even one of two on neighbouring streets', async ({ page }, info) => {
  const { lookups } = await fakeServices(page);
  KNOWN['嘉義縣民雄鄉興南村工業五路'] = [23.51968, 120.43309];
  KNOWN['嘉義縣民雄鄉興南村工業一路'] = [23.51923, 120.43305];
  const factories = [
    { name: 'KHTOY 金興玩具旗艦館（金興玩具一廠）', address: '嘉義縣民雄鄉興南村工業五路5號' },
    { name: '金興玩具二廠', address: '嘉義縣民雄鄉興南村3鄰工業一路6之6號、工業五路3號' },
  ];
  await routeApi(page, reply(`民雄的兩間廠：\n\n${block(factories)}`));
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  expect(lookups.map((l) => l.q)).toContain('嘉義縣民雄鄉興南村工業一路');
  expect(lookups.map((l) => l.q).some((q) => q.includes('3鄰工業一路') && !q.includes('號'))).toBe(false);

  const pins = await pinTips(page);
  expect(pins.map((p) => p.n)).toEqual(['1', '2']);
  expect(Math.hypot(pins[0].x - pins[1].x, pins[0].y - pins[1].y)).toBeGreaterThan(26);
  const opacity = (n: string) =>
    card.locator('.place-map-marker', { hasText: n }).evaluate((el) => Number(getComputedStyle(el).opacity));
  expect(await inFront(page)).toEqual({ shown: 0, active: 0, pressed: '1' });
  await expect.poll(() => opacity('2')).toBeLessThan(0.6);

  await card.locator('.place-map-cards').evaluate((strip) => {
    const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
    strip.scrollTo({ left: items[1].offsetLeft - items[0].offsetLeft, behavior: 'instant' });
  });
  await expect.poll(() => inFront(page)).toEqual({ shown: 1, active: 1, pressed: '2' });
  await expect.poll(() => opacity('1')).toBeLessThan(0.6);
  await expect.poll(() => opacity('2')).toBe(1);
  await expect(card.locator('.place-map-lost')).toBeHidden();
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('neighbouring-streets.png') });
});

test('a place found nowhere keeps its row without a pin; none found leaves the list', async ({ page }) => {
  const { lookups } = await fakeServices(page);
  const unknown = { name: '不存在的地方', address: '' };
  await routeApi(page, [
    ...reply(`兩個地方：\n\n${block([PLACES[1], unknown])}`),
    { id: 3, kind: 'message', role: 'user', content: '那這個呢？', createdAt: '2026-11-28T01:02:00Z' },
    { id: 4, kind: 'message', role: 'assistant', content: `找不到：\n\n${block([{ name: '查無此處', address: '' }])}`, createdAt: '2026-11-28T01:03:00Z' },
  ]);
  await open(page);
  const [some, none] = [page.locator('#messages .place-map').first(), page.locator('#messages .place-map').last()];
  await expect(some).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(some.locator('.place-map-marker')).toHaveText(['1']);
  await expect(some.locator('.place-map-card').nth(1)).toHaveAttribute('data-unlocated', 'true');
  // Swiped to, the card with no pin says so over the map; back on a pin, it goes.
  await expect(some.locator('.place-map-lost')).toBeHidden();
  const swipeTo = (i: number) =>
    some.locator('.place-map-cards').evaluate((strip, n) => {
      const items = strip.querySelectorAll<HTMLElement>('.place-map-card');
      strip.scrollTo({ left: items[n].offsetLeft - items[0].offsetLeft, behavior: 'instant' });
    }, i);
  await swipeTo(1);
  await expect(some.locator('.place-map-lost')).toBeVisible();
  await expect(some.locator('.place-map-lost')).toHaveText('地圖上找不到這個地點');
  await swipeTo(0);
  await expect(some.locator('.place-map-lost')).toBeHidden();
  await expect(some.locator('.place-map-card-main').nth(1)).toHaveAttribute('href', searchUrl(unknown));
  await expect(none).toHaveAttribute('data-state', 'list', { timeout: 15_000 });
  await expect(none.locator('.place-map-view')).toBeHidden();
  await expect(none.locator('.place-map-card-main')).toHaveText(['1查無此處']);
  await expect(none.locator('.place-map-card-main')).toBeVisible();
  const asked = lookups.map((l) => l.q);
  expect(asked).toEqual(expect.arrayContaining(['不存在的地方', '查無此處']));
  expect(asked).not.toContain('總爺藝文中心'); // Photon knew it
});

// Life, 2026-12-02 (「另外他載入地圖太久了」, ten eel restaurants in Tokyo): the
// map took 11 s. Photon refused most of the thirty lookups sent at once, and
// Nominatim answers one a second; each place was pinned on its district's
// middle. The page's server asks Google for every place at once
// (/api/place-point); only a place Google does not pin is looked up by Photon
// and Nominatim, as before.
test('Google pins every place at once; only a place it does not pin is looked up by Photon and Nominatim', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const { lookups, photon, areas } = await fakeServices(page);
  await routeApi(page, reply(REPLY));
  const GOOGLE: Record<string, [number, number]> = {
    中埔穀倉農創園區: [23.4472834, 120.4929754],
    府城市集: [22.9971, 120.2012],
  };
  const pointsAsked: Array<{ name: string; address: string; at: number }> = [];
  await page.route('**/api/place-point?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const name = params.get('name') ?? '';
    pointsAsked.push({ name, address: params.get('address') ?? '', at: Date.now() });
    return route.fulfill({ json: { point: GOOGLE[name] ?? null } });
  });
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  await expect(card.locator('.place-map-marker')).toHaveText(['1', '2', '3']);
  // Every place asked of Google, by its name and address, together.
  expect(pointsAsked.map(({ name, address }) => ({ name, address }))).toEqual(PLACES);
  expect(pointsAsked.at(-1)!.at - pointsAsked[0].at).toBeLessThan(500);
  // Only 總爺藝文中心 (Google had no one place there): its name by Photon,
  // within its city, its street by Nominatim alongside; nothing of the places
  // Google pinned.
  expect(photon.map((p) => p.q)).toEqual(['總爺藝文中心']);
  expect([...new Set(areas.map((a) => a.q))]).toEqual(['臺南市']);
  expect(lookups.map((l) => l.q)).toEqual(placeQueries(PLACES[1]).addresses.slice(0, lookups.length));
  expect(lookups.length).toBeLessThanOrEqual(1);
  // North to south, as Google and Photon put them.
  const tips = await pinTips(page);
  expect(tips[0].y).toBeLessThan(tips[1].y);
  expect(tips[1].y).toBeLessThan(tips[2].y);
  // Kept in this browser: the next page asks no one.
  await page.reload();
  await expect(page.locator('#messages .place-map')).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
  expect(pointsAsked).toHaveLength(3);
  expect(photon).toHaveLength(1);
  expect(lookups.length).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});

// Life, 2026-11-28 (「這個標錯了」, a phone screenshot): Taipei hot-pot places,
// and 「詹記麻辣鍋 | 台北市萬華區西門大世界美食街」 pinned in San Francisco. Photon
// had not answered for it, Nominatim knew no such street, and Nominatim's name
// search found a memorial in San Francisco's Chinatown; the map spread over the
// world. A name found far from its address's city is another place of that
// name: the street is used, or no pin.
test('a name found far from where its address is gets no pin there', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const { lookups } = await fakeServices(page);
  PHOTON_KNOWN['赤崁樓'] = [22.9975, 120.2025];
  PHOTON_KNOWN['同名小吃'] = [34.6937, 135.5023]; // one in Osaka
  PHOTON_KNOWN['只有名字'] = [37.7749, -122.4194]; // one in San Francisco
  PHOTON_DOWN.add('詹記麻辣鍋');
  KNOWN['詹記麻辣鍋'] = [37.7919637, -122.405249]; // the memorial
  const places = [
    { name: '赤崁樓', address: '臺南市中西區民族路二段212號' },
    { name: '詹記麻辣鍋', address: '台北市萬華區西門大世界美食街' },
    { name: '同名小吃', address: '臺南市中西區民族路二段' },
    { name: '只有名字', address: '' },
  ];
  await routeApi(page, reply(`吃的：\n\n${block(places)}`));
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  // San Francisco was asked (Photon was down) and not taken; Osaka's 同名小吃
  // gave way to its street; a name with no address is not taken far from the
  // other places' cities.
  expect(lookups.map((l) => l.q)).toContain('詹記麻辣鍋');
  await expect(card.locator('.place-map-marker')).toHaveText(['1', '3']);
  for (const i of [1, 3]) await expect(card.locator('.place-map-card').nth(i)).toHaveAttribute('data-unlocated', 'true');
  // Both pins in Tainan, 同名小吃 on its street: the map is of a street, not of the world.
  const points = await page.evaluate(async (list) => (await import('/place-map.js')).locateAll(list), places);
  expect(points).toEqual([[22.9975, 120.2025], null, [22.997, 120.201], null]);
  expect(errors).toEqual([]);
  for (const name of ['赤崁樓', '同名小吃', '只有名字']) delete PHOTON_KNOWN[name];
  delete KNOWN['詹記麻辣鍋'];
  PHOTON_DOWN.clear();
});

// piscord, 2026-12-01 (「點開地點後沒有跑出詳細的資訊卡」, places in Namba): the
// yakiniku shop's name found the chain's Shinjuku shop, and 大阪府 (a state to
// Photon, 600 km) let Tokyo count; the sushi bar was found nowhere, since
// OpenStreetMap knows no Japanese block numbers. A Japanese name counts within
// its city, and the address is looked up by its 丁目, then its district.
test('a Japanese address: the name counts within its city, the address by its 丁目 or district', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const { lookups, areas } = await fakeServices(page);
  PHOTON_KNOWN['新宿焼肉 牛たんの檸檬 大阪本店'] = [35.6959661, 139.6980806]; // the Shinjuku shop
  PHOTON_AREAS['大阪府'] = { at: [34.6198813, 135.490357], type: 'state' };
  PHOTON_AREAS['大阪市 大阪府'] = { at: [34.6937569, 135.5014539], type: 'city' };
  KNOWN['大阪府大阪市中央区千日前2丁目'] = [34.6661707, 135.5042764];
  KNOWN['大阪府大阪市中央区難波千日前'] = [34.6643444, 135.5038988];
  const places = [
    { name: '寿し炉端 喜多郎寿し', address: '大阪府大阪市中央区難波千日前14-18' },
    { name: '新宿焼肉 牛たんの檸檬 大阪本店', address: '大阪府大阪市中央区千日前2-5-2 日本一歯科センタービル 1F' },
  ];
  await routeApi(page, reply(`難波：\n\n${block(places)}`));
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  await expect(card.locator('.place-map-marker')).toHaveText(['1', '2']);
  const points = await page.evaluate(async (list) => (await import('/place-map.js')).locateAll(list), places);
  expect(points).toEqual([
    [34.6643444, 135.5038988],
    [34.6661707, 135.5042764],
  ]);
  expect(areas.map((a) => a.q)).toContain('大阪市 大阪府');
  // 14-18 is not a 丁目 here: asked, found nothing, then the district.
  expect(lookups.map((l) => l.q)).toEqual(
    expect.arrayContaining(['大阪府大阪市中央区難波千日前14丁目', '大阪府大阪市中央区難波千日前']),
  );
  expect(errors).toEqual([]);
  delete PHOTON_KNOWN['新宿焼肉 牛たんの檸檬 大阪本店'];
  delete PHOTON_AREAS['大阪府'];
  delete PHOTON_AREAS['大阪市 大阪府'];
  delete KNOWN['大阪府大阪市中央区千日前2丁目'];
  delete KNOWN['大阪府大阪市中央区難波千日前'];
});

test('with Photon not answering at all, the city is asked of Nominatim before a name is taken', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const { lookups } = await fakeServices(page);
  PHOTON_DOWN.add('*');
  KNOWN['詹記麻辣鍋'] = [37.7919637, -122.405249]; // the memorial in San Francisco
  KNOWN['台北市'] = [25.0375, 121.5637];
  KNOWN['某某鍋物'] = [25.0478, 121.5170]; // by Taipei Main Station
  const places = [
    { name: '詹記麻辣鍋', address: '台北市萬華區西門大世界美食街' },
    { name: '某某鍋物', address: '台北市中正區沒有這條路' },
    // Only a city: not pinned on the city's centre (three were, stacked).
    { name: '青花驕麻辣鍋', address: '台北市' },
  ];
  await routeApi(page, reply(`吃的：\n\n${block(places)}`));
  await open(page);
  const card = page.locator('#messages .place-map');
  await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 20_000 });
  await expect(card.locator('.place-map-marker')).toHaveText(['2']);
  for (const i of [0, 2]) await expect(card.locator('.place-map-card').nth(i)).toHaveAttribute('data-unlocated', 'true');
  expect(lookups.map((l) => l.q)).toEqual(expect.arrayContaining(['詹記麻辣鍋', '某某鍋物', '台北市']));
  expect(errors).toEqual([]);
  for (const name of ['詹記麻辣鍋', '台北市', '某某鍋物']) delete KNOWN[name];
  PHOTON_DOWN.clear();
});

test.describe('a streaming reply', () => {
  let server: Server;
  let port = 0;
  const clients: ServerResponse[] = [];
  test.beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
      res.write('retry: 60000\n\n');
      clients.push(res);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as { port: number }).port;
  });
  test.afterAll(async () => {
    for (const client of clients) client.end();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const send = (event: string, data: unknown) => {
    for (const client of clients) client.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  test('looks up only the places as written, never a half-written line', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const { lookups, photon, areas } = await fakeServices(page);
    await routeApi(page, reply(REPLY).slice(0, 1), port);
    await open(page);
    await expect.poll(() => clients.length).toBeGreaterThan(0);

    send('busy', { busy: true });
    // The model writes the block a few characters at a time, stopping for a
    // moment mid-place as models do.
    let text = '';
    for (const piece of REPLY.match(/[\s\S]{1,6}/g)!) {
      text += piece;
      send('partial', { content: text, thinking: '' });
      await page.waitForTimeout(text.endsWith('總爺藝') || text.endsWith('民族路') ? 420 : 40);
    }
    await page.waitForTimeout(300);
    send('event', { id: 2, kind: 'message', role: 'assistant', content: REPLY, createdAt: '2026-11-28T01:01:00Z' });
    send('busy', { busy: false });

    const card = page.locator('#messages .place-map');
    await expect(card).toHaveAttribute('data-state', 'ready', { timeout: 15_000 });
    await expect(card.locator('.place-map-marker')).toHaveText(['1', '2', '3']);
    const whole = new Set(PLACES.flatMap((p) => Object.values(placeQueries(p)).flat()));
    for (const { q } of [...lookups, ...photon, ...areas]) expect(whole.has(q), q).toBe(true);
    expect(errors).toEqual([]);
  });
});

// piscord (the Discord bridge) posts a ```map block as a picture with buttons
// that move it (「我想要讓discord 也可以操作…操作地圖」, 2026-11-28), drawn with
// placeMapStill on its snapshot page. Its contract: the pins and the card of
// the place in front, and a camera whose centre stays the middle above the
// card, so a press can build on the last.
test('a still for Discord: pins, the card in front, and a camera the next press builds on', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fakeServices(page);
  await routeApi(page, []);
  await open(page);
  const result = await page.evaluate(async () => {
    const { placeMapStill } = await import('/place-map.js');
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:400px';
    document.body.append(host);
    const places = [
      { name: '中埔穀倉農創園區', address: '嘉義縣中埔鄉頂山門36號', point: [23.4227, 120.5225] },
      { name: '不存在的地方', address: '', point: null },
      { name: '赤崁樓', address: '臺南市中西區民族路二段212號', point: [22.9975, 120.2025] },
    ];
    const look = () => ({
      pins: [...host.querySelectorAll('.place-map-marker')].map((pin) => [pin.textContent, pin.getAttribute('aria-pressed')]),
      card: host.querySelector('.place-map-card[data-active] .place-map-name')?.textContent,
      cardsShown: [...host.querySelectorAll('.place-map-card')].filter((c) => getComputedStyle(c).display !== 'none').length,
      lost: !host.querySelector('.place-map-lost')!.hidden,
      canvas: Boolean(host.querySelector('canvas')),
    });
    const all = await placeMapStill(host, places, {});
    const first = { ...look(), camera: all.camera };
    all.remove();
    const there = await placeMapStill(host, places, { selected: 2, camera: { place: 2, zoom: 12 } });
    const second = { ...look(), camera: there.camera };
    there.remove();
    // The same camera again, a step closer: the place stays in the middle.
    const closer = await placeMapStill(host, places, { selected: 2, camera: { center: second.camera.center, zoom: 13 } });
    // Where the pin's tip stands, against the middle above the card.
    const tip = host.querySelector('.place-map-marker[aria-pressed="true"]')!.getBoundingClientRect();
    const cards = host.querySelector('.place-map-cards')!.getBoundingClientRect();
    const third = { ...look(), camera: closer.camera, tip: [tip.left + tip.width / 2, tip.bottom], above: cards.top };
    closer.remove();
    const none = await placeMapStill(host, places, { selected: 1, camera: third.camera });
    const fourth = look();
    none.remove();
    return { first, second, third, fourth };
  });
  expect(result.first).toMatchObject({
    pins: [['1', 'true'], ['3', 'false']],
    card: '中埔穀倉農創園區',
    cardsShown: 1,
    lost: false,
    canvas: true,
  });
  // Every place in one frame: the camera lies between them.
  expect(result.first.camera.center[1]).toBeLessThan(23.4227);
  expect(result.first.camera.center[1]).toBeGreaterThan(22.9975);
  expect(result.second).toMatchObject({ pins: [['1', 'false'], ['3', 'true']], card: '赤崁樓' });
  expect(result.second.camera.zoom).toBeCloseTo(12, 6);
  expect(result.second.camera.center[0]).toBeCloseTo(120.2025, 6);
  expect(result.second.camera.center[1]).toBeCloseTo(22.9975, 6);
  expect(result.third.camera.zoom).toBeCloseTo(13, 6);
  expect(result.third.camera.center[0]).toBeCloseTo(120.2025, 6);
  // The tip stands mid-way across, half-way down what the card leaves.
  expect(Math.abs(result.third.tip[0] - 320)).toBeLessThan(1.5);
  expect(Math.abs(result.third.tip[1] - (result.third.above - 10) / 2)).toBeLessThan(6);
  // A place with no pin in front: its card, and a word that it is not on the map.
  expect(result.fourth).toMatchObject({ card: '不存在的地方', lost: true });
  expect(errors).toEqual([]);
});
