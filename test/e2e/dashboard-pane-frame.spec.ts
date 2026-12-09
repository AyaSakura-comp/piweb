import { expect, test, type Page } from 'playwright/test';

// 「邊框太粗」 (2026-12-09, iPhone Duo held sideways, light theme): the frame
// round the Dashboard pane in use was a 2px accent line. It is a 1px line now,
// still in --accent so the pane in use stays obvious.
const sessions = ['Xdna 35b a3b', 'RDnA opt'].map((name, i) => ({
  jid: `web:p${i}`,
  name,
  folder: `web_p${i}`,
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

async function openDashboard(page: Page, theme: 'light' | 'dark') {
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
        direction: 'row',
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
  return errors;
}

const frame = (page: Page) =>
  page.locator('.dashboard-pane.composer-active').evaluate((pane) => {
    const after = getComputedStyle(pane, '::after');
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    const probe = document.createElement('i');
    probe.style.color = accent;
    document.body.append(probe);
    const accentRgb = getComputedStyle(probe).color;
    probe.remove();
    return {
      widths: [after.borderTopWidth, after.borderRightWidth, after.borderBottomWidth, after.borderLeftWidth],
      color: after.borderTopColor,
      accentRgb,
    };
  });

for (const theme of ['light', 'dark'] as const) {
  test(`the pane in use is framed by a 1px accent line (${theme})`, async ({ page }, testInfo) => {
    const errors = await openDashboard(page, theme);
    await page.locator('.dashboard-pane').nth(1).locator('.dashboard-pane-messages').click();
    await expect(page.locator('.dashboard-pane').nth(1)).toHaveClass(/composer-active/);
    await page.waitForTimeout(400); // the frame's colour fades in over 300ms
    const f = await frame(page);
    expect(f.widths).toEqual(['1px', '1px', '1px', '1px']);
    expect(f.color).toBe(f.accentRgb);
    // The other pane has no frame.
    const other = await page
      .locator('.dashboard-pane')
      .nth(0)
      .evaluate((pane) => getComputedStyle(pane, '::after').borderTopColor);
    expect(other).toBe('rgba(0, 0, 0, 0)');
    await page.screenshot({ path: testInfo.outputPath(`pane-frame-${theme}.png`) });
    expect(errors).toEqual([]);
  });
}
