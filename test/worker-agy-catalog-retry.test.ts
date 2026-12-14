import { beforeEach, describe, expect, it, vi } from 'vitest';

// 2026-12-14: after a reboot the worker published its model list before agy
// could reach Google, and the next publish was ten minutes away. The picker had
// no agy model for that long.

const state = vi.hoisted(() => ({
  agy: [] as Array<{ ref: string; provider: string }>,
  setMeta: undefined as any,
}));
state.setMeta = vi.fn();

vi.mock('../src/db.js', () => ({
  claimDeletedSessionsForPurge: vi.fn(),
  closeDb: vi.fn(),
  initDb: vi.fn(),
  listExpiredDeletedSessions: vi.fn(() => []),
  setMeta: (...args: unknown[]) => state.setMeta(...args),
}));
vi.mock('../src/session/purge.js', () => ({
  purgeSessionBatch: vi.fn(),
  recoverPendingSessionPurges: vi.fn().mockResolvedValue(0),
}));
vi.mock('../src/agent/model-catalog.js', () => ({
  listAvailableModels: () => [{ ref: 'local/qwen', provider: 'local' }, ...state.agy],
  primeModelRegistry: vi.fn().mockResolvedValue(undefined),
  reloadModelConfig: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/agent/agy.js', () => ({
  cachedAgyModels: () => state.agy,
  listAgyModels: async () => state.agy,
}));
vi.mock('../src/agent/pi-default-model.js', () => ({ piDefaultModelRef: () => 'local/qwen' }));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('../src/config.js', () => ({
  config: {
    agyEnabled: true,
    dbPath: ':memory:',
    piBin: 'pi',
    piModel: '',
    sessionsDir: '/tmp/piweb-worker-agy-catalog',
    webTrashRetentionDays: 30,
  },
}));
vi.mock('../src/transport/index.js', () => ({ setTransport: vi.fn() }));
vi.mock('../src/transport/web.js', () => ({ webTransport: {} }));
vi.mock('../src/agent/queue.js', () => ({
  startProcessingLoop: vi.fn(),
  stopProcessingLoop: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/worker/control.js', () => ({ startControlLoop: vi.fn(), stopControlLoop: vi.fn() }));
vi.mock('../src/worker/session-title.js', () => ({
  startSessionTitleLoop: vi.fn(),
  stopSessionTitleLoop: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/worker/subscriptions.js', () => ({
  startSubscriptionLoop: vi.fn().mockResolvedValue(undefined),
  stopSubscriptionLoop: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/commands/extension-runner.js', () => ({
  discoverPiExtensionCommands: vi.fn().mockResolvedValue([]),
}));
vi.mock('../src/agent/scheduler.js', () => ({ startScheduler: vi.fn(() => vi.fn()) }));
vi.mock('../src/session/archive-cleanup.js', () => ({ startArchiveCleanup: vi.fn(() => vi.fn()) }));
vi.mock('../src/agent/secret-handoff.js', () => ({ initSecretKey: vi.fn(), sweepSecretFiles: vi.fn() }));

const GEMINI = { ref: 'agy/gemini-test-high', provider: 'agy' };

/** Each published model list, as its refs. */
function published(): string[][] {
  return state.setMeta.mock.calls
    .filter(([key]: [string]) => key === 'models')
    .map(([, value]: [string, string]) => JSON.parse(value).map((model: { ref: string }) => model.ref));
}

beforeEach(() => {
  state.setMeta.mockClear();
  state.agy = [];
  vi.resetModules();
  vi.useFakeTimers();
});

describe('model catalog while agy has listed nothing', () => {
  it('publishes again seconds later, and stops once agy is listed', async () => {
    const { startWorker, stopWorker } = await import('../src/worker/index.js');
    await startWorker();
    expect(published()).toEqual([['local/qwen']]);

    // The network is up now: agy lists its models.
    state.agy = [GEMINI];
    await vi.advanceTimersByTimeAsync(15_000);
    expect(published()).toEqual([['local/qwen'], ['local/qwen', 'agy/gemini-test-high']]);

    // Listed: nothing more until the ordinary ten-minute refresh.
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(published()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(published()).toHaveLength(3);

    await stopWorker();
    vi.useRealTimers();
  });

  it('gives up the quick tries when agy never lists anything', async () => {
    const { startWorker, stopWorker } = await import('../src/worker/index.js');
    await startWorker();

    // 15 + 30 + 60 + 120 + 240 s of quick tries, all inside the first 10 minutes.
    await vi.advanceTimersByTimeAsync(9 * 60_000 + 59_000);
    expect(published()).toHaveLength(6);
    // From here only the ten-minute refresh publishes.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(published()).toHaveLength(8);

    await stopWorker();
    vi.useRealTimers();
  });

  it('drops a waiting try when the worker stops', async () => {
    const { startWorker, stopWorker } = await import('../src/worker/index.js');
    await startWorker();
    await stopWorker();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(published()).toHaveLength(1);
    vi.useRealTimers();
  });
});
