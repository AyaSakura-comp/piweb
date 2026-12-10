import { expect, test, type Page } from 'playwright/test';

// 「邊框太粗」 then 「我說這個」 (2026-12-09, iPhone Duo held sideways, light
// theme): the bar between two Dashboard panes was a 12px --bg-dark band with a
// dark-ringed grip. It is a 1px --border line now, with the grip centred on
// it, and a finger still grabs it anywhere in a strip either side of the line.
const sessions = ['Xdna 35b a3b', 'RDnA opt'].map((name, i) => ({
  jid: `web:s${i}`,
  name,
  folder: `web_s${i}`,
  kind: 'standard',
  deleted: false,
  badge: { label: 'AGY', kind: 'agy' },
  busy: false,
  lastReplyId: 2,
  lastActivity: `2026-12-09 01:${String(30 - i).padStart(2, '0')}:00`,
}));
const events = (jid: string) =>
  Array.from({ length: 6 }, (_, i) => ({
    id: i + 1,
    kind: 'message',
    role: i % 2 ? 'assistant' : 'user',
    content: `${jid} message ${i + 1}: ${'words '.repeat(12)}`,
    files: [],
    createdAt: '2026-12-09T01:00:00Z',
  }));

test.use({ viewport: { width: 951, height: 669 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });

async function openDashboard(page: Page, theme: 'light' | 'dark', direction: 'row' | 'column') {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(
    ([layout, theme]) => {
      localStorage.setItem('piweb.mode', 'sessions');
      localStorage.setItem('piweb.theme', theme as string);
      if (!sessionStorage.getItem('seeded')) {
        sessionStorage.setItem('seeded', '1');
        localStorage.setItem('piweb.dashboard', JSON.stringify(layout));
      }
    },
    [
      {
        direction,
        updatedAt: Date.now(),
        groups: sessions.map((s) => ({ weight: 1, items: [{ jid: s.jid, weight: 1 }] })),
      },
      theme,
    ] as const,
  );
  await page.route('**/media/piweb-shared/hot-keywords.json', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('**/api/**', (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === '/api/me') return route.fulfill({ json: { authed: true } });
    if (path === '/api/sessions') return route.fulfill({ json: { sessions } });
    if (path === '/api/sessions/deleted') return route.fulfill({ json: { sessions: [] } });
    if (path === '/api/dashboard-layout') return route.fulfill({ json: { layout: null } });
    if (path === '/api/system-metrics') return route.fulfill({ json: {} });
    if (path.endsWith('/events')) {
      const session = sessions.find((s) => s.jid === path.split('/')[3]);
      return route.fulfill({ json: { events: events(session!.jid), busy: false, hasMore: false, session } });
    }
    if (path.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
    return route.fulfill({ json: { commands: [], models: [], items: [] } });
  });
  await page.goto('/');
  await page.locator('#btn-dashboard-home').click();
  await expect(page.locator('.dashboard-pane')).toHaveCount(2);
  await page.waitForTimeout(300);
  return errors;
}

const splitterLook = (page: Page) =>
  page.locator('#dashboard-grid .dashboard-splitter').first().evaluate((bar) => {
    const probe = document.createElement('i');
    probe.style.color = getComputedStyle(document.documentElement).getPropertyValue('--border').trim();
    document.body.append(probe);
    const borderRgb = getComputedStyle(probe).color;
    probe.remove();
    const b = bar.getBoundingClientRect();
    const gripEl = bar.querySelector('.dashboard-splitter-grip')!;
    const grip = gripEl.getBoundingClientRect();
    return {
      // Solid: half of it lies over the pane in use, whose frame must not show through.
      gripOpacity: getComputedStyle(gripEl).opacity,
      gripBackground: getComputedStyle(gripEl).backgroundColor,
      bar: { x: b.x, y: b.y, width: b.width, height: b.height },
      background: getComputedStyle(bar).backgroundColor,
      borderRgb,
      grip: { cx: grip.x + grip.width / 2, cy: grip.y + grip.height / 2, width: grip.width, height: grip.height },
    };
  });

const paneWidths = (page: Page) =>
  page.locator('.dashboard-pane').evaluateAll((panes) => panes.map((p) => Math.round(p.getBoundingClientRect().width)));

for (const theme of ['light', 'dark'] as const) {
  test(`the bar between two panes is a 1px line, the grip on it (${theme})`, async ({ page }, testInfo) => {
    const errors = await openDashboard(page, theme, 'row');
    const look = await splitterLook(page);
    expect(look.bar.width).toBe(1);
    expect(look.background).toBe(look.borderRgb);
    expect(Math.abs(look.grip.cx - (look.bar.x + 0.5))).toBeLessThanOrEqual(0.5);
    expect(Math.abs(look.grip.cy - (look.bar.y + look.bar.height / 2))).toBeLessThanOrEqual(0.5);
    expect(look.grip.width).toBe(5);
    expect(look.grip.height).toBe(44);
    expect(look.gripOpacity).toBe('1');
    expect(look.gripBackground).not.toMatch(/rgba|\/ 0\.|, 0\.\d+\)$/);
    // The two panes meet at the line: nothing but the 1px between them.
    const [left, right] = await page
      .locator('.dashboard-pane')
      .evaluateAll((panes) => panes.map((p) => p.getBoundingClientRect()).map((r) => ({ x: r.x, right: r.right })));
    expect(right.x - left.right).toBeCloseTo(1, 0);
    await page.screenshot({ path: testInfo.outputPath(`splitter-${theme}.png`) });

    // A press 12px either side of the line still lands on the splitter, and
    // a drag from there resizes the panes.
    const y = look.bar.y + look.bar.height * 0.3;
    for (const dx of [-12, 12]) {
      const hit = await page.evaluate(
        ([x, y]) => !!document.elementFromPoint(x, y)?.closest('.dashboard-splitter'),
        [look.bar.x + 0.5 + dx, y],
      );
      expect(hit, `press ${dx}px from the line`).toBe(true);
    }
    const before = await paneWidths(page);
    await page.mouse.move(look.bar.x + 0.5 + 10, y);
    await page.mouse.down();
    await page.mouse.move(look.bar.x + 0.5 + 10 + 80, y, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(900);
    const after = await paneWidths(page);
    expect(after[0]).toBeGreaterThan(before[0] + 40);
    expect(errors).toEqual([]);
  });
}

test('panes stacked one over the other meet at a 1px line too', async ({ page }, testInfo) => {
  const errors = await openDashboard(page, 'light', 'column');
  const look = await splitterLook(page);
  expect(look.bar.height).toBe(1);
  expect(look.background).toBe(look.borderRgb);
  expect(look.grip.width).toBe(44);
  expect(look.grip.height).toBe(5);
  expect(Math.abs(look.grip.cy - (look.bar.y + 0.5))).toBeLessThanOrEqual(0.5);
  await page.screenshot({ path: testInfo.outputPath('splitter-stacked.png') });
  expect(errors).toEqual([]);
});
