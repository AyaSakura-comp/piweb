import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 2026-12-14: 「Agy 的模型從列表不見了」 after a reboot. The worker starts before
// the network is up; agy then answers "Please sign in to view available models"
// (its token refresh could not reach Google) and lists its models fine a few
// seconds later. A fake agy plays that here.

// Never touch the host's agy sign-in.
vi.mock('../src/agy-usage.js', () => ({ ensureFreshAgyToken: async () => undefined }));

/**
 * Each `agy models` run takes the next step of FAKE_AGY_PLAN: `signin` (exit 1,
 * as right after a boot), `empty` (exit 0, no models) or `ok`.
 */
const FAKE_AGY = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const calls = path.join(process.env.FAKE_AGY_ROOT, 'calls');
const n = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').length : 0;
fs.appendFileSync(calls, '.');
const plan = process.env.FAKE_AGY_PLAN.split(',');
const step = (plan[n] || plan[plan.length - 1]).trim();
console.error('Fetching available models...');
if (step === 'signin') {
  console.error('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.');
  process.exit(1);
}
if (step === 'ok') {
  console.log('gemini-test-high\\tGemini Test (High)');
  console.log('claude-test-low\\tClaude Test (Low)');
}
process.exit(0);
`;

let root = '';
let savedBin = '';

beforeEach(async () => {
  vi.resetModules();
  root = mkdtempSync(join(tmpdir(), 'piweb-agy-models-'));
  const executable = join(root, 'agy');
  writeFileSync(executable, FAKE_AGY);
  chmodSync(executable, 0o755);
  process.env.FAKE_AGY_ROOT = root;
  const { config } = await import('../src/config.js');
  savedBin = config.agyBin;
  config.agyBin = executable;
  // Only the clock is faked: the fake agy still runs for real.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-14T13:36:09Z'));
});

afterEach(async () => {
  vi.useRealTimers();
  const { config } = await import('../src/config.js');
  config.agyBin = savedBin;
  delete process.env.FAKE_AGY_ROOT;
  delete process.env.FAKE_AGY_PLAN;
  rmSync(root, { recursive: true, force: true });
});

const runs = () => (existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').length : 0);
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const ids = (models: Array<{ id: string }>) => models.map((model) => model.id);

describe('agy model list when agy is not ready', () => {
  it('asks again seconds after a failed listing, not five minutes later', async () => {
    process.env.FAKE_AGY_PLAN = 'signin,ok';
    const { listAgyModels, cachedAgyModels } = await import('../src/agent/agy.js');
    // The import itself runs the first listing (through model-catalog's startup
    // prime in the worker); wait for whichever comes first to settle.
    expect(await listAgyModels({ forceRefresh: true })).toEqual([]);
    const failed = runs();

    later(16);
    expect(ids(await listAgyModels())).toEqual(['gemini-test-high', 'claude-test-low']);
    expect(runs()).toBe(failed + 1);
    expect(ids(cachedAgyModels())).toEqual(['gemini-test-high', 'claude-test-low']);
  });

  it('waits longer after each failure in a row', async () => {
    process.env.FAKE_AGY_PLAN = 'signin';
    const { listAgyModels } = await import('../src/agent/agy.js');
    await listAgyModels({ forceRefresh: true });
    await listAgyModels({ forceRefresh: true });
    const failed = runs();
    expect(failed).toBeGreaterThanOrEqual(2);

    // Second failure in a row: 30 s, so 20 s later nothing is spawned.
    later(20);
    await listAgyModels();
    expect(runs()).toBe(failed);
    later(11);
    await listAgyModels();
    expect(runs()).toBe(failed + 1);
  });

  it('keeps the models it had when agy answers with an empty list', async () => {
    process.env.FAKE_AGY_PLAN = 'ok,empty';
    const { listAgyModels, cachedAgyModels } = await import('../src/agent/agy.js');
    expect(ids(await listAgyModels({ forceRefresh: true }))).toHaveLength(2);
    const listed = cachedAgyModels();

    expect(ids(await listAgyModels({ forceRefresh: true }))).toEqual(['gemini-test-high', 'claude-test-low']);
    // Unchanged list, same array: the catalog built from it stays valid.
    expect(cachedAgyModels()).toBe(listed);
  });

  it('hands out one array for "no models" until agy lists some', async () => {
    process.env.FAKE_AGY_PLAN = 'signin';
    const { listAgyModels, cachedAgyModels } = await import('../src/agent/agy.js');
    await listAgyModels({ forceRefresh: true });
    expect(cachedAgyModels()).toEqual([]);
    expect(cachedAgyModels()).toBe(cachedAgyModels());
  });
});
