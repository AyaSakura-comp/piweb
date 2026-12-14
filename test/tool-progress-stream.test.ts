import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const openDbs: Array<typeof import('../src/db.js')> = [];

afterEach(() => {
  for (const db of openDbs.splice(0)) db.closeDb();
  vi.useRealTimers();
  vi.resetModules();
});

async function setup() {
  process.env.DB_PATH = ':memory:';
  vi.resetModules();
  const db = await import('../src/db.js');
  const { webTransport } = await import('../src/transport/web.js');
  db.initDb();
  db.registerChannel({
    jid: 'web:tool-progress',
    name: 'tool progress',
    folder: 'web_tool_progress',
    requiresTrigger: false,
    isMain: false,
    modelOverride: '',
    thinkingOverride: '',
    cwdOverride: '',
  });
  openDbs.push(db);
  return { db, stream: webTransport.createEventStreamer('web:tool-progress') };
}

// Shape of `pi --mode json` events while browser_intent's planner works.
const update = (message: string) => ({
  type: 'tool_execution_update',
  toolCallId: 'call-1',
  toolName: 'browser_intent',
  partialResult: {
    content: [{ type: 'text', text: `🎯 target\n${message}` }],
    details: { type: 'progress', stage: 'task_step', message },
  },
});

describe('tool progress', () => {
  it('batches step lines into tool-progress rows and flushes them before the result', async () => {
    vi.useFakeTimers();
    const { db, stream } = await setup();
    await stream(update('📋 [步驟 1/8] 規劃動作: click "API"'));
    await stream(update('✓ 步驟 1 完成 (CLICKED)'));
    expect(db.getRecentWebEvents('web:tool-progress')).toHaveLength(0);
    vi.advanceTimersByTime(600);
    await stream(update('🔍 正在驗證目標是否已在當前頁面實現...'));
    await stream({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'browser_intent' });
    await stream({
      type: 'message_end',
      message: { role: 'toolResult', content: [{ type: 'text', text: '✅ TASK_DONE' }, { type: 'image' }] },
    });

    const rows = db.getRecentWebEvents('web:tool-progress');
    expect(rows.map((r: any) => [r.kind, r.role, r.content])).toEqual([
      ['tool_result', 'tool-progress', '📋 [步驟 1/8] 規劃動作: click "API"\n✓ 步驟 1 完成 (CLICKED)'],
      ['tool_result', 'tool-progress', '🔍 正在驗證目標是否已在當前頁面實現...'],
      ['tool_result', '', '✅ TASK_DONE'],
    ]);
  });

  it('ignores streamed output that carries no step message (bash)', async () => {
    vi.useFakeTimers();
    const { db, stream } = await setup();
    await stream({
      type: 'tool_execution_update',
      toolCallId: 'call-2',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'line 1\nline 2' }], details: {} },
    });
    vi.advanceTimersByTime(600);
    expect(db.getRecentWebEvents('web:tool-progress')).toHaveLength(0);
  });

  // Shape of research's updates: the sites so far in details.research, a step line now and then.
  const sites = (
    pages: Array<[string, string]>,
    { done = false, searches = { done: 1, total: 4 }, message = '' as string, text = '' } = {},
  ) => ({
    type: 'tool_execution_update',
    toolCallId: 'call-r',
    toolName: 'research',
    partialResult: {
      content: text ? [{ type: 'text', text }] : [],
      details: {
        jobId: 'job',
        status: done ? 'crawled' : 'crawling',
        research: { done, searches, pages: pages.map(([host, state]) => ({ host, state })) },
        ...(message && { message }),
      },
    },
  });

  it('writes the latest research snapshot of each interval as one row, not its step lines', async () => {
    vi.useFakeTimers();
    const { db, stream } = await setup();
    await stream(sites([]));
    await stream(sites([['a.example', 'loading'], ['b.example', 'loading']], { message: '1.2s 🌐 讀 a.example、b.example' }));
    await stream(sites([['a.example', 'ok'], ['b.example', 'loading']]));
    expect(db.getRecentWebEvents('web:tool-progress')).toHaveLength(0);
    vi.advanceTimersByTime(600);
    // An evidence update repeats the same sites: nothing new to draw.
    await stream(sites([['a.example', 'ok'], ['b.example', 'loading']], { text: 'Today: 2026-01-01' }));
    vi.advanceTimersByTime(600);
    await stream(sites([['a.example', 'ok'], ['b.example', 'failed'], ['c.example', 'dropped']], {
      done: true,
      searches: { done: 4, total: 4 },
      message: '5.0s ✅ 讀完 1/3 個網站（4 個搜尋）',
    }));
    await stream({ type: 'tool_execution_end', toolCallId: 'call-r', toolName: 'research' });
    await stream({ type: 'message_end', message: { role: 'toolResult', content: [{ type: 'text', text: 'evidence' }] } });

    expect(db.getRecentWebEvents('web:tool-progress').map((r: any) => [r.kind, r.role, r.content])).toEqual([
      ['tool_result', 'tool-progress', '🌐 網站 1/2 · 搜尋 1/4\n✓a.example …b.example'],
      ['tool_result', 'tool-progress', '🌐 網站 3/3 · 搜尋 4/4 · 完成\n✓a.example ✗b.example ✗c.example'],
      ['tool_result', '', 'evidence'],
    ]);
  });

  it('keeps a research row readable whatever the snapshot holds', async () => {
    const { researchSitesText } = await import('../src/transport/web.js');
    const text = (research: unknown) => researchSitesText({ partialResult: { details: { research } } });
    expect(text(undefined)).toBeUndefined();
    expect(text({ pages: 'x' })).toBeUndefined();
    expect(text({ done: false, searches: { done: 1, total: 2 }, pages: [] })).toBe('🌐 網站 0/0 · 搜尋 1/2');
    expect(
      text({
        searches: { done: -1 },
        pages: [{ host: 'a b.example', state: 'ok' }, { host: 'x.example', state: 'unknown' }, { host: 7, state: 'ok' }, { host: ' ', state: 'ok' }],
      }),
    ).toBe('🌐 網站 1/1 · 搜尋 0/0\n✓ab.example');
    const many = Array.from({ length: 55 }, (_, i) => ({ host: `site-${i}.example`, state: 'ok' }));
    const row = text({ done: true, searches: { done: 8, total: 8 }, pages: many })!;
    expect(row.split('\n')[0]).toBe('🌐 網站 55/55 · 搜尋 8/8 · 完成');
    expect(row.split('\n')[1].split(' ')).toHaveLength(40);
    expect(row.endsWith('✓site-54.example')).toBe(true);
    expect(row.length).toBeLessThan(1800);
  });

  it('renders progress outside .event so the running-tool clock keeps ticking', () => {
    const app = readFileSync(resolve(import.meta.dirname, '../public/app.js'), 'utf8');
    expect(app).toContain("if (event.kind === 'tool_result' && event.role === 'tool-progress') {");
    expect(app).toContain("return el('div', 'tool-progress', event.content || '');");
  });
});
