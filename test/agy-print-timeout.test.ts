import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// 2026-12-04 「agy 會在這種等待的時候突然完全沒有回應」: a two-hour agy turn ended
// on "現在重新編譯 V2 並檢查…" and nothing more. agy 1.5.24's --print-timeout
// (60m) does not stop the turn: it prints a result with status SUCCESS,
// finished_reason print_timeout and the text so far, then stops printing, and
// exits once stdin closes. PiWeb took that result as the answer. Measured on
// the real agy (print-timeout 30s, three 20 s commands): a message on the open
// stdin joins the running turn and agy prints on to the real result.

const fake = vi.hoisted(() => ({ root: '' }));

vi.mock('../src/session/path.js', async (original) => ({
  ...(await original<typeof import('../src/session/path.js')>()),
  resolveChannelSessionDir: () => fake.root,
}));
vi.mock('../src/agent/agy-task-transcript.js', () => ({ readAgyTaskTranscript: () => [] }));
// Never touch the host's agy sign-in.
vi.mock('../src/agy-usage.js', () => ({ ensureFreshAgyToken: async () => undefined }));

/**
 * FAKE_AGY_PLAN picks how the fake behaves after its first print window:
 * `keeps-going` answers a keep-going message with the rest of the turn,
 * `wedged` holds a tool call open past the window, `exits` quits on the
 * keep-going message without a result, `silent` never prints anything,
 * `busy-window` has a 503 inside the first window: agy then labels it
 * \`error\` with the 503's text (seen live), only ending on time;
 * `ended-early` ends the turn on an error at once and exits 0.
 */
const FAKE_AGY = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.FAKE_AGY_ROOT;
const plan = process.env.FAKE_AGY_PLAN;
const emit = (x) => console.log(JSON.stringify(x));
const tool = (index, state, command) => emit({ event: 'step_update', step_update: {
  step_index: index, step_type: 'tool', tool_name: 'run_command', state,
  tool_info: { parameters: { CommandLine: command } } } });
const cutOff = (response) => emit({ event: 'result', result: {
  status: 'SUCCESS', response, finished_reason: 'print_timeout' } });
const BUSY = 'API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available for model gemini-test on the server';
const failed = (response, error) => emit({ event: 'result', result: {
  status: 'ERROR', response, error, finished_reason: 'error' } });
let lines = 0;
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const input = JSON.parse(line).message.content;
  fs.appendFileSync(path.join(root, 'inputs.jsonl'), JSON.stringify(input) + '\\n');
  lines++;
  if (plan === 'silent') return;
  if (lines === 1) {
    emit({ event: 'init', conversation_id: '12345678-1234-1234-1234-123456789012' });
    if (plan === 'busy-window') {
      tool(2, 'ACTIVE', 'ninja -C build');
      tool(2, 'DONE', 'ninja -C build');
      // The 1s window (config.agyPrintTimeout) runs out.
      setTimeout(() => failed('現在重新編譯 V2 並檢查所有 kernel。', BUSY), 1000);
      return;
    }
    if (plan === 'ended-early') {
      failed('Checked the first file.', 'tool executor crashed');
      return;
    }
    if (plan === 'wedged') {
      tool(2, 'ACTIVE', 'node server.js');
      setTimeout(() => cutOff('Starting the server.'), 1300);
      return;
    }
    tool(2, 'ACTIVE', 'ninja -C build');
    tool(2, 'DONE', 'ninja -C build');
    cutOff('現在重新編譯 V2 並檢查所有 kernel。');
    return;
  }
  if (plan === 'exits') process.exit(0);
  tool(4, 'ACTIVE', 'python3 audit_vgpr_spills.py');
  tool(4, 'DONE', 'python3 audit_vgpr_spills.py');
  emit({ event: 'result', result: { status: 'SUCCESS', response: 'V2 重新編譯完成，沒有 spill。' } });
});
rl.on('close', () => process.exit(0));
`;

let saved: { bin: string; printTimeout: string; turnLimit: string; retries: number[] };

beforeEach(async () => {
  fake.root = mkdtempSync(join(tmpdir(), 'agy-print-timeout-'));
  const bin = join(fake.root, 'agy');
  writeFileSync(bin, FAKE_AGY, { mode: 0o700 });
  process.env.FAKE_AGY_ROOT = fake.root;
  const { config } = await import('../src/config.js');
  saved = {
    bin: config.agyBin,
    printTimeout: config.agyPrintTimeout,
    turnLimit: config.agyTurnLimit,
    retries: config.agyRetryDelaysMs,
  };
  config.agyBin = bin;
  config.agyPrintTimeout = '1s';
  config.agyTurnLimit = '1h';
  config.agyRetryDelaysMs = [];
});

afterEach(async () => {
  const { config } = await import('../src/config.js');
  config.agyBin = saved.bin;
  config.agyPrintTimeout = saved.printTimeout;
  config.agyTurnLimit = saved.turnLimit;
  config.agyRetryDelaysMs = saved.retries;
  delete process.env.FAKE_AGY_PLAN;
  delete process.env.FAKE_AGY_ROOT;
  rmSync(fake.root, { recursive: true, force: true });
});

const inputs = (): string[] => {
  const file = join(fake.root, 'inputs.jsonl');
  return existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
};

it('keeps a turn going past a print window, and answers with the end of the turn', async () => {
  process.env.FAKE_AGY_PLAN = 'keeps-going';
  const { invokeAgy, AGY_KEEP_GOING } = await import('../src/agent/agy.js');
  const result = await invokeAgy('channel', 'optimize prefill', { isCurrent: () => true });

  expect(result).toMatchObject({ ok: true, text: 'V2 重新編譯完成，沒有 spill。' });
  expect(inputs()).toEqual([expect.stringContaining('optimize prefill'), AGY_KEEP_GOING]);
});

it('never delivers the partial text when agy ends after a print window', async () => {
  process.env.FAKE_AGY_PLAN = 'exits';
  const { invokeAgy } = await import('../src/agent/agy.js');
  const result = await invokeAgy('channel', 'optimize prefill', { isCurrent: () => true });

  expect(result.ok).toBe(false);
  expect(result.aborted).toBeFalsy();
  expect(result.error).toContain('continue');
  expect(result.error).not.toMatch(/SIGTERM|code 143/);
});

it('stops a turn whose tool call ran through the whole window, naming the call', async () => {
  process.env.FAKE_AGY_PLAN = 'wedged';
  const { invokeAgy } = await import('../src/agent/agy.js');
  const result = await invokeAgy('channel', 'start the server', { isCurrent: () => true });

  expect(result.ok).toBe(false);
  expect(result.error).toContain('一個工具呼叫跑了整段時間都沒有回應');
  expect(result.error).toContain('node server.js');
  // Nothing kept the wedged turn going.
  expect(inputs()).toHaveLength(1);
});

it('says so when a turn reaches AGY_TURN_LIMIT, rather than ending in silence', async () => {
  process.env.FAKE_AGY_PLAN = 'silent';
  const { config } = await import('../src/config.js');
  config.agyTurnLimit = '1s';
  const { invokeAgy } = await import('../src/agent/agy.js');
  const result = await invokeAgy('channel', 'optimize prefill', { isCurrent: () => true });

  expect(result.aborted).toBeFalsy();
  expect(result.ok).toBe(false);
  expect(result.error).toContain('AGY_TURN_LIMIT=1s');
  expect(result.error).toContain('continue');
  // The queue would run the whole message again on SIGTERM wording.
  expect(result.error).not.toMatch(/SIGTERM|SIGKILL|code 1[34][37]/);
});

it('keeps a turn going when a 503 inside the window made agy call it an error', async () => {
  process.env.FAKE_AGY_PLAN = 'busy-window';
  const { invokeAgy, AGY_KEEP_GOING } = await import('../src/agent/agy.js');
  const result = await invokeAgy('channel', 'optimize prefill', { isCurrent: () => true });

  expect(result).toMatchObject({ ok: true, text: 'V2 重新編譯完成，沒有 spill。' });
  expect(inputs()).toEqual([expect.stringContaining('optimize prefill'), AGY_KEEP_GOING]);
});

it('does not deliver a turn agy ended early on an error, though it exits 0 with text', async () => {
  process.env.FAKE_AGY_PLAN = 'ended-early';
  const { invokeAgy } = await import('../src/agent/agy.js');
  const result = await invokeAgy('channel', 'optimize prefill', { isCurrent: () => true });

  expect(result.ok).toBe(false);
  expect(result.error).toContain('tool executor crashed');
  expect(inputs()).toHaveLength(1);
});
