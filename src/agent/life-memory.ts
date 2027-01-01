import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Life-channel conversational memory & fast bounded compaction extension.
 *
 * Loaded ONLY for Life channels (`channel.kind === 'life'`), leaving standard
 * and coding sessions on Pi's default coding compaction untouched.
 */
export const PI_LIFE_MEMORY_EXTENSION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../pi-extensions/piweb-life-memory.ts',
);

/** Extra Pi spawn flags/env when launching a Life channel session. */
export function piLifeMemorySpawn(isLife: boolean): { args: string[]; env: Record<string, string> } {
  if (!isLife) return { args: [], env: {} };
  return {
    args: ['--extension', PI_LIFE_MEMORY_EXTENSION],
    env: { PIWEB_LIFE_MODE: '1' },
  };
}
