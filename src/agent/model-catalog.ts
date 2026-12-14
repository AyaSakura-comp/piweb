import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { Model } from '@earendil-works/pi-ai';
import { THINKING_LEVELS, type ThinkingLevel } from '../types.js';
import { getModelSupportedThinkingLevels } from './pi-ai-compat.js';
import { cachedAgyModels, listAgyModels, AGY_PROVIDER, isAgyModelRef, agyModelId } from './agy.js';
import { config } from '../config.js';
import { listClaudeTmuxModels } from './claude-tmux.js';

const CACHE_TTL_MS = 30_000;

export interface AvailableModelInfo {
  ref: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  supportsXhigh: boolean;
  supportedThinkingLevels?: ThinkingLevel[];
}

interface ModelCache {
  loadedAt: number;
  models: AvailableModelInfo[];
  /** The agy list this was built from; a different one means the list is out of date. */
  agy: AvailableModelInfo[];
}

let cache: ModelCache | undefined;

// pi >= 0.84 replaced the synchronous AuthStorage-backed registry with an
// async ModelRuntime: `new ModelRegistry(authStorage)` builds a facade whose
// every method throws (`this.runtime.refresh is not a function`). The runtime
// has to be created once, asynchronously, and then read synchronously from its
// snapshot — so prime it at worker startup and reuse it here.
let registryPromise: Promise<ModelRegistry> | undefined;
let registryInstance: ModelRegistry | undefined;
let runtimeInstance: ModelRuntime | undefined;

export async function primeModelRegistry(): Promise<ModelRegistry> {
  if (!registryPromise) {
    registryPromise = ModelRuntime.create({ allowModelNetwork: true })
      .then((runtime) => {
        runtimeInstance = runtime;
        registryInstance = new ModelRegistry(runtime);
        return registryInstance;
      })
      .catch((err) => {
        // Let a later call retry rather than caching the failure forever.
        registryPromise = undefined;
        throw err;
      });
  }
  return registryPromise;
}

export async function getModelRuntime(): Promise<ModelRuntime> {
  await primeModelRegistry();
  if (!runtimeInstance) throw new Error('Pi model runtime is unavailable');
  return runtimeInstance;
}

// The runtime reads ~/.pi/agent/models.json once, at creation. Re-read it so a
// provider added while the worker is running reaches the catalog without a
// restart. Network catalogs are left to their own refresh path.
export async function reloadModelConfig(): Promise<void> {
  if (!runtimeInstance) return;
  await runtimeInstance.refresh({ allowNetwork: false });
}

export function listAvailableModels(options?: { forceRefresh?: boolean }): AvailableModelInfo[] {
  const forceRefresh = options?.forceRefresh ?? false;
  const now = Date.now();

  // agy's list arrives on its own schedule (a separate CLI, slow right after a
  // boot). A list built before it arrived must not be served again, or the
  // picker goes without every agy model until the next refresh.
  const agyModels = cachedAgyModels();
  if (
    !forceRefresh &&
    cache &&
    cache.agy === agyModels &&
    now - cache.loadedAt < CACHE_TTL_MS
  ) {
    return cache.models;
  }

  const registry = registryInstance;
  if (!registry) {
    // Not primed yet (or priming failed): kick it off and serve whatever we
    // have instead of throwing, so message processing is never blocked on it.
    void primeModelRegistry().catch(() => undefined);
    const fallback =
      cache?.models ?? cachedAgyModels().concat(listClaudeTmuxModels(config.claudeTmuxEnabled));
    return fallback.slice().sort((a, b) => a.ref.localeCompare(b.ref));
  }

  // agy is a separate CLI, so its catalog is fetched out of band and merged
  // from cache. Kick off a refresh here and use whatever the last one produced;
  // the eager prime below makes the first render already populated.
  void listAgyModels({ forceRefresh });

  const models = registry
    .getAvailable()
    .map(toAvailableModelInfo)
    .concat(agyModels, listClaudeTmuxModels(config.claudeTmuxEnabled))
    .filter((model) => !(process.env.PIWEB_HIDDEN_MODELS ?? '').split(',').map((ref) => ref.trim()).includes(model.ref))
    .sort((a, b) => a.ref.localeCompare(b.ref));

  cache = { loadedAt: now, models, agy: agyModels };
  return models;
}

// Populate the agy catalog at startup so the first model-picker render already
// lists the Gemini models rather than waiting for a later refresh.
void listAgyModels();

export function resolveModelReference(
  ref: string,
  models = listAvailableModels(),
): AvailableModelInfo | undefined {
  const raw = ref.trim();
  if (!raw) return undefined;

  const lower = raw.toLowerCase();
  const normalized = normalize(raw);

  // 1) Exact canonical ref
  let match = models.find((m) => m.ref.toLowerCase() === lower);
  if (match) return match;

  // 2) Exact id / exact name
  match = models.find((m) => m.id.toLowerCase() === lower || m.name.toLowerCase() === lower);
  if (match) return match;

  // 3) Exact normalized match (handles 4.6 vs 4-6)
  match = models.find(
    (m) =>
      normalize(m.ref) === normalized ||
      normalize(m.id) === normalized ||
      normalize(m.name) === normalized,
  );
  if (match) return match;

  // 4) Partial normalized match
  const partialMatches = models.filter(
    (m) =>
      normalize(m.ref).includes(normalized) ||
      normalize(m.id).includes(normalized) ||
      normalize(m.name).includes(normalized),
  );

  if (partialMatches.length > 0) {
    // Prefer exact startsWith on canonical ref, otherwise the first sorted match.
    partialMatches.sort(
      (a, b) => scoreModelMatch(b, raw) - scoreModelMatch(a, raw) || a.ref.localeCompare(b.ref),
    );
    return partialMatches[0];
  }

  // If explicitly an agy model ref and agy is enabled, synthesize valid model info
  if (isAgyModelRef(raw) && config.agyEnabled) {
    const id = agyModelId(raw);
    return {
      ref: `${AGY_PROVIDER}/${id}`,
      provider: AGY_PROVIDER,
      id,
      name: id,
      reasoning: true,
      supportsXhigh: false,
      supportedThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
    };
  }

  return undefined;
}

export function autocompleteModels(query: string, limit = 25): AvailableModelInfo[] {
  const models = listAvailableModels();
  const trimmed = query.trim();
  if (!trimmed) {
    return models.slice(0, limit);
  }

  const normalized = normalize(trimmed);
  return models
    .filter(
      (m) =>
        normalize(m.ref).includes(normalized) ||
        normalize(m.id).includes(normalized) ||
        normalize(m.name).includes(normalized),
    )
    .sort(
      (a, b) =>
        scoreModelMatch(b, trimmed) - scoreModelMatch(a, trimmed) || a.ref.localeCompare(b.ref),
    )
    .slice(0, limit);
}

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

export interface ThinkingResolution {
  requested: ThinkingLevel;
  effective: ThinkingLevel;
  adjusted: boolean;
  reason?: 'non_reasoning' | 'unsupported_level';
}

export function resolveThinkingForModel(
  model: AvailableModelInfo | undefined,
  desired: ThinkingLevel,
): ThinkingResolution {
  if (!model) {
    return { requested: desired, effective: desired, adjusted: false };
  }

  if (!model.reasoning && desired !== 'off') {
    return {
      requested: desired,
      effective: 'off',
      adjusted: true,
      reason: 'non_reasoning',
    };
  }

  const supported =
    model.supportedThinkingLevels ??
    ([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      ...(model.supportsXhigh ? ['xhigh'] : []),
    ] as ThinkingLevel[]);
  if (!supported.includes(desired)) {
    const requestedIndex = THINKING_LEVELS.indexOf(desired);
    // Match Pi's nearest-level behavior: prefer the next higher capability,
    // then fall back downward. Thus xhigh becomes max when max is available.
    const higher = THINKING_LEVELS.slice(requestedIndex).find((level) =>
      supported.includes(level),
    );
    const lower = [...THINKING_LEVELS.slice(0, requestedIndex)]
      .reverse()
      .find((level) => supported.includes(level));
    return {
      requested: desired,
      effective: higher ?? lower ?? 'off',
      adjusted: true,
      reason: 'unsupported_level',
    };
  }

  return { requested: desired, effective: desired, adjusted: false };
}

export function toModelChoiceName(model: AvailableModelInfo): string {
  const label = model.name && model.name !== model.id ? `${model.ref} — ${model.name}` : model.ref;
  return label.length > 100 ? `${label.slice(0, 97)}...` : label;
}

function toAvailableModelInfo(model: Model<any>): AvailableModelInfo {
  const supportedThinkingLevels = model.reasoning
    ? getModelSupportedThinkingLevels(model).filter(isThinkingLevel)
    : (['off'] as ThinkingLevel[]);
  return {
    ref: `${model.provider}/${model.id}`,
    provider: model.provider,
    id: model.id,
    name: model.name || model.id,
    reasoning: Boolean(model.reasoning),
    supportsXhigh: supportedThinkingLevels.includes('xhigh'),
    supportedThinkingLevels,
  };
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function scoreModelMatch(model: AvailableModelInfo, rawQuery: string): number {
  const query = rawQuery.trim().toLowerCase();
  const normalizedQuery = normalize(rawQuery);
  if (!query) return 0;

  let score = 0;
  if (model.ref.toLowerCase() === query) score += 1000;
  if (model.id.toLowerCase() === query) score += 900;
  if (model.name.toLowerCase() === query) score += 800;
  if (normalize(model.ref) === normalizedQuery) score += 700;
  if (normalize(model.id) === normalizedQuery) score += 650;
  if (normalize(model.name) === normalizedQuery) score += 600;
  if (model.ref.toLowerCase().startsWith(query)) score += 500;
  if (model.id.toLowerCase().startsWith(query)) score += 450;
  if (model.name.toLowerCase().startsWith(query)) score += 400;
  if (normalize(model.ref).includes(normalizedQuery)) score += 100;
  if (normalize(model.id).includes(normalizedQuery)) score += 80;
  if (normalize(model.name).includes(normalizedQuery)) score += 60;
  return score;
}
