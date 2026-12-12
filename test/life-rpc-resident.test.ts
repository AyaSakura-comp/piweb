import Database from 'better-sqlite3';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Resident Life (LIFE_RPC_RESIDENT): one warm Pi RPC process per Life folder,
 * parked without a durable lease between turns so New Life is never blocked.
 */

const { computeEffectiveChannelSettingsMock } = vi.hoisted(() => ({
  computeEffectiveChannelSettingsMock: vi.fn(),
}));

vi.mock('../src/agent/channel-settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/agent/channel-settings.js')>()),
  computeEffectiveChannelSettings: computeEffectiveChannelSettingsMock,
}));

const originalEnv = { ...process.env };
const tempDirs: string[] = [];
const ENV_KEYS = [
  'DB_PATH',
  'LIFE_RPC_RESIDENT',
  'MAX_CONCURRENCY',
  'PIDG_CONFIG',
  'PI_BIN',
  'PI_CWD',
  'POLL_INTERVAL_MS',
  'RPC_IDLE_TIMEOUT_MS',
  'RPC_STEER',
  'RPC_WARM_SESSIONS',
  'SESSIONS_DIR',
  'WEB_MEDIA_DIR',
  'WEB_UPLOAD_DIR',
];

afterEach(async () => {
  const queue = await import('../src/agent/queue.js').catch(() => null);
  await queue?.stopProcessingLoop({ timeoutMs: 1_000 });
  const rpc = await import('../src/agent/rpc-session.js').catch(() => null);
  await rpc?.closeAllRpcSessions();
  const db = await import('../src/db.js').catch(() => null);
  db?.closeDb();
  vi.clearAllMocks();
  vi.resetModules();
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A fake Pi: records each start (pid + args) in `starts`, answers get_state,
 * replies to a prompt with "answer N", and runs one turn on its own when the
 * `autonomous` file appears.
 */
function writeFakePi(root: string): { bin: string; starts: string; autonomous: string } {
  const bin = resolve(root, 'fake-pi.mjs');
  const starts = resolve(root, 'starts.log');
  const autonomous = resolve(root, 'autonomous');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\\n');
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
let prompts = 0;
const reply = (text) => {
  send({ type: 'agent_start' });
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
  send({ type: 'agent_settled' });
};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') send({ type: 'response', id: command.id, command: 'get_state', success: true, data: {} });
  if (command.type === 'prompt') {
    prompts += 1;
    send({ type: 'message_end', message: { role: 'user', content: command.message } });
    reply('answer ' + prompts);
  }
});
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(autonomous)})) return;
  clearInterval(timer);
  reply('on its own');
}, 10);
`,
  );
  chmodSync(bin, 0o755);
  return { bin, starts, autonomous };
}

function startsOf(path: string): { pid: number; args: string[] }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function setUp() {
  const root = mkdtempSync(join(tmpdir(), 'piweb-life-resident-'));
  tempDirs.push(root);
  const fake = writeFakePi(root);
  const dbPath = resolve(root, 'gateway.db');
  Object.assign(process.env, {
    DB_PATH: dbPath,
    SESSIONS_DIR: resolve(root, 'sessions'),
    WEB_MEDIA_DIR: resolve(root, 'web-media'),
    WEB_UPLOAD_DIR: resolve(root, 'web-uploads'),
    PI_BIN: fake.bin,
    PI_CWD: root,
    PIDG_CONFIG: resolve(root, 'missing.env'),
    RPC_IDLE_TIMEOUT_MS: '600000',
    RPC_STEER: 'true',
    LIFE_RPC_RESIDENT: 'true',
  });
  vi.resetModules();
  const db = await import('../src/db.js');
  const rpc = await import('../src/agent/rpc-session.js');
  const transport = await import('../src/transport/index.js');
  db.initDb();
  const inspect = new Database(dbPath, { readonly: true });
  const leases = (jid: string) =>
    (
      inspect
        .prepare('select count(*) as count from channel_operations where channel_jid = ?')
        .get(jid) as { count: number }
    ).count;
  return { root, fake, db, rpc, transport, inspect, leases };
}

describe('resident Life RPC session', () => {
  it('reuses one parked process across turns and leases it only while working', async () => {
    const { fake, db, rpc, inspect, leases } = await setUp();
    try {
      const life = db.getOrCreateLifeChannel().channel;
      const opts = { channelJid: life.jid, model: 'fake/model' };
      const session = rpc.getRpcSession(life.folder, opts);
      await expect(session.prompt('one')).resolves.toMatchObject({ ok: true, text: 'answer 1' });
      expect(rpc.parkRpcSession(life.folder)).toBe(true);
      expect(leases(life.jid)).toBe(0);
      expect(session.isParked).toBe(true);

      // The next turn leases the same process again; no new Pi starts.
      let leasedDuringTurn = -1;
      const second = rpc.getRpcSession(life.folder, opts);
      expect(second).toBe(session);
      const result = await second.prompt('two', () => {
        if (leasedDuringTurn < 0) leasedDuringTurn = leases(life.jid);
      });
      expect(result).toMatchObject({ ok: true, text: 'answer 2' });
      expect(leasedDuringTurn).toBe(1);
      expect(startsOf(fake.starts)).toHaveLength(1);

      // Settled again: the ordinary Life grace parks it without a call.
      await vi.waitFor(() => expect(session.isParked).toBe(true), { timeout: 2500 });
      expect(leases(life.jid)).toBe(0);
      expect(session.isAlive).toBe(true);
    } finally {
      inspect.close();
    }
  });

  it('leases again before a parked process works on its own, then parks', async () => {
    const { fake, db, rpc, transport, inspect, leases } = await setUp();
    const leasesAtReply: number[] = [];
    transport.setTransport({
      sendResponse: vi.fn(async (jid: string) => {
        leasesAtReply.push(leases(jid));
        return true;
      }),
      sendFilesResponse: vi.fn().mockResolvedValue(true),
      setTyping: vi.fn().mockResolvedValue(undefined),
      clearTyping: vi.fn().mockResolvedValue(undefined),
      createEventStreamer: () => vi.fn().mockResolvedValue(undefined),
    });
    try {
      const life = db.getOrCreateLifeChannel().channel;
      const session = rpc.getRpcSession(life.folder, { channelJid: life.jid, model: 'fake/model' });
      await session.prompt('one');
      expect(rpc.parkRpcSession(life.folder)).toBe(true);
      expect(leases(life.jid)).toBe(0);

      writeFileSync(fake.autonomous, 'go');
      await vi.waitFor(() => expect(leasesAtReply).toEqual([1]));
      await vi.waitFor(() => expect(session.isParked).toBe(true), { timeout: 2500 });
      expect(leases(life.jid)).toBe(0);
    } finally {
      inspect.close();
    }
  });

  it('starts ahead of time, then replaces the process when its settings change', async () => {
    const { fake, db, rpc, inspect, leases } = await setUp();
    try {
      const life = db.getOrCreateLifeChannel().channel;
      const opts = { channelJid: life.jid, model: 'fake/model', thinking: 'low' };
      await expect(rpc.warmRpcSession(life.folder, opts)).resolves.toBe('started');
      expect(leases(life.jid)).toBe(0);
      await expect(rpc.warmRpcSession(life.folder, opts)).resolves.toBe('warm');
      const [first] = startsOf(fake.starts);
      expect(first.args).toEqual(expect.arrayContaining(['--model', 'fake/model', '--thinking', 'low']));

      const session = rpc.getRpcSession(life.folder, opts);
      await expect(session.prompt('hello')).resolves.toMatchObject({ text: 'answer 1' });
      expect(startsOf(fake.starts)).toHaveLength(1);

      rpc.parkRpcSession(life.folder);
      const changed = { ...opts, model: 'fake/other' };
      // The stale process is retired first; the next call starts the new one.
      await expect(rpc.warmRpcSession(life.folder, changed)).resolves.toBe('replacing');
      await expect(rpc.warmRpcSession(life.folder, changed)).resolves.toBe('started');
      const starts = startsOf(fake.starts);
      expect(starts).toHaveLength(2);
      expect(starts[1].args).toEqual(expect.arrayContaining(['--model', 'fake/other']));
      await vi.waitFor(() => expect(isProcessAlive(first.pid)).toBe(false));
      expect(leases(life.jid)).toBe(0);
    } finally {
      inspect.close();
    }
  });

  it('keeps Life ready in the worker, answers from it and moves to the new folder after New Life', async () => {
    process.env.POLL_INTERVAL_MS = '5';
    process.env.MAX_CONCURRENCY = '1';
    computeEffectiveChannelSettingsMock.mockResolvedValue({
      rawModelRef: 'fake/model',
      displayModel: 'fake/model',
      modelInfo: undefined,
      modelSource: 'default',
      requestedThinking: 'low',
      effectiveThinking: 'low',
      hasManagedThinking: true,
      thinkingSource: 'default',
      thinkingAdjusted: false,
      effectiveCwd: '/tmp',
      cwdSource: 'default',
    });
    const { fake, db: freshDb, transport, inspect, leases } = await setUp();
    const queue = await import('../src/agent/queue.js');
    const replies: string[] = [];
    transport.setTransport({
      sendResponse: vi.fn(async (jid: string, text: string) => {
        replies.push(text);
        freshDb.appendWebEvent({ channelJid: jid, kind: 'message', role: 'assistant', content: text });
        return true;
      }),
      sendFilesResponse: vi.fn().mockResolvedValue(true),
      setTyping: vi.fn(async (jid: string) => freshDb.setChannelBusy(jid, true)),
      clearTyping: vi.fn(async (jid: string) => freshDb.setChannelBusy(jid, false)),
      createEventStreamer: () => vi.fn().mockResolvedValue(undefined),
    });
    try {
      const life = freshDb.getOrCreateLifeChannel().channel;
      queue.startProcessingLoop();
      // Started with no message waiting, then parked.
      await vi.waitFor(() => expect(startsOf(fake.starts)).toHaveLength(1), { timeout: 5000 });
      await vi.waitFor(() => expect(leases(life.jid)).toBe(0));
      const [warm] = startsOf(fake.starts);
      expect(warm.args).toEqual(expect.arrayContaining(['--session-dir', '--continue']));

      const rowid = freshDb.enqueueMessage({
        channelJid: life.jid,
        sender: 'web',
        senderName: 'web',
        content: 'hello Life',
        timestamp: new Date().toISOString(),
      });
      await vi.waitFor(() =>
        expect(
          inspect.prepare('select status from message_queue where rowid = ?').get(rowid),
        ).toEqual({ status: 'done' }),
      );
      expect(replies).toEqual(['answer 1']);
      // Served by the process started ahead of time.
      expect(startsOf(fake.starts)).toHaveLength(1);
      await vi.waitFor(() => expect(queue.isChannelProcessing(life.jid)).toBe(false));
      expect(leases(life.jid)).toBe(0);

      // New Life is not blocked by the warm process, which then exits; a new
      // one starts for the new folder.
      const { life: next } = freshDb.archiveLifeSessionAndStartNew({
        archivedJid: 'web:resident-archive',
        archivedName: 'Resident',
        expectedFolder: life.folder,
      });
      expect(next.folder).not.toBe(life.folder);
      await vi.waitFor(() => expect(isProcessAlive(warm.pid)).toBe(false), { timeout: 3000 });
      await vi.waitFor(() => expect(startsOf(fake.starts)).toHaveLength(2), { timeout: 5000 });
      expect(startsOf(fake.starts)[1].args.join(' ')).toContain(next.folder);
      await vi.waitFor(() => expect(leases('web:life')).toBe(0));
    } finally {
      await queue.stopProcessingLoop({ timeoutMs: 1_000 });
      inspect.close();
      freshDb.closeDb();
    }
  }, 20000);
});

describe('warm standard sessions (RPC_WARM_SESSIONS)', () => {
  const settings = (rawModelRef: string) => ({
    rawModelRef,
    displayModel: rawModelRef,
    modelInfo: undefined,
    modelSource: 'default',
    requestedThinking: 'low',
    effectiveThinking: 'low',
    hasManagedThinking: true,
    thinkingSource: 'default',
    thinkingAdjusted: false,
    effectiveCwd: '/tmp',
    cwdSource: 'default',
  });

  async function setUpSessions(env: Record<string, string>) {
    process.env.POLL_INTERVAL_MS = '5';
    process.env.MAX_CONCURRENCY = '2';
    Object.assign(process.env, env);
    const base = await setUp();
    const { db } = base;
    const register = (jid: string, folder: string) =>
      db.registerChannel({
        jid,
        name: jid,
        folder,
        requiresTrigger: false,
        isMain: false,
        cwdOverride: '',
      } as any);
    // Messaged earlier today, oldest first: "old", "recent", then "agy".
    register('web:old', 'web_old');
    register('web:recent', 'web_recent');
    register('web:agy', 'web_agy');
    const write = new Database(process.env.DB_PATH!);
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const insert = write.prepare(
      "insert into message_queue (channel_jid, sender, sender_name, content, timestamp, status) values (?, 'web', 'web', 'earlier', ?, 'done')",
    );
    insert.run('web:old', at(300));
    insert.run('web:recent', at(200));
    insert.run('web:agy', at(100));
    computeEffectiveChannelSettingsMock.mockImplementation(async (channel: { jid: string }) =>
      settings(channel.jid === 'web:agy' ? 'agy/gemini-test' : 'fake/model'),
    );
    const queue = await import('../src/agent/queue.js');
    const replies: string[] = [];
    base.transport.setTransport({
      sendResponse: vi.fn(async (jid: string, text: string) => {
        replies.push(`${jid}: ${text}`);
        return true;
      }),
      sendFilesResponse: vi.fn().mockResolvedValue(true),
      setTyping: vi.fn(async (jid: string) => db.setChannelBusy(jid, true)),
      clearTyping: vi.fn(async (jid: string) => db.setChannelBusy(jid, false)),
      createEventStreamer: () => vi.fn().mockResolvedValue(undefined),
    });
    return { ...base, write, queue, replies };
  }

  const folderOf = (start: { args: string[] }) => {
    const dir = start.args[start.args.indexOf('--session-dir') + 1] ?? '';
    return dir.split('/').pop();
  };

  it('starts the most recent Pi sessions ahead of their next message and answers from them', async () => {
    const { fake, db, write, queue, replies, inspect, leases } = await setUpSessions({
      LIFE_RPC_RESIDENT: 'false',
      RPC_WARM_SESSIONS: '1',
    });
    try {
      queue.startProcessingLoop();
      // One slot: "recent" (the agy session is more recent but has no Pi).
      await vi.waitFor(() => expect(startsOf(fake.starts)).toHaveLength(1), { timeout: 5000 });
      expect(folderOf(startsOf(fake.starts)[0])).toBe('web_recent');
      // A standard warm process keeps its lease, as after any turn.
      await vi.waitFor(() => expect(leases('web:recent')).toBe(1));
      // Nothing else starts: the cap is reached.
      await new Promise((r) => setTimeout(r, 2500));
      expect(startsOf(fake.starts)).toHaveLength(1);

      const rowid = db.enqueueMessage({
        channelJid: 'web:recent',
        sender: 'web',
        senderName: 'web',
        content: 'hello',
        timestamp: new Date().toISOString(),
      });
      await vi.waitFor(() =>
        expect(inspect.prepare('select status from message_queue where rowid = ?').get(rowid)).toEqual({
          status: 'done',
        }),
      );
      expect(replies).toEqual(['web:recent: answer 1']);
      expect(startsOf(fake.starts)).toHaveLength(1);
    } finally {
      await queue.stopProcessingLoop({ timeoutMs: 1_000 });
      write.close();
      inspect.close();
      db.closeDb();
    }
  }, 20000);

  it('keeps Life plus the cap warm, and stands back while a control owns a session', async () => {
    const { fake, db, rpc, write, queue, inspect, leases } = await setUpSessions({
      LIFE_RPC_RESIDENT: 'true',
      RPC_WARM_SESSIONS: '2',
    });
    try {
      const life = db.getOrCreateLifeChannel().channel;
      queue.startProcessingLoop();
      // Life first, then one start per check: "recent", then "old".
      await vi.waitFor(() => expect(startsOf(fake.starts)).toHaveLength(3), { timeout: 9000 });
      expect(startsOf(fake.starts).map(folderOf)).toEqual([life.folder, 'web_recent', 'web_old']);
      expect(leases(life.jid)).toBe(0);

      // A control (`pi new` would close the process, then require no lease
      // before it moves the folder): the loop does not start one meanwhile.
      const control = db.enqueueControl('web:old', 'pi new');
      await rpc.closeRpcSession('web_old');
      expect(leases('web:old')).toBe(0);
      await new Promise((r) => setTimeout(r, 4500));
      expect(startsOf(fake.starts)).toHaveLength(3);
      expect(leases('web:old')).toBe(0);

      // Control finished: the session is warm again within a check or two.
      write.prepare("update control_queue set status = 'done' where rowid = ?").run(control);
      await vi.waitFor(() => expect(startsOf(fake.starts)).toHaveLength(4), { timeout: 5000 });
      expect(folderOf(startsOf(fake.starts)[3])).toBe('web_old');
    } finally {
      await queue.stopProcessingLoop({ timeoutMs: 1_000 });
      write.close();
      inspect.close();
      db.closeDb();
    }
  }, 30000);

  it('starts no standard session with RPC_WARM_SESSIONS=0', async () => {
    const { fake, db, write, queue, inspect } = await setUpSessions({
      LIFE_RPC_RESIDENT: 'false',
      RPC_WARM_SESSIONS: '0',
    });
    try {
      queue.startProcessingLoop();
      await new Promise((r) => setTimeout(r, 2500));
      expect(startsOf(fake.starts)).toHaveLength(0);
    } finally {
      await queue.stopProcessingLoop({ timeoutMs: 1_000 });
      write.close();
      inspect.close();
      db.closeDb();
    }
  }, 20000);
});
