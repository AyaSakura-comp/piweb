import { expect, test, type Page } from 'playwright/test';

/*
 * iPhone Duo held sideways as a Home Screen app, 2026-12-07: 「我的下方每過一陣子
 * 就會多一個空白」. iOS every so often lays the 867×669 page out 588 tall, and an
 * ~81px blank band stays under the whole page. The page is then stretched to
 * the height it had at this width (html min-height), which WebKit answers by
 * giving the viewport back (WebKit 301108). Chromium does not, so this checks
 * the stretch, that it is kept once the height comes back, and that a stretch
 * that did not help is undone so the page never scrolls.
 */

async function homeScreenApp(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { configurable: true, get: () => true });
  });
}

const minHeight = (page: Page) => page.evaluate(() => document.documentElement.style.minHeight);
const pageScrolls = (page: Page) =>
  page.evaluate(() => document.scrollingElement!.scrollHeight > window.innerHeight + 1);
const appBottom = (page: Page) =>
  page.locator('.app').evaluate((el) => Math.round(el.getBoundingClientRect().bottom));

test.use({ viewport: { width: 867, height: 669 }, hasTouch: true });

test('a Home Screen page laid out a status bar short is stretched, kept when the height comes back, undone when not', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await homeScreenApp(page);
  await page.goto('/?fixture=claude-tmux');
  await expect(page.locator('#session-name')).toHaveText('Claude tmux lab');
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => localStorage.getItem('piweb.pageHeights.v1'))).toBe('{"867":669}');
  expect(await minHeight(page)).toBe('');

  // iOS lays the page out 588 tall: the page is made 669 tall at once.
  await page.setViewportSize({ width: 867, height: 588 });
  await expect.poll(() => minHeight(page)).toBe('669px');
  await page.screenshot({ path: testInfo.outputPath('1-stretched.png') });
  // Chromium keeps the viewport short, so the stretch is undone: no scrolling page.
  await page.waitForTimeout(900);
  expect(await minHeight(page)).toBe('');
  expect(await pageScrolls(page)).toBe(false);
  expect(await appBottom(page)).toBe(588);
  // The same short reading is not tried again.
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await page.waitForTimeout(300);
  expect(await minHeight(page)).toBe('');

  // Back to full height, then short again; this time the height comes back
  // inside the check, as WebKit does: the stretch is kept and fills the screen.
  await page.setViewportSize({ width: 867, height: 669 });
  await page.waitForTimeout(500);
  await page.setViewportSize({ width: 867, height: 588 });
  await expect.poll(() => minHeight(page)).toBe('669px');
  await page.setViewportSize({ width: 867, height: 669 });
  await page.waitForTimeout(1200);
  expect(await minHeight(page)).toBe('669px');
  expect(await pageScrolls(page)).toBe(false);
  expect(await appBottom(page)).toBe(669);
  await page.screenshot({ path: testInfo.outputPath('2-full-height.png') });
  expect(errors).toEqual([]);
});

test('a browser tab is never stretched', async ({ page }) => {
  await page.goto('/?fixture=claude-tmux');
  await expect(page.locator('#session-name')).toHaveText('Claude tmux lab');
  await page.waitForTimeout(500);
  await page.setViewportSize({ width: 867, height: 588 });
  await page.waitForTimeout(900);
  expect(await minHeight(page)).toBe('');
  expect(await page.evaluate(() => localStorage.getItem('piweb.pageHeights.v1'))).toBeNull();
});
