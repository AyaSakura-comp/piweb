/**
 * Worker entrypoint — runs pi.
 *
 * In the default deployment this runs on the HOST (systemd user unit) rather
 * than in the container, so pi keeps the host access that makes it useful here:
 * systemctl, docker, the ROCm GPU, and the project checkouts under ~/src. The
 * web server in Docker talks to it purely through the shared SQLite database.
 */

import {
  claimDeletedSessionsForPurge,
  initDb,
  closeDb,
  setMeta,
  listExpiredDeletedSessions,
} from '../db.js';
import { purgeSessionBatch, recoverPendingSessionPurges } from '../session/purge.js';
import { listAvailableModels, primeModelRegistry, reloadModelConfig } from '../agent/model-catalog.js';
import { builtinModeThinking } from '../agent/channel-settings.js';
import { piDefaultModelRef } from '../agent/pi-default-model.js';
import { cachedAgyModels, listAgyModels } from '../agent/agy.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { setTransport } from '../transport/index.js';
import { webTransport } from '../transport/web.js';
import { startProcessingLoop, stopProcessingLoop } from '../agent/queue.js';
import { startControlLoop, stopControlLoop } from './control.js';
import { startSessionTitleLoop, stopSessionTitleLoop } from './session-title.js';
import { startHotKeywordsLoop } from './hot-keywords-job.js';
import { startSubscriptionLoop, stopSubscriptionLoop } from './subscriptions.js';
import { startScheduler } from '../agent/scheduler.js';
import { startArchiveCleanup } from '../session/archive-cleanup.js';
import { startClaudeTmuxReaper } from '../agent/claude-tmux-reaper.js';
import { discoverPiExtensionCommands } from '../commands/extension-runner.js';
import { COMMANDS } from '../commands/catalog.js';
import { initSecretKey, sweepSecretFiles } from '../agent/secret-handoff.js';

// Both of these return their own stop function rather than exporting one.
let stopHotKeywords: () => void = () => {};
let stopScheduler: () => void = () => {};
let stopArchiveCleanup: () => void = () => {};
let stopClaudeTmuxReaper: () => void = () => {};
let modelRefreshTimer: NodeJS.Timeout | undefined;
let agyCatalogRetryTimer: NodeJS.Timeout | undefined;
let agyCatalogRetries = 0;
let extCommandRefreshTimer: NodeJS.Timeout | undefined;
let trashSweepTimer: NodeJS.Timeout | undefined;
let subscriptionRetryTimer: NodeJS.Timeout | undefined;
let subscriptionStartAttempt: Promise<void> | undefined;
let workerRunning = false;
let workerLifecycleGeneration = 0;
let subscriptionRetryDelayMs = 1_000;

const EXT_COMMAND_REFRESH_MS = 60 * 60 * 1000;

const MODEL_REFRESH_MS = 10 * 60 * 1000;
/**
 * Sooner publishes while agy has listed nothing. Right after a boot the network
 * is not up when the worker starts, and waiting for the ten-minute refresh left
 * the picker without any agy model. After the last one the normal refresh
 * carries on (agy not installed, or signed out).
 */
const AGY_CATALOG_RETRY_MS = [15_000, 30_000, 60_000, 120_000, 240_000];
const TRASH_SWEEP_MS = 60 * 60 * 1000;
const SUBSCRIPTION_RETRY_INITIAL_MS = 1_000;
const SUBSCRIPTION_RETRY_MAX_MS = 60_000;

function startSubscriptionManager(generation: number): Promise<void> {
  if (!workerRunning || generation !== workerLifecycleGeneration) return Promise.resolve();
  if (subscriptionStartAttempt) return subscriptionStartAttempt;

  const attempt = startSubscriptionLoop()
    .then(async () => {
      subscriptionRetryDelayMs = SUBSCRIPTION_RETRY_INITIAL_MS;
      if (!workerRunning || generation !== workerLifecycleGeneration) {
        await stopSubscriptionLoop();
      }
    })
    .catch((err: any) => {
      logger.warn({ err: err.message }, 'Failed to start subscription manager');
      if (!workerRunning || generation !== workerLifecycleGeneration || subscriptionRetryTimer) return;
      const delay = subscriptionRetryDelayMs;
      subscriptionRetryDelayMs = Math.min(delay * 2, SUBSCRIPTION_RETRY_MAX_MS);
      subscriptionRetryTimer = setTimeout(() => {
        subscriptionRetryTimer = undefined;
        void startSubscriptionManager(generation);
      }, delay);
      subscriptionRetryTimer.unref?.();
    })
    .finally(() => {
      if (subscriptionStartAttempt === attempt) subscriptionStartAttempt = undefined;
    });
  subscriptionStartAttempt = attempt;
  return attempt;
}

/**
 * Purge sessions that have sat in the trash past the retention window.
 *
 * Runs in the worker rather than the web tier because it deletes pi's session
 * directories, and the worker is the process that owns them.
 */
async function sweepTrash(): Promise<void> {
  try {
    await recoverPendingSessionPurges();
    const expired = listExpiredDeletedSessions(config.webTrashRetentionDays);
    for (const session of expired) {
      try {
        const batch = claimDeletedSessionsForPurge(
          [session.jid],
          [session.storageToken],
          [session.deletionToken],
          [session.deletedAt],
        );
        const purged = await purgeSessionBatch(batch.batchId);
        logger.info({ jid: session.jid, purged }, 'Purged expired trashed session');
      } catch (err: any) {
        // One active or temporarily unremovable owner must not starve every
        // unrelated expired session behind it until the next hourly sweep.
        logger.warn({ err: err.message, jid: session.jid }, 'Trash session purge deferred');
      }
    }
  } catch (err: any) {
    logger.warn({ err: err.message }, 'Trash sweep failed');
  }
  // Cleared and purged sessions' opened login details leave the runtime dir.
  sweepSecretFiles();
}

/**
 * Publish pi's model list for the web UI's autocomplete. Listing models means
 * spawning pi, which only the worker can do — the web server may be in a
 * container with no pi binary — so it goes through the meta table.
 */
async function publishModelCatalog(): Promise<void> {
  try {
    await reloadModelConfig().catch((err: any) => {
      logger.warn({ err: err.message }, 'Failed to reload pi model config');
    });
    await listAgyModels({ forceRefresh: true }).catch((err: any) => {
      logger.warn({ err: err.message }, 'Failed to list agy models for catalog publish');
    });
    const models = listAvailableModels();
    setMeta('models', JSON.stringify(models));
    // What Settings' "Pi 預設" model means right now.
    setMeta('model.pi_default', config.piModel || piDefaultModelRef() || '');
    logger.debug({ count: models.length }, 'Published model catalog');
  } catch (err: any) {
    logger.warn({ err: err.message }, 'Failed to publish model catalog');
  }
  republishUntilAgyListed();
}

function republishUntilAgyListed(): void {
  if (!config.agyEnabled || !workerRunning) return;
  if (cachedAgyModels().length > 0) {
    if (agyCatalogRetries > 0) logger.info('agy models are back in the model catalog');
    agyCatalogRetries = 0;
    return;
  }
  if (agyCatalogRetryTimer) return;
  const delayMs = AGY_CATALOG_RETRY_MS[agyCatalogRetries];
  if (delayMs === undefined) return;
  agyCatalogRetries += 1;
  agyCatalogRetryTimer = setTimeout(() => {
    agyCatalogRetryTimer = undefined;
    void publishModelCatalog();
  }, delayMs);
}

/**
 * Publish each mode's built-in default thinking for Settings: ordinary
 * sessions' comes from PI_THINKING, which only the worker's environment has.
 */
function publishBuiltinThinking(): void {
  setMeta(
    'thinking.builtin',
    JSON.stringify({
      life: builtinModeThinking('life'),
      standard: builtinModeThinking('standard'),
    }),
  );
}

/**
 * Discover and publish pi's extension slash commands for the web UI's autocomplete.
 */
async function publishExtensionCommands(): Promise<void> {
  try {
    const discovered = await discoverPiExtensionCommands();
    const seen = new Set(discovered.map((c) => c.name));
    const merged = [...discovered];
    // Include built-in worker commands so an already-built web container picks up
    // newly added host commands (e.g. /loop, /task delete) without an image rebuild.
    for (const cmd of COMMANDS) {
      if (!seen.has(cmd.name)) {
        merged.push(cmd);
        seen.add(cmd.name);
      }
    }
    setMeta('extension_commands', JSON.stringify(merged));
    logger.info({ count: merged.length }, 'Published extension commands');
  } catch (err: any) {
    logger.warn({ err: err.message }, 'Failed to publish extension commands');
  }
}

export async function startWorker(): Promise<void> {
  workerRunning = true;
  const lifecycleGeneration = ++workerLifecycleGeneration;
  subscriptionRetryDelayMs = SUBSCRIPTION_RETRY_INITIAL_MS;
  initDb();
  setTransport(webTransport);
  publishBuiltinThinking();
  // Before the queue starts: a turn may need to open login details (🔑).
  initSecretKey();
  await recoverPendingSessionPurges();

  startProcessingLoop();
  startControlLoop();
  startSessionTitleLoop();
  stopHotKeywords = startHotKeywordsLoop();
  stopScheduler = startScheduler();
  stopArchiveCleanup = startArchiveCleanup();
  stopClaudeTmuxReaper = startClaudeTmuxReaper();
  // agy's catalog comes from a separate CLI and merges in from cache, so wait
  // for the first fetch before publishing or the picker's first render after a
  // worker restart would be missing every Gemini model.
  await listAgyModels({ forceRefresh: true });
  // pi's model runtime is created asynchronously; without this the first
  // catalog publish (and any message handled before it settles) sees no models.
  await primeModelRegistry().catch((err: any) => {
    logger.warn({ err: err.message }, 'Failed to initialize pi model runtime');
  });
  await startSubscriptionManager(lifecycleGeneration);
  await publishModelCatalog();
  modelRefreshTimer = setInterval(() => void publishModelCatalog(), MODEL_REFRESH_MS);
  void publishExtensionCommands();
  extCommandRefreshTimer = setInterval(() => void publishExtensionCommands(), EXT_COMMAND_REFRESH_MS);
  void sweepTrash();
  trashSweepTimer = setInterval(() => void sweepTrash(), TRASH_SWEEP_MS);

  logger.info(
    { db: config.dbPath, sessions: config.sessionsDir, piBin: config.piBin },
    'piweb worker started',
  );
}

export async function stopWorker(): Promise<void> {
  workerRunning = false;
  workerLifecycleGeneration += 1;
  if (subscriptionRetryTimer) clearTimeout(subscriptionRetryTimer);
  subscriptionRetryTimer = undefined;
  await subscriptionStartAttempt;
  if (modelRefreshTimer) clearInterval(modelRefreshTimer);
  if (agyCatalogRetryTimer) clearTimeout(agyCatalogRetryTimer);
  agyCatalogRetryTimer = undefined;
  agyCatalogRetries = 0;
  if (extCommandRefreshTimer) clearInterval(extCommandRefreshTimer);
  if (trashSweepTimer) clearInterval(trashSweepTimer);
  stopHotKeywords();
  stopHotKeywords = () => {};
  const controlStopped = stopControlLoop();
  stopScheduler();
  stopArchiveCleanup();
  stopClaudeTmuxReaper();
  const titleStopped = stopSessionTitleLoop();
  const subscriptionStopped = stopSubscriptionLoop();
  const processingStopped = stopProcessingLoop();
  await controlStopped;
  await titleStopped;
  await subscriptionStopped;
  await processingStopped;
  closeDb();
  logger.info('piweb worker stopped');
}
