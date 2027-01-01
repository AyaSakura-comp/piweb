import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const originalEnv = { ...process.env };
const tempDirs: string[] = [];

afterEach(async () => {
  try {
    const rpc = await import('../src/agent/rpc-session.js');
    await rpc.closeAllRpcSessions();
  } catch {}
  vi.resetModules();
  for (const key of ['DB_PATH', 'LIFE_RPC_RESIDENT', 'PI_BIN', 'PI_CWD', 'SESSIONS_DIR', 'RPC_IDLE_TIMEOUT_MS']) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('persistent RPC compaction', () => {
  it('sends compact to the warm process and returns its correlated response', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-compact-'));
    tempDirs.push(root);
    const fakePi = join(root, 'fake-pi.mjs');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    send({ type: 'response', command: 'get_state', id: command.id, success: true, data: {} });
  } else if (command.type === 'prompt') {
    send({ type: 'response', command: 'prompt', success: true });
    send({ type: 'agent_start' });
    const message = { role: 'assistant', content: [{ type: 'text', text: 'ready' }], stopReason: 'stop' };
    send({ type: 'message_start', message });
    send({ type: 'message_end', message });
    send({ type: 'agent_end', messages: [message], willRetry: false });
    send({ type: 'agent_settled' });
  } else if (command.type === 'compact') {
    send({ type: 'compaction_start', reason: 'manual' });
    const data = { summary: 'summary', tokensBefore: 427779, estimatedTokensAfter: 31234 };
    send({ type: 'compaction_end', reason: 'manual', result: data, aborted: false, willRetry: false });
    send({ type: 'response', command: 'compact', id: command.id, success: true, data });
  } else if (command.type === 'get_session_stats') {
    const data = {
      tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 },
      contextUsage: { tokens: 427779, contextWindow: 1050000, percent: 40.7 },
    };
    send({ type: 'response', command: 'get_session_stats', id: command.id, success: true, data });
  }
});
`,
    );
    chmodSync(fakePi, 0o755);
    process.env.PI_BIN = fakePi;
    process.env.PI_CWD = root;
    process.env.SESSIONS_DIR = join(root, 'sessions');
    process.env.RPC_IDLE_TIMEOUT_MS = '60000';
    vi.resetModules();

    const rpc = await import('../src/agent/rpc-session.js');
    const session = rpc.getRpcSession('web_compact_live', { cwd: root });
    await expect(session.prompt('start')).resolves.toMatchObject({ ok: true, text: 'ready' });

    await expect(rpc.getRpcSessionStats('web_compact_live')).resolves.toEqual({
      tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 },
      contextUsage: { tokens: 427779, contextWindow: 1050000, percent: 40.7 },
    });

    await expect(rpc.compactRpcSession('web_compact_live')).resolves.toEqual({
      summary: 'summary',
      tokensBefore: 427779,
      estimatedTokensAfter: 31234,
    });
  });

  it('surfaces idle background threshold compaction_end in web_events without duplicating manual compact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-bg-compact-'));
    tempDirs.push(root);
    const fakePi = join(root, 'fake-pi-bg.mjs');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    send({ type: 'response', command: 'get_state', id: command.id, success: true, data: {} });
  } else if (command.type === 'prompt') {
    send({ type: 'response', command: 'prompt', success: true });
    send({ type: 'agent_start' });
    const message = { role: 'assistant', content: [{ type: 'text', text: 'turn done' }], stopReason: 'stop' };
    send({ type: 'message_start', message });
    send({ type: 'message_end', message });
    send({ type: 'agent_end', messages: [message], willRetry: false });
    send({ type: 'agent_settled' });
    // Emit background double-buffer compaction_end while session is idle
    setTimeout(() => {
      send({
        type: 'compaction_end',
        reason: 'threshold',
        aborted: false,
        willRetry: false,
        result: { summary: 'bg summary', firstKeptEntryId: 'e1', tokensBefore: 185000, estimatedTokensAfter: 18000 },
      });
    }, 30);
  } else if (command.type === 'compact') {
    const data = { summary: 'manual summary', firstKeptEntryId: 'e2', tokensBefore: 90000, estimatedTokensAfter: 10000 };
    send({ type: 'compaction_end', reason: 'manual', result: data, aborted: false, willRetry: false });
    send({ type: 'response', command: 'compact', id: command.id, success: true, data });
  }
});
`,
    );
    chmodSync(fakePi, 0o755);
    process.env.DB_PATH = ':memory:';
    process.env.PI_BIN = fakePi;
    process.env.PI_CWD = root;
    process.env.SESSIONS_DIR = join(root, 'sessions');
    process.env.RPC_IDLE_TIMEOUT_MS = '60000';
    vi.resetModules();

    const db = await import('../src/db.js');
    const { setTransport } = await import('../src/transport/index.js');
    const { webTransport } = await import('../src/transport/web.js');
    db.initDb();
    setTransport(webTransport);
    db.registerChannel({
      jid: 'web:bgcomp',
      name: 'bgcomp',
      folder: 'web_bgcomp',
      requiresTrigger: false,
      isMain: false,
      modelOverride: '',
      thinkingOverride: '',
      cwdOverride: '',
    });

    try {
      const rpc = await import('../src/agent/rpc-session.js');
      const session = rpc.getRpcSession('web_bgcomp', { cwd: root, channelJid: 'web:bgcomp' });
      await expect(session.prompt('hello')).resolves.toMatchObject({ ok: true, text: 'turn done' });

      await new Promise((resolve) => setTimeout(resolve, 150));
      const eventsAfterBg = db
        .getRecentWebEvents('web:bgcomp', 50)
        .filter((e) => e.kind === 'system' && e.role === 'compacted');
      expect(eventsAfterBg).toHaveLength(1);
      expect(eventsAfterBg[0]!.content).toContain('185,000');

      // Manual compact should NOT duplicate a system row via deliverAutonomous
      await rpc.compactRpcSession('web_bgcomp');
      await new Promise((resolve) => setTimeout(resolve, 80));
      const eventsAfterManual = db
        .getRecentWebEvents('web:bgcomp', 50)
        .filter((e) => e.kind === 'system' && e.role === 'compacted');
      expect(eventsAfterManual).toHaveLength(1);
    } finally {
      const rpc = await import('../src/agent/rpc-session.js');
      await rpc.closeAllRpcSessions();
      db.closeDb();
    }
  });

  it('surfaces idle background compaction trigger and switch on a parked Life session without taking a lease', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-life-bg-compact-'));
    tempDirs.push(root);
    const fakePi = join(root, 'fake-pi-life-bg.mjs');
    const triggerFile = join(root, 'emit-bg-compact');
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    send({ type: 'response', command: 'get_state', id: command.id, success: true, data: {} });
  } else if (command.type === 'prompt') {
    send({ type: 'response', command: 'prompt', success: true });
    send({ type: 'agent_start' });
    const message = { role: 'assistant', content: [{ type: 'text', text: 'life turn done' }], stopReason: 'stop' };
    send({ type: 'message_start', message });
    send({ type: 'message_end', message });
    send({ type: 'agent_end', messages: [message], willRetry: false });
    send({ type: 'agent_settled' });
  }
});
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(triggerFile)})) return;
  clearInterval(timer);
  send({
    type: 'background_compaction',
    phase: 'summarizing',
    tokensBefore: 195647,
    resumed: false,
  });
  send({
    type: 'background_compaction',
    phase: 'prefilling',
    tokensBefore: 195647,
    resumed: false,
  });
  send({
    type: 'compaction_end',
    reason: 'threshold',
    aborted: false,
    willRetry: false,
    background: true,
    kvWarmed: true,
    kvPromptTokens: 42000,
    kvPromptMs: 12500,
    result: { summary: 'life bg summary', firstKeptEntryId: 'e1', tokensBefore: 195647, estimatedTokensAfter: 38000 },
  });
}, 10);
`,
    );
    chmodSync(fakePi, 0o755);
    process.env.DB_PATH = ':memory:';
    process.env.PI_BIN = fakePi;
    process.env.PI_CWD = root;
    process.env.SESSIONS_DIR = join(root, 'sessions');
    process.env.RPC_IDLE_TIMEOUT_MS = '60000';
    process.env.LIFE_RPC_RESIDENT = 'true';
    vi.resetModules();

    const db = await import('../src/db.js');
    const { setTransport } = await import('../src/transport/index.js');
    const { webTransport } = await import('../src/transport/web.js');
    db.initDb();
    setTransport(webTransport);
    const life = db.getOrCreateLifeChannel().channel;

    try {
      const rpc = await import('../src/agent/rpc-session.js');
      const session = rpc.getRpcSession(life.folder, {
        cwd: root,
        channelJid: life.jid,
        channelStorageToken: life.storageToken,
        channelOwnershipEpoch: life.ownershipEpoch,
      });
      await expect(session.prompt('hello life')).resolves.toMatchObject({ ok: true, text: 'life turn done' });
      expect(rpc.parkRpcSession(life.folder)).toBe(true);
      expect(session.isParked).toBe(true);
      expect(rpc.rpcSessionLeaseId(life.folder)).toBeUndefined();

      // Trigger idle background compaction while Life is parked (lease released)
      writeFileSync(triggerFile, 'go');
      await vi.waitFor(
        () => {
          const rows = db
            .getRecentWebEvents(life.jid, 50)
            .filter((e) => e.kind === 'system' && (e.role === 'compacting' || e.role === 'compacted'));
          expect(rows).toHaveLength(2);
          expect(rows[0]!.role).toBe('compacting');
          expect(rows[0]!.content).toContain('195,647');
          expect(rows[1]!.role).toBe('compacted');
          expect(rows[1]!.content).toContain('195,647');
          expect(rows[1]!.content).toContain('42,000 tokens in 12.5s');
        },
        { timeout: 3000 },
      );

      // Must remain parked with NO archive-blocking lease so New Life stays unblocked!
      expect(session.isParked).toBe(true);
      expect(rpc.rpcSessionLeaseId(life.folder)).toBeUndefined();
    } finally {
      const rpc = await import('../src/agent/rpc-session.js');
      await rpc.closeAllRpcSessions();
      db.closeDb();
    }
  });
});
