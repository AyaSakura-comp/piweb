import { afterEach, describe, expect, it, vi } from 'vitest';
import piwebLifeMemory, {
  extractSearchTerms,
  searchSessionHistory,
  serializeLifeConversation,
} from '../pi-extensions/piweb-life-memory.js';
import { PI_LIFE_MEMORY_EXTENSION, piLifeMemorySpawn } from '../src/agent/life-memory.js';

const originalLifeMode = process.env.PIWEB_LIFE_MODE;

afterEach(() => {
  if (originalLifeMode === undefined) delete process.env.PIWEB_LIFE_MODE;
  else process.env.PIWEB_LIFE_MODE = originalLifeMode;
});

describe('piLifeMemorySpawn', () => {
  it('enables the Life memory extension ONLY for Life channels', () => {
    expect(piLifeMemorySpawn(false)).toEqual({ args: [], env: {} });
    expect(piLifeMemorySpawn(true)).toEqual({
      args: ['--extension', PI_LIFE_MEMORY_EXTENSION],
      env: { PIWEB_LIFE_MODE: '1' },
    });
  });
});

describe('piweb-life-memory extension', () => {
  it('is a complete no-op when PIWEB_LIFE_MODE is not set (coding/standard sessions)', () => {
    delete process.env.PIWEB_LIFE_MODE;
    const on = vi.fn();
    const registerTool = vi.fn();
    piwebLifeMemory({ on, registerTool } as any);
    expect(on).not.toHaveBeenCalled();
    expect(registerTool).not.toHaveBeenCalled();
  });

  it('registers bounded single-pass compaction, local llama cache_prompt:false, and abort safety', async () => {
    process.env.PIWEB_LIFE_MODE = '1';
    const handlers = new Map<string, (...args: any[]) => any>();
    const tools: any[] = [];
    piwebLifeMemory({
      on: (event: string, fn: any) => handlers.set(event, fn),
      registerTool: (tool: any) => tools.push(tool),
    } as any);

    expect(handlers.has('before_agent_start')).toBe(true);
    expect(handlers.has('session_before_compact')).toBe(true);
    expect(tools.map((t) => t.name)).toEqual(['recall_life_history']);

    // System prompt guidance appended cleanly once
    const beforeStart = handlers.get('before_agent_start')!;
    const updated = beforeStart({ systemPrompt: 'Base prompt' });
    expect(updated?.systemPrompt).toContain('recall_life_history');
    expect(beforeStart({ systemPrompt: updated.systemPrompt })).toBeUndefined();

    // Compaction hook: merges messagesToSummarize + turnPrefixMessages in ONE call,
    // sets cache_prompt:false + enable_thinking:false on local llama.cpp, caps maxTokens <= 3200
    const completeCalls: any[] = [];
    const compactHandler = handlers.get('session_before_compact')!;
    const ac = new AbortController();
    const res = await compactHandler(
      {
        preparation: {
          firstKeptEntryId: 'kept-1',
          tokensBefore: 187500,
          previousSummary: '## Progress\n- [x] Old 10-day-old Comiket task',
          messagesToSummarize: [
            { role: 'user', content: [{ type: 'text', text: '橫濱晚餐吃什麼？' }] },
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'internal verbose thoughts should be omitted' },
                { type: 'text', text: '推薦野毛跟中華街的穴場店！' },
              ],
            },
          ],
          turnPrefixMessages: [
            { role: 'toolResult', toolName: 'deep_research', content: [{ type: 'text', text: 'X'.repeat(2000) }] },
          ],
        },
        signal: ac.signal,
      },
      {
        model: {
          id: 'qwen4-35b-a3b',
          provider: 'local-qwen4',
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:8011/v1',
          maxTokens: 16384,
        },
        sessionManager: { getBranch: () => [] },
        modelRegistry: {
          complete: async (model: any, context: any, options: any) => {
            completeCalls.push({ model, context, options });
            return {
              stopReason: 'stop',
              content: [{ type: 'text', text: '## User Profile & Preferences\n- 繁體中文\n\n## Current Context & Active Threads\n- 橫濱晚餐規劃中' }],
              usage: { input: 500, output: 120, totalTokens: 620 },
            };
          },
        },
      },
    );

    expect(completeCalls).toHaveLength(1);
    expect(completeCalls[0].options.maxTokens).toBe(3200);
    expect(completeCalls[0].options.cacheRetention).toBe('none');
    expect(completeCalls[0].options.samplingParams).toEqual({
      cache_prompt: false,
      chat_template_kwargs: { enable_thinking: false },
    });
    const promptSent = completeCalls[0].context.messages[0].content[0].text;
    expect(promptSent).toContain('橫濱晚餐吃什麼');
    expect(promptSent).not.toContain('internal verbose thoughts should be omitted');
    expect(promptSent).toContain('chars omitted'); // 2000-char toolResult truncated to 800
    expect(res?.compaction).toMatchObject({
      firstKeptEntryId: 'kept-1',
      tokensBefore: 187500,
      details: { mode: 'life-rolling-memory' },
    });
    expect(res.compaction.summary).toContain('橫濱晚餐規劃中');

    // Aborted signal returns undefined cleanly (never persists partial summary)
    ac.abort();
    const abortedRes = await compactHandler(
      {
        preparation: {
          firstKeptEntryId: 'kept-1',
          tokensBefore: 187500,
          messagesToSummarize: [{ role: 'user', content: 'hi' }],
          turnPrefixMessages: [],
        },
        signal: ac.signal,
      },
      {
        model: { id: 'qwen4', provider: 'local', api: 'openai-completions', baseUrl: 'http://localhost:8011/v1' },
        sessionManager: { getBranch: () => [] },
        modelRegistry: {
          complete: async () => ({ stopReason: 'aborted', content: [] }),
        },
      },
    );
    expect(abortedRes).toBeUndefined();
  });

  it('recalls pruned older details from THIS Life session via recall_life_history', async () => {
    process.env.PIWEB_LIFE_MODE = '1';
    const tools: any[] = [];
    piwebLifeMemory({
      on: vi.fn(),
      registerTool: (tool: any) => tools.push(tool),
    } as any);

    const recall = tools.find((t) => t.name === 'recall_life_history')!;
    const branch = [
      {
        type: 'message',
        timestamp: '2026-12-28T05:10:00Z',
        message: { role: 'user', content: [{ type: 'text', text: '鎌倉附近有推薦的日歸溫泉嗎？' }] },
      },
      {
        type: 'message',
        timestamp: '2026-12-28T05:11:00Z',
        message: { role: 'assistant', content: [{ type: 'text', text: '推薦稻村崎溫泉（稲村ヶ崎温泉），面向江之島海景，大人 ¥1,500。' }] },
      },
      {
        type: 'message',
        timestamp: '2027-01-01T10:00:00Z',
        message: { role: 'user', content: [{ type: 'text', text: '橫濱晚餐吃什麼好？' }] },
      },
    ];

    const out = await recall.execute(
      'tc-1',
      { query: '鎌倉 溫泉' },
      undefined,
      undefined,
      { sessionManager: { getBranch: () => branch } },
    );
    expect(out.details?.matches).toBeGreaterThan(0);
    expect(out.content[0].text).toContain('稲村ヶ崎温泉');
    expect(out.content[0].text).toContain('2026-12-28');

    // Date filter works cleanly
    const dateFiltered = searchSessionHistory(branch, '晚餐', { date: '2027-01-01' });
    expect(dateFiltered).toHaveLength(1);
    expect(dateFiltered[0]!.excerpt).toContain('橫濱晚餐');
    expect(extractSearchTerms('稲村ヶ崎温泉 ABC')).toContain('abc');
    expect(serializeLifeConversation([{ role: 'user', content: [{ type: 'image' }] }])).toContain('[attached image]');
  });
});
