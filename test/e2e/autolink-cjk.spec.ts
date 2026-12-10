import { expect, test } from 'playwright/test';

// 2026-12-11 「修正bug」: a reply listed repos as `https://github.com/…/xdna2-pipe-sim（`main` → `b071fc5`）`.
// GFM's bare-URL rule runs to the next space, so each link took 「（`main`」 along: tapping
// it copied a wrong address and `main` lost its code look. A bare URL ends where CJK
// punctuation or a backtick begins.
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head>
<body><div class="msg-text" id="out"></div>
<script type="module">
  import { renderLobehubStatic } from '/lobehub-rich.js';
  import { renderRich } from '/markdown.js';
  window.__render = (src) => renderLobehubStatic(document.getElementById('out'), src);
  // The user's own messages are drawn by markdown.js.
  window.__renderUser = (src) => {
    const out = document.getElementById('out');
    out.replaceChildren();
    renderRich(out, src);
  };
  window.__ready = true;
</script></body></html>`;

// The reply's own lines (web_events 557963).
const REPLY = [
  '- **獨立 NPU `llama.cpp` 新 Repo**：https://github.com/AyaSakura-comp/llama.cpp-xdna-npu（`main` → `f5a4991`，完整保留 3 筆 XDNA NPU commit，tree 與本地 `aa0a504` 100% 一致）',
  '- **你的 GPU `llama.cpp` Repo**：https://github.com/AyaSakura-comp/llama.cpp — 已刪除上面的 `feat/xdna-npu-prefill-gpu-decode` 分支（驗證 `Branch not found`），`perf/gfx1151-qwen4-opt`（`1fb9a2c`）完全不受影響',
  '- **XDNA2 模擬器 Repo**：https://github.com/AyaSakura-comp/xdna2-pipe-sim（`main` → `b071fc5`）',
  '- **NPU Kernel 建置器與 ASM Repo**：https://github.com/AyaSakura-comp/qwen4-npu-prefill（`main` → `2163695`）',
].join('\n');

async function render(page: import('playwright/test').Page, src: string) {
  await page.evaluate((s) => (window as any).__render(s), src);
  return page.locator('#out a').evaluateAll((as) => as.map((a) => [a.getAttribute('href'), a.textContent]));
}

test.beforeEach(async ({ page }) => {
  await page.route('**/__autolink', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }));
  await page.goto('/__autolink');
  await page.waitForFunction(() => (window as any).__ready === true);
});

test('a bare URL stops at CJK punctuation and backticks, and the code after it stays code', async ({ page }, info) => {
  const links = await render(page, REPLY);
  expect(links).toEqual([
    ['https://github.com/AyaSakura-comp/llama.cpp-xdna-npu', 'https://github.com/AyaSakura-comp/llama.cpp-xdna-npu'],
    ['https://github.com/AyaSakura-comp/llama.cpp', 'https://github.com/AyaSakura-comp/llama.cpp'],
    ['https://github.com/AyaSakura-comp/xdna2-pipe-sim', 'https://github.com/AyaSakura-comp/xdna2-pipe-sim'],
    ['https://github.com/AyaSakura-comp/qwen4-npu-prefill', 'https://github.com/AyaSakura-comp/qwen4-npu-prefill'],
  ]);
  // 「（`main` → `b071fc5`）」 is text and code again, not part of the link.
  const third = page.locator('#out li').nth(2);
  await expect(third.locator('code')).toHaveText(['main', 'b071fc5']);
  await expect(third).toContainText('xdna2-pipe-sim（main → b071fc5）');
  await page.locator('#out').screenshot({ path: info.outputPath('reply.png') });
});

test('other CJK punctuation ends a bare URL too; URLs that need their characters keep them', async ({ page }) => {
  const cases: Array<[string, string]> = [
    ['看 https://example.com/a。下一句', 'https://example.com/a'],
    ['網址是https://example.com/b，請看', 'https://example.com/b'],
    ['「https://example.com/c」', 'https://example.com/c'],
    ['【https://example.com/d】', 'https://example.com/d'],
    ['https://example.com/e、https://example.com/f', 'https://example.com/e'],
    ['see https://example.com/g.', 'https://example.com/g'],
    ['https://example.com/h`code`', 'https://example.com/h'],
    // Kept: a query, a fragment, a path ending in a slash, a non-ASCII path.
    ['https://example.com/search?q=1&lang=zh#top 後面', 'https://example.com/search?q=1&lang=zh#top'],
    ['https://example.com/dir/ 後面', 'https://example.com/dir/'],
    ['https://zh.wikipedia.org/wiki/臺灣 後面', 'https://zh.wikipedia.org/wiki/臺灣'],
  ];
  for (const [src, url] of cases) {
    const links = await render(page, src);
    expect.soft(links[0]?.[1], src).toBe(url);
  }
  expect((await render(page, 'https://example.com/e、https://example.com/f')).map((l) => l[1])).toEqual([
    'https://example.com/e',
    'https://example.com/f',
  ]);
});

test('the explicit forms, code and other links are left as they were', async ({ page }) => {
  const cases: Array<[string, string[][]]> = [
    ['[倉庫](https://github.com/a/b)（`main`）', [['https://github.com/a/b', '倉庫']]],
    ['<https://github.com/a/b>（`main`）', [['https://github.com/a/b', 'https://github.com/a/b']]],
    ['`https://github.com/a/b（main）`', []],
    ['```\nhttps://github.com/a/b（main）\n```', []],
    ['1. 項目\n    - 子項目 https://github.com/a/b（`main`）', [['https://github.com/a/b', 'https://github.com/a/b']]],
  ];
  for (const [src, links] of cases) expect.soft(await render(page, src), src).toEqual(links);
  // Code stays code, untouched by the rewrite.
  await render(page, '```\nhttps://github.com/a/b（main）\n```');
  await expect(page.locator('#out pre')).toContainText('https://github.com/a/b（main）');
});

test('the user’s own messages (markdown.js) end a bare URL the same way', async ({ page }) => {
  const links = (src: string) =>
    page.evaluate((s) => {
      (window as any).__renderUser(s);
      return [...document.querySelectorAll('#out a')].map((a) => [a.getAttribute('href'), a.textContent]);
    }, src);
  expect(await links('repo：https://github.com/a/xdna2-pipe-sim（`main` → `b071fc5`）')).toEqual([
    ['https://github.com/a/xdna2-pipe-sim', 'https://github.com/a/xdna2-pipe-sim'],
  ]);
  await expect(page.locator('#out code')).toHaveText(['main', 'b071fc5']);
  expect((await links('https://e.com/e、https://e.com/f。')).map((l) => l[1])).toEqual(['https://e.com/e', 'https://e.com/f']);
  expect((await links('see https://e.com/g.')).map((l) => l[1])).toEqual(['https://e.com/g']);
  expect((await links('https://zh.wikipedia.org/wiki/臺灣 後面')).map((l) => l[1])).toEqual(['https://zh.wikipedia.org/wiki/臺灣']);
});
