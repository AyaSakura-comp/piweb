import { afterEach, expect, it, vi } from 'vitest';

// The agy catalog comes from a separate CLI and arrives later than pi's own
// models. After a reboot the worker built its list once before agy answered,
// then published that list again from the 30 s cache: every agy model was
// missing from the picker for the next ten minutes.

const agy = vi.hoisted(() => ({ models: [] as any[] }));

vi.mock('@earendil-works/pi-coding-agent', () => ({
  ModelRuntime: { create: async () => ({}) },
  ModelRegistry: class {
    getAvailable() {
      return [{ provider: 'local-qwen4', id: 'qwen4-35b-a3b', name: 'Qwen4', reasoning: true }];
    }
  },
}));
vi.mock('../src/agent/agy.js', () => ({
  AGY_PROVIDER: 'agy',
  isAgyModelRef: (ref: string) => ref.startsWith('agy/'),
  agyModelId: (ref: string) => ref.slice(4),
  cachedAgyModels: () => agy.models,
  listAgyModels: async () => agy.models,
}));

const gemini = {
  ref: 'agy/gemini-4-neon-high',
  provider: 'agy',
  id: 'gemini-4-neon-high',
  name: 'Gemini 4 Neon (High)',
  reasoning: true,
  supportsXhigh: false,
};

afterEach(() => {
  agy.models = [];
  vi.resetModules();
});

it('lists agy models as soon as agy answers, not when the 30 s cache runs out', async () => {
  const catalog = await import('../src/agent/model-catalog.js');
  await catalog.primeModelRegistry();

  // A turn asks for the list before agy has answered.
  expect(catalog.listAvailableModels().map((m) => m.ref)).toEqual(['local-qwen4/qwen4-35b-a3b']);

  // agy answers a moment later; the next read (the publish) has to include it.
  agy.models = [gemini];
  expect(catalog.listAvailableModels().map((m) => m.ref)).toEqual([
    'agy/gemini-4-neon-high',
    'local-qwen4/qwen4-35b-a3b',
  ]);
});

it('drops agy models from the list when agy stops listing them', async () => {
  agy.models = [gemini];
  const catalog = await import('../src/agent/model-catalog.js');
  await catalog.primeModelRegistry();
  expect(catalog.listAvailableModels().map((m) => m.provider)).toContain('agy');

  agy.models = [];
  expect(catalog.listAvailableModels().map((m) => m.provider)).not.toContain('agy');
});

it('still reuses the list while nothing changed', async () => {
  agy.models = [gemini];
  const catalog = await import('../src/agent/model-catalog.js');
  await catalog.primeModelRegistry();
  const first = catalog.listAvailableModels();
  expect(catalog.listAvailableModels()).toBe(first);
});
