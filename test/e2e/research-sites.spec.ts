import { expect, test, type Page } from 'playwright/test';

// 2026-12-14 「research 這邊…他在爬過的網站都做一個類似動畫，就有點像是飄過去…讓人家知道說他其實
// 已經正在爬這麼多網站」: research's progress rows are the sites it is reading. Only the newest row of
// a run is drawn, as one line: while the run is watched it drifts left in a loop, so every site passes by.
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/app.css"></head>
<body><div class="messages" id="messages" style="display:block"></div>
<script type="module">
  import { buildResearchSites, parseResearchSites } from '/research-sites.js';
  const host = document.getElementById('messages');
  window.__parse = parseResearchSites;
  window.__call = () => {
    const call = document.createElement('details');
    call.className = 'event tool';
    call.innerHTML = '<summary><span class="event-chevron">›</span><span class="label">🔧 research</span></summary>';
    host.append(call);
  };
  // What app.js does with a tool-progress row: the sites line, else plain text.
  window.__row = (content, options) => {
    const event = { kind: 'tool_result', role: 'tool-progress', content, createdAt: new Date().toISOString() };
    let node = buildResearchSites(event, options);
    if (!node) {
      node = document.createElement('div');
      node.className = 'tool-progress';
      node.textContent = content;
    }
    host.append(node);
    return Boolean(node.classList.contains('research-sites'));
  };
  window.__ready = true;
</script></body></html>`;

const HOSTS = [
  'walkerplus.com', 'timeout.com', 'gotokyo.org', 'tokyocheapo.com', 'jw-webmagazine.com',
  'enjoytokyo.jp', 'rurubu.jp', 'jalan.net', 'tabelog.com', 'livejapan.com',
  'japan-guide.com', 'tokyo-skytree.jp', 'midtown-hibiya.jp', 'roppongihills.com', 'marunouchi.com',
];
/** The row the worker writes when `open` sites were opened and the first `read` of them are read. */
const row = (open: number, read: number, { searches = '2/4', done = false, failed = [] as number[] } = {}) =>
  `🌐 網站 ${read}/${open} · 搜尋 ${searches}${done ? ' · 完成' : ''}` +
  (open
    ? '\n' + HOSTS.slice(0, open).map((h, i) => (failed.includes(i) ? '✗' : i < read ? '✓' : '…') + h).join(' ')
    : '');

const add = (page: import('playwright/test').Page, content: string, options?: { live?: boolean }) =>
  page.evaluate(([c, o]) => (window as any).__row(c, o), [content, options] as const);
const shown = (page: import('playwright/test').Page) => page.locator('.research-sites:visible');
/** Left edge of every site of the shown row, relative to the line's window. */
const lefts = (page: import('playwright/test').Page) =>
  shown(page).evaluate((rowNode) => {
    const frame = rowNode.querySelector('.research-sites-window')!.getBoundingClientRect();
    return [...rowNode.querySelectorAll('.research-site:not(.copy)')].map((s) => Math.round(s.getBoundingClientRect().left - frame.left));
  });

test.use({ viewport: { width: 390, height: 844 } });

test.beforeEach(async ({ page }) => {
  await page.route('**/__research-sites', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }));
  await page.goto('/__research-sites');
  await page.waitForFunction(() => (window as any).__ready === true);
  await page.evaluate(() => (window as any).__call());
});

test('only the newest row of a run is drawn, with its count and every site', async ({ page }) => {
  expect(await add(page, row(0, 0, { searches: '0/4' }))).toBe(true);
  await expect(shown(page)).toHaveCount(1);
  await expect(shown(page).locator('.research-sites-count')).toHaveText('🔎 搜尋中 0/4');
  await expect(shown(page).locator('.research-sites-window')).toHaveCount(0);

  await add(page, row(3, 1));
  await add(page, row(5, 2, { searches: '3/4' }));
  await expect(page.locator('.research-sites')).toHaveCount(3);
  await expect(shown(page)).toHaveCount(1);
  await expect(shown(page).locator('.research-sites-count')).toHaveText('🌐 讀網站 2/5 · 搜尋 3/4');
  await expect(shown(page).locator('.research-site:not(.copy)')).toHaveText(HOSTS.slice(0, 5));
  await expect(shown(page).locator('.research-site.ok:not(.copy)')).toHaveCount(2);
  await expect(shown(page).locator('.research-site.loading:not(.copy)')).toHaveCount(3);

  await add(page, row(5, 5, { searches: '4/4', done: true, failed: [3] }));
  await expect(shown(page).locator('.research-sites-count')).toHaveText('🌐 讀了 4 個網站 · 4 個搜尋（1 個沒讀到）');
  await expect(shown(page).locator('.research-site.failed')).toHaveText(['tokyocheapo.com']);
  // The last row stands still, from the first site.
  await expect(shown(page)).not.toHaveClass(/drifting/);
  await expect(shown(page).locator('.research-site.copy')).toHaveCount(0);
  await expect.poll(async () => (await lefts(page))[0]).toBe(0);
  // A row is not an `.event`: the running-tool clock reads the last .event as "finished".
  await expect(page.locator('.event')).toHaveCount(1);
});

test('a still line that does not fit fades out at the right and never widens the page', async ({ page }, info) => {
  await add(page, row(3, 0), { live: false });
  expect((await lefts(page))[0]).toBe(0);
  await expect(shown(page)).not.toHaveClass(/overflowing/);

  await add(page, row(15, 9), { live: false });
  await expect(shown(page)).toHaveClass(/overflowing/);
  await expect(shown(page)).not.toHaveClass(/drifting/);
  expect((await lefts(page))[0]).toBe(0);
  const box = await shown(page).locator('.research-sites-window').boundingBox();
  const last = await shown(page).locator('.research-site').last().boundingBox();
  expect(last!.x).toBeGreaterThan(box!.x + box!.width);
  expect(await shown(page).locator('.research-sites-window').evaluate((n) => getComputedStyle(n).maskImage || getComputedStyle(n).webkitMaskImage)).toContain('linear-gradient');
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);
  expect(box!.height).toBeLessThan(24);

  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await page.screenshot({ path: info.outputPath(`sites-${theme}.png`), clip: { x: 0, y: 0, width: 390, height: 110 } });
  }
});

/** Adds a row, then every frame for `ms`: the left edge of the first site and of its copy, and the time. */
const sample = (page: import('playwright/test').Page, content: string, ms: number) =>
  page.evaluate(
    ([c, duration]) =>
      new Promise<Array<{ t: number; first: number; copy: number | null }>>((resolve) => {
        (window as any).__row(c, { live: true });
        const out: Array<{ t: number; first: number; copy: number | null }> = [];
        const started = performance.now();
        const tick = () => {
          const rowNode = [...document.querySelectorAll('.research-sites')].at(-1)!;
          const frame = rowNode.querySelector('.research-sites-window')!.getBoundingClientRect();
          const first = rowNode.querySelector('.research-site')!.getBoundingClientRect().left - frame.left;
          const copy = rowNode.querySelector('.research-site.copy');
          out.push({ t: performance.now() - started, first, copy: copy ? copy.getBoundingClientRect().left - frame.left : null });
          if (performance.now() - started < duration) requestAnimationFrame(tick);
          else resolve(out);
        };
        requestAnimationFrame(tick);
      }),
    [content, ms] as const,
  );
/** px a second between two samples. */
const speed = (a: { t: number; first: number }, b: { t: number; first: number }) => ((a.first - b.first) / (b.t - a.t)) * 1000;

test('a watched run drifts left at a steady pace, and the next row carries on from where it was', async ({ page }) => {
  // Few sites fit: nothing drifts, the new ones fade in where they stand.
  const few = await sample(page, row(2, 0), 500);
  expect(Math.round(few.at(-1)!.first)).toBe(0);
  await expect(shown(page)).not.toHaveClass(/drifting/);

  const one = await sample(page, row(6, 0), 1000);
  await expect(shown(page)).toHaveClass(/drifting/);
  // Starts from the first site (where the still line stood) and only moves left, about 110 px/s.
  const drifting = one.filter((f) => f.copy !== null);
  expect(drifting[0].first).toBeGreaterThan(-12);
  for (let i = 1; i < drifting.length; i++) expect(drifting[i].first).toBeLessThanOrEqual(drifting[i - 1].first + 0.5);
  expect(speed(drifting[0], drifting.at(-1)!)).toBeGreaterThan(95);
  expect(speed(drifting[0], drifting.at(-1)!)).toBeLessThan(125);
  // The copy follows one loop behind, so the line never runs out.
  expect(drifting.at(-1)!.copy! - drifting.at(-1)!.first).toBeGreaterThan(390);

  // A row with more sites: same pace, no jump back to the start.
  const before = one.at(-1)!;
  const two = await sample(page, row(12, 4), 800);
  const carried = two.filter((f) => f.copy !== null);
  expect(carried[0].first).toBeLessThan(before.first + 0.5);
  expect(before.first - carried[0].first).toBeLessThan(40);
  expect(speed(carried[0], carried.at(-1)!)).toBeGreaterThan(95);
  expect(speed(carried[0], carried.at(-1)!)).toBeLessThan(125);
  await expect(page.locator('.research-sites:visible')).toHaveCount(1);
  await expect(shown(page).locator('.research-site:not(.copy)')).toHaveText(HOSTS.slice(0, 12));
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);

  // The last row stops the drift.
  await add(page, row(12, 12, { searches: '4/4', done: true }), { live: true });
  await expect(shown(page)).not.toHaveClass(/drifting/);
  await expect.poll(async () => (await lefts(page))[0]).toBe(0);
});

test('rows from history and reduced motion are drawn still', async ({ page }) => {
  await add(page, row(6, 0), { live: false });
  await add(page, row(12, 4), { live: false });
  const animations = () => page.evaluate(() => document.getAnimations().length);
  await page.waitForTimeout(100);
  expect(await animations()).toBe(0);
  await expect(shown(page)).not.toHaveClass(/drifting/);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await add(page, row(15, 4), { live: true });
  await page.waitForTimeout(100);
  expect(await animations()).toBe(0);
  await expect(shown(page)).not.toHaveClass(/drifting/);
  await expect(shown(page).locator('.research-site.copy')).toHaveCount(0);
});

test('any other progress row stays plain text', async ({ page }) => {
  expect(await add(page, '📋 [步驟 1/8] 規劃動作: click "API"')).toBe(false);
  expect(await add(page, '1.2s 🌐 讀 a.example、b.example')).toBe(false);
  expect(await page.evaluate(() => (window as any).__parse('🌐 網站 x/5 · 搜尋 1/4'))).toBeNull();
  expect(await page.evaluate(() => (window as any).__parse('🌐 網站 1/2 · 搜尋 1/4\n✓a.example …b.example ?c.example'))).toEqual({
    settled: 1, total: 2, searchesDone: 1, searches: 4, done: false,
    sites: [{ host: 'a.example', state: 'ok' }, { host: 'b.example', state: 'loading' }],
  });
});

// The same rows through the real app: history, then rows arriving on the stream.
const appEvent = (id: number, content: string, role: string, kind: string, createdAt = '2026-12-14T12:00:00Z') => ({
  id, content, role, kind, createdAt, files: [],
});

async function openApp(page: Page, history: ReturnType<typeof appEvent>[]) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  const session = { jid: 'web:research', name: 'Research sites', kind: 'standard', deleted: false, busy: false };
  await page.addInitScript(() => {
    localStorage.setItem('piweb.mode', 'sessions');
    const host = window as any;
    host.EventSource = class extends EventTarget {
      constructor() {
        super();
        host.__stream = this;
      }
      close() {}
    };
    host.__emit = (type: string, data: unknown) =>
      host.__stream.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
  });
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/me') return route.fulfill({ json: { authed: true } });
    if (path === '/api/sessions') return route.fulfill({ json: { sessions: [session] } });
    if (path.endsWith('/events'))
      return route.fulfill({
        json: { events: history, session, busy: false, partial: null, hasMoreOlder: false, hasMoreNewer: false },
      });
    return route.fulfill({ json: { commands: [], models: [], sessions: [], items: [] } });
  });
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText(session.name);
  await expect.poll(() => page.evaluate(() => !!(window as any).__stream)).toBe(true);
  return errors;
}

test('in the app: a finished run in history is one still line, a live run drifts under its call', async ({ page }, info) => {
  const call = '{"q1":"東京有沒有期間限定的活動","q2":"東京 2026年12月 期間限定イベント"}';
  const errors = await openApp(page, [
    appEvent(1, '東京有沒有期間限定的活動', 'user', 'message'),
    appEvent(2, call, 'research', 'tool'),
    appEvent(3, row(6, 2), 'tool-progress', 'tool_result'),
    appEvent(4, row(15, 15, { searches: '4/4', done: true, failed: [7] }), 'tool-progress', 'tool_result'),
    appEvent(5, 'Today: 2026-12-14 (週一)', '', 'tool_result'),
    appEvent(6, '東京 12 月的期間限定活動很多。', 'assistant', 'message'),
    appEvent(7, '大阪呢', 'user', 'message'),
  ]);
  const messages = page.locator('#messages');
  await expect(messages.locator('.research-sites:visible')).toHaveCount(1);
  await expect(messages.locator('.research-sites:visible .research-sites-count')).toHaveText('🌐 讀了 14 個網站 · 4 個搜尋（1 個沒讀到）');
  expect(await page.evaluate(() => document.getAnimations().filter((a) => (a.effect as KeyframeEffect)?.target?.closest?.('.research-sites')).length)).toBe(0);

  const live = (id: number, content: string, role: string, kind: string) =>
    page.evaluate((e) => (window as any).__emit('event', e), appEvent(id, content, role, kind, new Date().toISOString()));
  await live(8, '{"q1":"大阪 期間限定 活動"}', 'research', 'tool');
  await live(9, row(0, 0, { searches: '0/4' }), 'tool-progress', 'tool_result');
  await live(10, row(5, 0, { searches: '1/4' }), 'tool-progress', 'tool_result');
  await live(11, row(12, 5, { searches: '3/4' }), 'tool-progress', 'tool_result');
  const shownRows = messages.locator('.research-sites:visible');
  await expect(shownRows).toHaveCount(2);
  await expect(shownRows.last().locator('.research-sites-count')).toHaveText('🌐 讀網站 5/12 · 搜尋 3/4');
  await expect(shownRows.last()).toHaveClass(/drifting/);
  // The line sits right under its call, and the page never scrolls sideways.
  const callBox = await messages.locator('details.event.tool').last().boundingBox();
  const lineBox = await shownRows.last().boundingBox();
  expect(lineBox!.y - (callBox!.y + callBox!.height)).toBeLessThan(8);
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);
  await page.waitForTimeout(700);
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await page.screenshot({ path: info.outputPath(`app-${theme}.png`) });
  }
  expect(errors).toEqual([]);
});
