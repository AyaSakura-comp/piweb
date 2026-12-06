import { expect, test, type Page } from 'playwright/test';

/*
 * iPhone Duo turned sideways, 2026-12-07: 「我的下方每過一陣子就會多一個空白，
 * 特別是小鍵盤拉來拉去之後會有」. With the box still focused after the small
 * floating keyboard had been dragged around, iOS kept reporting the visual
 * viewport ~116px short with nothing covering it, and the shell stayed pinned
 * to it: a blank band under the composer. A cover smaller than a keyboard that
 * holds still lets the shell go back to rest (public/viewport-shell.js).
 */

async function fakeVisualViewport(page: Page) {
  await page.addInitScript(() => {
    const proto = Object.getPrototypeOf(window.visualViewport);
    for (const key of ['height', 'offsetTop'] as const) {
      const real = Object.getOwnPropertyDescriptor(proto, key)!;
      Object.defineProperty(proto, key, {
        configurable: true,
        get() {
          const fake = (window as any).__fakeVisualViewport?.[key];
          return typeof fake === 'number' ? fake : real.get!.call(this);
        },
      });
    }
  });
}

async function report(page: Page, height: number, offsetTop: number) {
  await page.evaluate(([h, top]) => {
    (window as any).__fakeVisualViewport = { height: h, offsetTop: top };
    window.visualViewport!.dispatchEvent(new Event('resize'));
  }, [height, offsetTop]);
}

const bottomOf = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => Math.round(el.getBoundingClientRect().bottom));

test.use({ viewport: { width: 867, height: 669 }, hasTouch: true });

test('a short viewport left behind by the small keyboard does not leave a blank band under the composer', async ({
  page,
}, testInfo) => {
  await fakeVisualViewport(page);
  await page.goto('/?fixture=claude-tmux');
  await expect(page.locator('#session-name')).toHaveText('Claude tmux lab');
  const html = page.locator('html');
  await page.locator('#input').focus();

  // Docked keyboard: the shell is pinned to the visible strip above it.
  await report(page, 330, 339);
  await page.waitForTimeout(400);
  await expect(html).toHaveClass(/(^|\s)keyboard-shell(\s|$)/);
  expect(await bottomOf(page, '.app')).toBe(669);

  // Small keyboard dragged around: the box keeps focus and iOS keeps
  // reporting the viewport 116px short at the top of the page.
  await report(page, 553, 0);
  await page.waitForTimeout(200);
  expect(await bottomOf(page, '.app')).toBe(553);
  await page.screenshot({ path: testInfo.outputPath('1-short-reading.png') });

  // Held still for a second: back to rest, the composer at the foot of the screen.
  await page.waitForTimeout(1400);
  await expect(html).not.toHaveClass(/(^|\s)keyboard-shell(\s|$)/);
  expect(await bottomOf(page, '.app')).toBe(669);
  const composerBottom = await bottomOf(page, '.composer-wrap');
  expect(composerBottom).toBe(669);
  await expect(page.locator('#input')).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('2-back-to-rest.png') });

  // More reports of the same reading change nothing.
  await report(page, 553, 0);
  await page.waitForTimeout(1500);
  await expect(html).not.toHaveClass(/(^|\s)keyboard-shell(\s|$)/);

  // Docking the keyboard again pins the shell again.
  await report(page, 330, 339);
  await page.waitForTimeout(400);
  await expect(html).toHaveClass(/(^|\s)keyboard-shell(\s|$)/);
  expect(await bottomOf(page, '.app')).toBe(669);
  await page.waitForTimeout(1500);
  await expect(html).toHaveClass(/(^|\s)keyboard-shell(\s|$)/);
});
