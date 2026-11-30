import { expect, test, type Page } from 'playwright/test';
import { stillPage } from '../../src/web/link-view.ts';

// The user, 2026-11-30: 「每次點開連接都不知道怎麼返回piweb」. Installed on the
// Home Screen, piweb has no tabs and no back button, and a link handed to iOS
// left it with no plain way back. In the Home Screen app a link to another site
// now opens in piweb's own viewer, whose ✕ comes back: the site itself when it
// lets a frame show it, else its page without scripts, else its title and
// 在瀏覽器開啟. The server's answer (/api/link-view) and the sites are faked.

// piweb's service worker (sw.js) would carry the page's requests past
// Playwright's routes in WebKit.
test.use({ serviceWorkers: 'block' });

const JID = 'web:link01';
const session = {
  jid: JID,
  name: '連結',
  folder: 'web_link01',
  kind: 'standard',
  deleted: false,
  badge: { label: 'SOL', kind: 'sol' },
  busy: false,
  lastReplyId: 2,
  lastActivity: '2026-11-30 01:00:00',
};

const OPEN = 'https://open.example/story';
const STILL = 'https://still.example/news/1';
const STILL_NEXT = 'https://still.example/news/2';
const AWAY = 'https://away.example/app';
const MAPS = 'https://www.google.com/maps/search/?api=1&query=%E8%8A%B1%E8%93%AE';

const REPLY = [
  ...Array.from({ length: 20 }, (_, i) => `前面第 ${i + 1} 行。`),
  '',
  '可以看看這幾篇：',
  '',
  `- [開放的故事](${OPEN})`,
  `- [不給內嵌的新聞](${STILL})`,
  `- [要用 App 的網站](${AWAY})`,
  `- [地圖](${MAPS})`,
  '',
  ...Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行，讓對話可以捲動。`),
].join('\n');

const events = [
  {
    id: 1,
    kind: 'message',
    role: 'user',
    content: '給我幾個連結',
    createdAt: '2026-11-30T01:00:00Z',
  },
  { id: 2, kind: 'message', role: 'assistant', content: REPLY, createdAt: '2026-11-30T01:01:00Z' },
];

/** A page the server fetched for `page`: a script that must not run, a link to follow, a jump. The script is left in: the frame must not run it either. */
const stillHtml = (title: string, next: string | null) => `<!doctype html><html><head>
<title>${title}</title><style>body{font:16px sans-serif;margin:16px;color:#222;background:#fff}</style></head>
<body><h1 id="top">${title}</h1>
<p>${'這是一篇不用腳本也讀得到的新聞。'.repeat(20)}</p>
${next ? `<p><a id="next" href="${next}">下一篇</a></p>` : ''}
<p><a id="jump" href="#end">跳到結尾</a></p>
<div style="height:1500px"></div><p id="end">結尾</p>
<script>document.body.dataset.ran = 'yes'</script>
<img alt="" src="data:," onerror="document.body.dataset.ran = 'handler'">
</body></html>`;

const VIEWS: Record<string, unknown> = {
  [OPEN]: {
    url: OPEN,
    mode: 'frame',
    site: '開放新聞',
    title: '開放的故事',
    description: null,
    image: null,
    html: null,
  },
  [STILL]: {
    url: STILL,
    mode: 'page',
    site: '靜態新聞',
    title: '不給內嵌的新聞',
    description: null,
    image: null,
    // As the server makes it: scripts out, links pointed back at the viewer.
    html: stillPage(stillHtml('不給內嵌的新聞', STILL_NEXT), STILL),
  },
  [STILL_NEXT]: {
    url: STILL_NEXT,
    mode: 'page',
    site: '靜態新聞',
    title: '第二篇新聞',
    description: null,
    image: null,
    html: stillPage(stillHtml('第二篇新聞', null), STILL_NEXT),
  },
  [AWAY]: {
    url: AWAY,
    mode: 'away',
    site: '某個 App',
    title: '只能在 App 裡看',
    description: '這個網站要登入，也要它自己的腳本。',
    image: null,
    html: null,
  },
};

async function routeApi(page: Page, { delayMs = 0 } = {}) {
  const asked: string[] = [];
  await page.route('**/media/piweb-shared/hot-keywords.json', (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route('http://127.0.0.1:*/api/**', async (route) => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname);
    if (path === '/api/me') return route.fulfill({ json: { authed: true } });
    if (path === '/api/sessions') return route.fulfill({ json: { sessions: [session] } });
    if (path === '/api/sessions/deleted') return route.fulfill({ json: { sessions: [] } });
    if (path === '/api/dashboard-layout') return route.fulfill({ json: { layout: null } });
    if (path === '/api/link-view') {
      const link = url.searchParams.get('url') ?? '';
      asked.push(link);
      if (delayMs) await new Promise((done) => setTimeout(done, delayMs));
      const view = VIEWS[link];
      return view
        ? route.fulfill({ json: { view } })
        : route.fulfill({ status: 502, json: { error: 'down' } });
    }
    if (path.endsWith('/events'))
      return route.fulfill({
        json: { events, busy: false, hasMore: false, partial: null, session },
      });
    if (path.endsWith('/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
    return route.fulfill({ json: { ok: true, commands: [], models: [], items: [] } });
  });
  // The sites themselves (a frame loads them from the phone).
  const loaded: string[] = [];
  await page.context().route('https://open.example/**', (route) => {
    loaded.push(route.request().url());
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><meta charset="utf-8"><title>開放的故事</title><body style="margin:16px;font:16px sans-serif;background:#fff;color:#222"><h1>開放的故事</h1><p id="story">${'這個網站讓別的頁面顯示它。'.repeat(12)}</p></body>`,
    });
  });
  await page.context().route('https://still.example/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'x-frame-options': 'DENY' },
      body: 'denied',
    }),
  );
  await page.context().route('https://away.example/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'x-frame-options': 'DENY' },
      body: 'app',
    }),
  );
  await page
    .context()
    .route('https://www.google.com/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>Google 地圖</title>地圖' }),
    );
  return { asked, loaded };
}

async function open(page: Page, { homeScreen = true, theme = 'dark' } = {}) {
  await page.addInitScript(
    ({ homeScreen, theme }) => {
      localStorage.setItem('piweb.mode', 'sessions');
      localStorage.setItem('piweb.dashboardEnabled', 'false');
      localStorage.setItem('piweb.theme', theme);
      if (homeScreen) Object.defineProperty(navigator, 'standalone', { value: true });
    },
    { homeScreen, theme },
  );
  await page.goto('/');
  await expect(page.locator('#messages .msg-text a').first()).toBeVisible();
}

/** Tap a transcript link (it copies) and the toast's Open. */
async function openFromTranscript(page: Page, text: string) {
  await page.locator('#messages .msg-text a', { hasText: text }).tap();
  await expect(page.locator('#toast-action')).toBeVisible();
  await page.locator('#toast-action').tap();
}

test.describe('links open inside the Home Screen app', () => {
  test('a site that lets a frame show it opens over the chat, and ✕ comes back to where the chat was', async ({
    page,
  }) => {
    const { asked, loaded } = await routeApi(page, { delayMs: 400 });
    await open(page);
    const popups: string[] = [];
    page.context().on('page', (other) => popups.push(other.url()));
    const messages = page.locator('#messages');
    const link = page.locator('#messages .msg-text a', { hasText: '開放的故事' });
    await link.evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await link.tap();
    const before = await messages.evaluate((list) => list.scrollTop);
    expect(before).toBeGreaterThan(100);
    await page.locator('#toast-action').tap();
    const viewer = page.locator('dialog.link-viewer');
    await expect(viewer).toBeVisible();
    // While the server is asked, the site already loads, out of sight, under a loading line.
    await expect(viewer.locator('.link-viewer-body')).toHaveAttribute('data-state', 'asking');
    await expect(viewer.locator('.link-viewer-loading')).toBeVisible();
    const frame = viewer.locator('iframe.link-viewer-frame');
    await expect(frame).toHaveAttribute('src', OPEN);
    await expect(frame).toHaveCSS('visibility', 'hidden');
    await expect(viewer.locator('.link-viewer-site')).toHaveText('open.example');

    await expect(viewer.locator('.link-viewer-body')).toHaveAttribute('data-state', 'frame');
    await expect(frame).toHaveCSS('visibility', 'visible');
    await expect(page.frameLocator('iframe.link-viewer-frame').locator('#story')).toBeVisible();
    await expect(viewer.locator('.link-viewer-title')).toHaveText('開放的故事');
    await expect(viewer.locator('.link-viewer-site')).toHaveText('開放新聞');
    await expect(viewer.locator('.link-viewer-loading')).toBeHidden();
    // The frame started at the tap is the one shown: the site was loaded once.
    expect(loaded).toEqual([OPEN]);
    expect(asked).toEqual([OPEN]);
    // The frame cannot take piweb's page away; ↗ is the browser.
    expect(await frame.getAttribute('sandbox')).not.toContain('allow-top-navigation');
    await expect(viewer.locator('.link-viewer-away')).toHaveAttribute('href', OPEN);
    await expect(viewer.locator('.link-viewer-away')).toHaveAttribute('target', '_blank');
    await expect(viewer.locator('.link-viewer-back')).toBeHidden();
    // Every button in the bar is a 44px target.
    await expect.poll(() => viewer.evaluate((dialog) => dialog.getAnimations().length)).toBe(0);
    for (const box of await viewer
      .locator('.link-viewer-bar :is(button, a):visible')
      .evaluateAll((all) => all.map((node) => node.getBoundingClientRect()))) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }

    await viewer.locator('.link-viewer-close').tap();
    await expect(page.locator('dialog.link-viewer')).toHaveCount(0);
    expect(await messages.evaluate((list) => list.scrollTop)).toBe(before);
    expect(popups).toEqual([]);
  });

  test('a site that refuses frames shows its page without scripts; a link in it opens here, ‹ goes back', async ({
    page,
  }) => {
    const { asked } = await routeApi(page);
    await open(page);
    await openFromTranscript(page, '不給內嵌的新聞');
    const viewer = page.locator('dialog.link-viewer');
    await expect(viewer.locator('.link-viewer-body')).toHaveAttribute('data-state', 'page');
    const frame = viewer.locator('iframe.link-viewer-frame');
    await expect(frame).toHaveAttribute('data-kind', 'still');
    // No script runs in it.
    expect(await frame.getAttribute('sandbox')).not.toContain('allow-scripts');
    const inside = page.frameLocator('iframe.link-viewer-frame');
    await expect(inside.locator('h1')).toHaveText('不給內嵌的新聞');
    expect(await inside.locator('body').getAttribute('data-ran')).toBeNull();
    await expect(viewer.locator('.link-viewer-title')).toHaveText('不給內嵌的新聞');

    // A jump within the page scrolls it, without leaving.
    await inside.locator('#jump').click();
    await expect
      .poll(() =>
        inside.locator('html').evaluate((html) => html.ownerDocument.scrollingElement!.scrollTop),
      )
      .toBeGreaterThan(1000);
    await expect(viewer.locator('.link-viewer-title')).toHaveText('不給內嵌的新聞');

    await inside.locator('#next').click();
    await expect(viewer.locator('.link-viewer-title')).toHaveText('第二篇新聞');
    await expect(page.frameLocator('iframe.link-viewer-frame').locator('h1')).toHaveText(
      '第二篇新聞',
    );
    await expect(viewer.locator('.link-viewer-back')).toBeVisible();
    await expect(viewer.locator('.link-viewer-away')).toHaveAttribute('href', STILL_NEXT);

    await viewer.locator('.link-viewer-back').tap();
    await expect(viewer.locator('.link-viewer-title')).toHaveText('不給內嵌的新聞');
    await expect(page.frameLocator('iframe.link-viewer-frame').locator('h1')).toHaveText(
      '不給內嵌的新聞',
    );
    await expect(viewer.locator('.link-viewer-back')).toBeHidden();
    // Back is from what was kept, not asked again.
    expect(asked).toEqual([STILL, STILL_NEXT]);
  });

  test('a site only the browser can show: its title, what it is, and 在瀏覽器開啟', async ({
    page,
  }) => {
    await routeApi(page);
    await open(page);
    await openFromTranscript(page, '要用 App 的網站');
    const viewer = page.locator('dialog.link-viewer');
    await expect(viewer.locator('.link-viewer-body')).toHaveAttribute('data-state', 'away');
    await expect(viewer.locator('iframe')).toHaveCount(0);
    const panel = viewer.locator('.link-viewer-panel');
    await expect(panel.locator('.link-viewer-panel-title')).toHaveText('只能在 App 裡看');
    await expect(panel.locator('.link-viewer-panel-text')).toHaveText(
      '這個網站要登入，也要它自己的腳本。',
    );
    await expect(panel.locator('.link-viewer-panel-note')).toHaveText(
      '這個網站不能在 piweb 裡打開，要用瀏覽器看。',
    );
    const browser = panel.locator('.link-viewer-panel-open');
    await expect(browser).toHaveText('在瀏覽器開啟');
    await expect(browser).toHaveAttribute('href', AWAY);
    await expect(browser).toHaveAttribute('target', '_blank');
    await expect.poll(() => viewer.evaluate((dialog) => dialog.getAnimations().length)).toBe(0);
    const box = await browser.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
    // Escape closes it too.
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog.link-viewer')).toHaveCount(0);
  });

  test('the server not answering: the site shows as it can', async ({ page }) => {
    await routeApi(page);
    await open(page);
    // Not in VIEWS: the fake server answers 502.
    await page.evaluate(async () => {
      const { openLinkViewer } = await import('/link-viewer.js');
      openLinkViewer('https://open.example/other');
    });
    const viewer = page.locator('dialog.link-viewer');
    await expect(viewer.locator('.link-viewer-body')).toHaveAttribute('data-state', 'frame');
    await expect(page.frameLocator('iframe.link-viewer-frame').locator('h1')).toHaveText(
      '開放的故事',
    );
  });

  test('a link to an app (Google Maps) still goes to the app, not the viewer', async ({ page }) => {
    const { asked } = await routeApi(page);
    await open(page);
    const popup = page.context().waitForEvent('page');
    await openFromTranscript(page, '地圖');
    expect((await popup).url()).toContain('google.com/maps');
    await expect(page.locator('dialog.link-viewer')).toHaveCount(0);
    expect(asked).toEqual([]);
  });
});

test('in a browser tab a link still opens a new tab: the tab is the way back', async ({ page }) => {
  const { asked } = await routeApi(page);
  await open(page, { homeScreen: false });
  const popup = page.context().waitForEvent('page');
  await openFromTranscript(page, '開放的故事');
  expect((await popup).url()).toBe(OPEN);
  await expect(page.locator('dialog.link-viewer')).toHaveCount(0);
  expect(asked).toEqual([]);
});

for (const theme of ['dark', 'light']) {
  test(`the viewer in the ${theme} theme`, async ({ page }, info) => {
    await routeApi(page);
    await open(page, { theme });
    await openFromTranscript(page, '要用 App 的網站');
    await expect(page.locator('.link-viewer-panel-open')).toBeVisible();
    await page.waitForTimeout(250);
    await page.screenshot({ path: info.outputPath(`away-${theme}.png`) });
    await page.locator('.link-viewer-close').tap();
    await openFromTranscript(page, '開放的故事');
    await expect(page.frameLocator('iframe.link-viewer-frame').locator('#story')).toBeVisible();
    await page.waitForTimeout(250);
    await page.screenshot({ path: info.outputPath(`frame-${theme}.png`) });
  });
}

test.describe('sideways', () => {
  test.use({ viewport: { width: 951, height: 669 } });
  test('the bar keeps to one row and the page fills the rest', async ({ page }, info) => {
    await routeApi(page);
    await open(page);
    await openFromTranscript(page, '不給內嵌的新聞');
    const viewer = page.locator('dialog.link-viewer');
    await expect(viewer.locator('.link-viewer-body')).toHaveAttribute('data-state', 'page');
    await expect.poll(() => viewer.evaluate((dialog) => dialog.getAnimations().length)).toBe(0);
    const bar = (await viewer.locator('.link-viewer-bar').boundingBox())!;
    const frame = (await viewer.locator('iframe.link-viewer-frame').boundingBox())!;
    expect(bar.height).toBeLessThanOrEqual(53);
    expect(frame.y).toBeCloseTo(bar.y + bar.height, 0);
    expect(frame.y + frame.height).toBeCloseTo(669, 0);
    expect(frame.width).toBeCloseTo(951, 0);
    await page.screenshot({ path: info.outputPath('still-sideways.png') });
  });
});
