import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const originalEnv = { ...process.env };
const tempDirs: string[] = [];
const CONFIG_ENV_KEYS = [
  'DB_PATH',
  'LIFE_RPC_RESIDENT',
  'PI_BIN',
  'PI_CWD',
  'RPC_IDLE_TIMEOUT_MS',
  'SESSIONS_DIR',
];

afterEach(async () => {
  const rpc = await import('../src/agent/rpc-session.js').catch(() => null);
  await rpc?.closeAllRpcSessions();
  const db = await import('../src/db.js').catch(() => null);
  db?.closeDb();
  vi.resetModules();
  for (const key of CONFIG_ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('persistent RPC filesystem ownership', () => {
  it.each([
    { kind: 'life', success: true },
    { kind: 'life', success: false },
    { kind: 'standard', success: true },
  ] as const)(
    'preserves $kind retirement policy after held compaction success=$success',
    async ({ kind, success }) => {
      const root = mkdtempSync(join(tmpdir(), 'piweb-held-compaction-'));
      tempDirs.push(root);
      const dbPath = resolve(root, 'gateway.db');
      const fakePi = resolve(root, 'compact-pi.mjs');
      const finishChildren = resolve(root, 'children-finished');
      const compactStarted = resolve(root, 'compact-started');
      const finishCompact = resolve(root, 'compact-finished');
      writeFileSync(
        fakePi,
        `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
rl.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'prompt') {
    send({ type: 'agent_start' });
    send({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async', widgetLines: ['PI_SUBAGENT_ASYNC_JSON:' + JSON.stringify({ kind: 'pi-subagents.async-status-snapshot', version: 1, runs: [{ state: 'running' }], omitted: {} })] });
    send({ type: 'agent_settled' });
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(finishChildren)})) return;
      clearInterval(timer);
      send({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async' });
    }, 10);
  } else if (command.type === 'compact') {
    fs.writeFileSync(${JSON.stringify(compactStarted)}, 'started');
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(finishCompact)})) return;
      clearInterval(timer);
      send({ type: 'response', id: command.id, command: 'compact', success: ${success}, data: {}, error: 'compact failed' });
    }, 10);
  }
});
`,
      );
      chmodSync(fakePi, 0o755);
      Object.assign(process.env, {
        DB_PATH: dbPath,
        SESSIONS_DIR: resolve(root, 'sessions'),
        PI_BIN: fakePi,
        PI_CWD: root,
        RPC_IDLE_TIMEOUT_MS: '600000',
      });
      vi.resetModules();
      const db = await import('../src/db.js');
      const rpc = await import('../src/agent/rpc-session.js');
      db.initDb();
      const channel =
        kind === 'life'
          ? db.getOrCreateLifeChannel().channel
          : {
              jid: 'web:compact-standard',
              name: 'Standard',
              folder: 'compact_standard',
              requiresTrigger: false,
              isMain: false,
              cwdOverride: '',
            };
      if (kind === 'standard') db.registerChannel(channel);
      const session = rpc.getRpcSession(channel.folder, { channelJid: channel.jid });
      const inspect = new Database(dbPath, { readonly: true });
      const leases = () =>
        (
          inspect
            .prepare('select count(*) as count from channel_operations where channel_jid = ?')
            .get(channel.jid) as { count: number }
        ).count;
      try {
        await session.prompt('hello');
        await vi.waitFor(() => expect(rpc.rpcSessionHasLiveSubagents(channel.folder)).toBe(true));
        // Let the first Life grace expire while children are still active.
        await new Promise((done) => setTimeout(done, 1100));
        writeFileSync(finishChildren, 'done');
        await vi.waitFor(() => expect(rpc.rpcSessionHasLiveSubagents(channel.folder)).toBe(false));
        const compact = session.compact().then(
          () => ({ ok: true, error: '' }),
          (error: Error) => ({ ok: false, error: error.message }),
        );
        await vi.waitFor(() => expect(existsSync(compactStarted)).toBe(true));
        // The rearmed retirement timer now fires during compaction.
        await new Promise((done) => setTimeout(done, 1100));
        expect(leases()).toBe(1);
        expect(session.isAlive).toBe(true);
        if (kind === 'life')
          expect(() =>
            db.archiveLifeSessionAndStartNew({
              archivedJid: 'web:compacting',
              archivedName: 'Compacting',
              expectedFolder: channel.folder,
            }),
          ).toThrow('Life session still has active or queued work');
        writeFileSync(finishCompact, 'done');
        expect(await compact).toEqual({ ok: success, error: success ? '' : 'compact failed' });
        if (kind === 'life') {
          await vi.waitFor(() => expect(leases()).toBe(0), { timeout: 2500 });
          // Resident Life keeps its process, parked without a lease.
          expect(session.isAlive).toBe(true);
          expect(session.isParked).toBe(true);
          db.archiveLifeSessionAndStartNew({
            archivedJid: 'web:after-compact',
            archivedName: 'After compact',
            expectedFolder: channel.folder,
          });
          expect(db.getChannel('web:after-compact')?.kind).toBe('standard');
          // New Life took the folder's channel: the parked process exits.
          await vi.waitFor(() => expect(session.isAlive).toBe(false), { timeout: 3000 });
        } else {
          await new Promise((done) => setTimeout(done, 1100));
          expect(leases()).toBe(1);
          expect(session.isAlive).toBe(true);
        }
      } finally {
        await rpc.closeAllRpcSessions();
        inspect.close();
      }
    },
    10000,
  );

  it.each([
    { mode: 'autonomous', resident: true },
    { mode: 'children', resident: true },
    { mode: 'autonomous', resident: false },
    { mode: 'children', resident: false },
  ] as const)(
    'releases idle Life ownership after $mode work without the ten-minute warm timeout (resident=$resident)',
    async ({ mode, resident }) => {
      const root = mkdtempSync(join(tmpdir(), 'piweb-life-late-retire-'));
      tempDirs.push(root);
      const dbPath = resolve(root, 'gateway.db');
      const fakePi = resolve(root, 'late-life-pi.mjs');
      const finishFile = resolve(root, 'finish');
      writeFileSync(
        fakePi,
        `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
const widget = (state) => send({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async', widgetLines: ['PI_SUBAGENT_ASYNC_JSON:' + JSON.stringify({ kind: 'pi-subagents.async-status-snapshot', version: 1, runs: [{ state }], omitted: {} })] });
rl.on('line', (line) => {
  if (JSON.parse(line).type !== 'prompt') return;
  send({ type: 'agent_start' });
  if (${JSON.stringify(mode)} === 'children') widget('running');
  send({ type: 'agent_settled' });
  if (${JSON.stringify(mode)} === 'autonomous') send({ type: 'agent_start' });
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(finishFile)})) return;
    clearInterval(timer);
    if (${JSON.stringify(mode)} === 'children') {
      send({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async' });
    } else {
      send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'late answer' }] } });
      send({ type: 'agent_settled' });
    }
  }, 10);
});
`,
      );
      chmodSync(fakePi, 0o755);
      process.env.DB_PATH = dbPath;
      process.env.SESSIONS_DIR = resolve(root, 'sessions');
      process.env.PI_BIN = fakePi;
      process.env.PI_CWD = root;
      process.env.RPC_IDLE_TIMEOUT_MS = '600000';
      process.env.LIFE_RPC_RESIDENT = String(resident);
      vi.resetModules();
      const db = await import('../src/db.js');
      const rpc = await import('../src/agent/rpc-session.js');
      const transport = await import('../src/transport/index.js');
      db.initDb();
      const life = db.getOrCreateLifeChannel().channel;
      const sendResponse = vi.fn().mockResolvedValue(true);
      let releaseDelivery!: () => void;
      const delivered = new Promise<void>((resolveDelivery) => {
        releaseDelivery = resolveDelivery;
      });
      transport.setTransport({
        sendResponse,
        sendFilesResponse: vi.fn().mockResolvedValue(true),
        setTyping: vi.fn().mockResolvedValue(undefined),
        clearTyping: vi.fn().mockResolvedValue(undefined),
        createEventStreamer: () => vi.fn().mockResolvedValue(undefined),
      });
      const session = rpc.getRpcSession(life.folder, { channelJid: life.jid });
      const inspect = new Database(dbPath, { readonly: true });
      const leases = () =>
        (
          inspect
            .prepare('select count(*) as count from channel_operations where channel_jid = ?')
            .get(life.jid) as { count: number }
        ).count;
      try {
        await session.prompt('hello', undefined, delivered);
        await vi.waitFor(() =>
          expect(
            mode === 'children'
              ? rpc.rpcSessionHasLiveSubagents(life.folder)
              : rpc.rpcSessionIsStreaming(life.folder),
          ).toBe(true),
        );
        await new Promise((resolveWait) => setTimeout(resolveWait, 1100));
        expect(leases()).toBe(1);
        expect(() =>
          db.archiveLifeSessionAndStartNew({
            archivedJid: 'web:too-early',
            archivedName: 'Early',
            expectedFolder: life.folder,
          }),
        ).toThrow('Life session still has active or queued work');
        writeFileSync(finishFile, 'finish');
        if (mode === 'children')
          await vi.waitFor(() => expect(rpc.rpcSessionHasLiveSubagents(life.folder)).toBe(false));
        await new Promise((resolveWait) => setTimeout(resolveWait, 1100));
        expect(leases()).toBe(1);
        expect(sendResponse).not.toHaveBeenCalled();
        releaseDelivery();
        if (mode === 'autonomous')
          await vi.waitFor(() =>
            expect(sendResponse).toHaveBeenCalledWith(life.jid, 'late answer', expect.any(Object)),
          );
        await vi.waitFor(() => expect(leases()).toBe(0), { timeout: 2500 });
        // Resident: kept warm without a lease. Otherwise: retired.
        expect(session.isAlive).toBe(resident);
        db.archiveLifeSessionAndStartNew({
          archivedJid: 'web:late-life',
          archivedName: 'Late Life',
          expectedFolder: life.folder,
        });
        expect(db.getChannel('web:late-life')?.kind).toBe('standard');
        await vi.waitFor(() => expect(session.isAlive).toBe(false), { timeout: 3000 });
      } finally {
        releaseDelivery();
        await rpc.closeAllRpcSessions();
        inspect.close();
      }
    },
    10000,
  );

  it('holds a durable channel lease while idle and retires the process when deletion revokes it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-ownership-'));
    tempDirs.push(root);
    const dbPath = resolve(root, 'gateway.db');
    const sessionsDir = resolve(root, 'sessions');
    const fakePi = resolve(root, 'fake-pi.mjs');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
rl.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type !== 'prompt') return;
  send({ type: 'agent_start' });
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' } });
  send({ type: 'agent_end', messages: [] });
  send({ type: 'agent_settled' });
});
`,
    );
    chmodSync(fakePi, 0o755);
    process.env.DB_PATH = dbPath;
    process.env.SESSIONS_DIR = sessionsDir;
    process.env.PI_BIN = fakePi;
    process.env.PI_CWD = root;
    process.env.RPC_IDLE_TIMEOUT_MS = '600000';

    vi.resetModules();
    const db = await import('../src/db.js');
    const rpc = await import('../src/agent/rpc-session.js');
    db.initDb();
    db.registerChannel({
      jid: 'web:rpc-owner',
      name: 'RPC owner',
      folder: 'rpc-owner-folder',
      kind: 'standard',
      requiresTrigger: false,
      isMain: false,
      modelOverride: '',
      thinkingOverride: '',
      cwdOverride: '',
    });

    const session = rpc.getRpcSession('rpc-owner-folder', { channelJid: 'web:rpc-owner' });
    await expect(session.prompt('hello')).resolves.toMatchObject({ ok: true, text: 'ok' });

    const inspect = new Database(dbPath);
    try {
      expect(
        (
          inspect
            .prepare(
              "select count(*) as count from channel_operations where channel_jid = 'web:rpc-owner'",
            )
            .get() as { count: number }
        ).count,
      ).toBe(1);
    } finally {
      inspect.close();
    }

    db.softDeleteChannel('web:rpc-owner');
    expect(() => db.claimDeletedSessionsForPurge(['web:rpc-owner'])).toThrow();

    expect(await (rpc as any).sweepRpcSessionOwnership()).toBe(1);
    const batch = db.claimDeletedSessionsForPurge(['web:rpc-owner']);
    expect(batch.targets).toHaveLength(1);
    expect(rpc.rpcSessionIsStreaming('rpc-owner-folder')).toBe(false);
  });

  it('holds ownership until exit and SIGKILLs a child that ignores SIGTERM', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-retirement-'));
    tempDirs.push(root);
    const dbPath = resolve(root, 'gateway.db');
    const sessionsDir = resolve(root, 'sessions');
    const fakePi = resolve(root, 'stubborn-pi.mjs');
    const pidFile = resolve(root, 'child.pid');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 60_000);
const rl = readline.createInterface({ input: process.stdin });
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
rl.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type !== 'prompt') return;
  send({ type: 'agent_start' });
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' } });
  send({ type: 'agent_settled' });
});
`,
    );
    chmodSync(fakePi, 0o755);
    process.env.DB_PATH = dbPath;
    process.env.SESSIONS_DIR = sessionsDir;
    process.env.PI_BIN = fakePi;
    process.env.PI_CWD = root;
    process.env.RPC_IDLE_TIMEOUT_MS = '600000';

    vi.resetModules();
    const db = await import('../src/db.js');
    const rpc = await import('../src/agent/rpc-session.js');
    db.initDb();
    db.registerChannel({
      jid: 'web:stubborn-rpc',
      name: 'Stubborn RPC',
      folder: 'stubborn-rpc-folder',
      kind: 'standard',
      requiresTrigger: false,
      isMain: false,
      modelOverride: '',
      thinkingOverride: '',
      cwdOverride: '',
    });

    const session = rpc.getRpcSession('stubborn-rpc-folder', {
      channelJid: 'web:stubborn-rpc',
    });
    await expect(session.prompt('hello')).resolves.toMatchObject({ ok: true });
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const pid = Number(readFileSync(pidFile, 'utf8'));

    const retirement = rpc.closeRpcSession('stubborn-rpc-folder');
    const leaseWhileTerminating = (() => {
      const inspect = new Database(dbPath, { readonly: true });
      try {
        return (
          inspect
            .prepare(
              "select count(*) as count from channel_operations where channel_jid = 'web:stubborn-rpc'",
            )
            .get() as { count: number }
        ).count;
      } finally {
        inspect.close();
      }
    })();

    if (retirement instanceof Promise) await retirement;
    else await new Promise((resolveWait) => setTimeout(resolveWait, 3_200));

    let childAlive = true;
    try {
      process.kill(pid, 0);
    } catch {
      childAlive = false;
    }
    if (childAlive) process.kill(pid, 'SIGKILL');

    expect(retirement).toBeInstanceOf(Promise);
    expect(leaseWhileTerminating).toBe(1);
    expect(childAlive).toBe(false);
    const inspect = new Database(dbPath, { readonly: true });
    try {
      expect(
        (
          inspect
            .prepare(
              "select count(*) as count from channel_operations where channel_jid = 'web:stubborn-rpc'",
            )
            .get() as { count: number }
        ).count,
      ).toBe(0);
    } finally {
      inspect.close();
    }
  }, 10_000);

  it('retains the durable lease after a post-spawn ChildProcess error until exit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-post-spawn-error-'));
    tempDirs.push(root);
    const dbPath = resolve(root, 'gateway.db');
    const fakePi = resolve(root, 'post-spawn-error-pi.mjs');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import readline from 'node:readline';
setInterval(() => {}, 60_000);
const rl = readline.createInterface({ input: process.stdin });
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
rl.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type !== 'prompt') return;
  send({ type: 'agent_start' });
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' } });
  send({ type: 'agent_settled' });
});
`,
    );
    chmodSync(fakePi, 0o755);
    process.env.DB_PATH = dbPath;
    process.env.SESSIONS_DIR = resolve(root, 'sessions');
    process.env.PI_BIN = fakePi;
    process.env.PI_CWD = root;
    process.env.RPC_IDLE_TIMEOUT_MS = '600000';

    vi.resetModules();
    const db = await import('../src/db.js');
    const rpc = await import('../src/agent/rpc-session.js');
    db.initDb();
    db.registerChannel({
      jid: 'web:post-spawn-error',
      name: 'Post-spawn error',
      folder: 'post-spawn-error-folder',
      kind: 'standard',
      requiresTrigger: false,
      isMain: false,
      modelOverride: '',
      thinkingOverride: '',
      cwdOverride: '',
    });

    const session = rpc.getRpcSession('post-spawn-error-folder', {
      channelJid: 'web:post-spawn-error',
    });
    let proc: any;
    try {
      await expect(session.prompt('hello')).resolves.toMatchObject({ ok: true });
      proc = (session as any).proc;
      expect(proc?.pid).toEqual(expect.any(Number));

      proc.emit('error', new Error('injected post-spawn stream error'));

      const inspect = new Database(dbPath, { readonly: true });
      try {
        expect(
          (
            inspect
              .prepare(
                "select count(*) as count from channel_operations where channel_jid = 'web:post-spawn-error'",
              )
              .get() as { count: number }
          ).count,
        ).toBe(1);
      } finally {
        inspect.close();
      }
    } finally {
      if (proc?.exitCode === null && proc?.signalCode === null) proc.kill('SIGKILL');
      if (proc?.exitCode === null && proc?.signalCode === null) {
        await new Promise<void>((resolveExit) => proc.once('exit', () => resolveExit()));
      }
      await rpc.closeAllRpcSessions();
    }
  });

  it('makes closeAll wait for a retirement already removed from the session map', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-retirement-registry-'));
    tempDirs.push(root);
    const fakePi = resolve(root, 'delayed-retirement-pi.mjs');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import readline from 'node:readline';
const keepAlive = setInterval(() => {}, 60_000);
process.on('SIGTERM', () => {
  setTimeout(() => {
    clearInterval(keepAlive);
    process.exit(0);
  }, 150);
});
const rl = readline.createInterface({ input: process.stdin });
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
rl.on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type !== 'prompt') return;
  send({ type: 'agent_start' });
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' } });
  send({ type: 'agent_settled' });
});
`,
    );
    chmodSync(fakePi, 0o755);
    process.env.DB_PATH = ':memory:';
    process.env.SESSIONS_DIR = resolve(root, 'sessions');
    process.env.PI_BIN = fakePi;
    process.env.PI_CWD = root;
    process.env.RPC_IDLE_TIMEOUT_MS = '600000';

    vi.resetModules();
    const db = await import('../src/db.js');
    const rpc = await import('../src/agent/rpc-session.js');
    db.initDb();
    const session = rpc.getRpcSession('retirement-registry-folder', {});
    await expect(session.prompt('hello')).resolves.toMatchObject({ ok: true });

    const retirement = rpc.closeRpcSession('retirement-registry-folder');
    let closeAllResolved = false;
    const closeAll = rpc.closeAllRpcSessions().then(() => {
      closeAllResolved = true;
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));

    expect(closeAllResolved).toBe(false);
    await Promise.all([retirement, closeAll]);
    expect(closeAllResolved).toBe(true);
  });
});
