import { expect, test, type Page } from 'playwright/test';

// 2026-12-14 「research 這邊…他在爬過的網站都做一個類似動畫，就有點像是飄過去…讓人家知道說他其實
// 已經正在爬這麼多網站」: research's progress rows are the sites it is reading. Only the newest row of
// a run is drawn, as one line: new sites come in from the right and push the earlier ones left.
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
    return [...rowNode.querySelectorAll('.research-site')].map((s) => Math.round(s.getBoundingClientRect().left - frame.left));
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
  await expect(shown(page).locator('.research-site')).toHaveText(HOSTS.slice(0, 5));
  await expect(shown(page).locator('.research-site.ok')).toHaveCount(2);
  await expect(shown(page).locator('.research-site.loading')).toHaveCount(3);

  await add(page, row(5, 5, { searches: '4/4', done: true, failed: [3] }));
  await expect(shown(page).locator('.research-sites-count')).toHaveText('🌐 讀了 4 個網站 · 4 個搜尋（1 個沒讀到）');
  await expect(shown(page).locator('.research-site.failed')).toHaveText(['tokyocheapo.com']);
  // A row is not an `.event`: the running-tool clock reads the last .event as "finished".
  await expect(page.locator('.event')).toHaveCount(1);
});

test('a line that does not fit keeps the newest sites in view and never widens the page', async ({ page }, info) => {
  await add(page, row(3, 0), { live: false });
  expect((await lefts(page))[0]).toBe(0);
  await expect(shown(page)).not.toHaveClass(/overflowing/);

  await add(page, row(15, 9), { live: false });
  await expect(shown(page)).toHaveClass(/overflowing/);
  const box = await shown(page).locator('.research-sites-window').boundingBox();
  const last = await shown(page).locator('.research-site').last().boundingBox();
  expect(Math.abs(last!.x + last!.width - (box!.x + box!.width))).toBeLessThan(1.5);
  expect((await lefts(page))[0]).toBeLessThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth)).toBe(true);
  expect(box!.height).toBeLessThan(24);

  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await page.screenshot({ path: info.outputPath(`sites-${theme}.png`), clip: { x: 0, y: 0, width: 390, height: 110 } });
  }
});

test('new sites come in from the right and push the earlier ones left', async ({ page }) => {
  await add(page, row(6, 0), { live: true });
  await page.waitForTimeout(900);
  const settled = await lefts(page);

  // The row is added and sampled every frame in one step: the earlier sites start where
  // they stood and move left only.
  const frames: number[][] = await page.evaluate(
    (content) =>
      new Promise((resolve) => {
        (window as any).__row(content, { live: true });
        const out: number[][] = [];
        const started = performance.now();
        const tick = () => {
          const rowNode = [...document.querySelectorAll('.research-sites')].at(-1)!;
          const frame = rowNode.querySelector('.research-sites-window')!.getBoundingClientRect();
          out.push([...rowNode.querySelectorAll('.research-site')].map((s) => s.getBoundingClientRect().left - frame.left));
          if (performance.now() - started < 1100) requestAnimationFrame(tick);
          else resolve(out);
        };
        requestAnimationFrame(tick);
      }),
    row(12, 4),
  );
  await expect(shown(page)).toHaveClass(/live/);
  const firstSite = frames.map((f) => f[0]);
  expect(Math.abs(firstSite[0] - settled[0])).toBeLessThan(6);
  expect(firstSite.at(-1)!).toBeLessThan(settled[0] - 100);
  for (let i = 1; i < firstSite.length; i++) expect(firstSite[i]).toBeLessThanOrEqual(firstSite[i - 1] + 0.5);
  // The last new site ends at the right edge.
  const width = await shown(page).locator('.research-sites-window').evaluate((n) => n.getBoundingClientRect().width);
  const lastSite = await shown(page).locator('.research-site').last().evaluate((n) => n.getBoundingClientRect().width);
  expect(Math.abs(frames.at(-1)![11] + lastSite - width)).toBeLessThan(1.5);
  // Sites still loading pulse while the run is watched.
  expect(await shown(page).locator('.research-site.loading').first().evaluate((n) => getComputedStyle(n).animationName)).toBe('researchSitePulse');
});

test('rows from history and reduced motion are drawn still', async ({ page }) => {
  await add(page, row(6, 0), { live: false });
  await add(page, row(12, 4), { live: false });
  const animations = () => page.evaluate(() => document.getAnimations().length);
  expect(await animations()).toBe(0);
  await expect(shown(page)).not.toHaveClass(/live/);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await add(page, row(15, 4), { live: true });
  await page.waitForTimeout(100);
  expect(await animations()).toBe(0);
  await expect(shown(page)).not.toHaveClass(/live/);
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

test('in the app: a finished run in history is one still line, a live run moves under its call', async ({ page }, info) => {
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
  await expect(shownRows.last()).toHaveClass(/live/);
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
