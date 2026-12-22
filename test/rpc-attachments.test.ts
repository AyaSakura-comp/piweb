import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
  'VOICE_ASR_ENABLED',
  'WEB_MEDIA_DIR',
  'WEB_UPLOAD_DIR',
];

// Minimal valid 1x1 red PNG.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);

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

function writeRecordingFakePi(root: string): { bin: string; starts: string; prompts: string } {
  const bin = resolve(root, 'fake-pi-rpc.mjs');
  const starts = resolve(root, 'starts.log');
  const prompts = resolve(root, 'prompts.jsonl');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\\n');
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const command = JSON.parse(line);
  if (command.type === 'get_state') {
    send({ type: 'response', id: command.id, command: 'get_state', success: true, data: {} });
    return;
  }
  if (command.type === 'prompt') {
    fs.appendFileSync(${JSON.stringify(prompts)}, JSON.stringify(command) + '\\n');
    send({ type: 'agent_start' });
    send({ type: 'message_end', message: { role: 'user', content: command.message } });
    // Keep a live subagent widget open after the first prompt.
    send({
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'subagent-async',
      widgetLines: [
        'PI_SUBAGENT_ASYNC_JSON:' +
          JSON.stringify({
            kind: 'pi-subagents.async-status-snapshot',
            version: 1,
            runs: [{ id: 'scout-1', state: 'running' }],
            omitted: { runs: 0, children: 0, byteLimitExceeded: false },
          }),
      ],
    });
    const imageCount = Array.isArray(command.images) ? command.images.length : 0;
    const text = 'ok images=' + imageCount;
    send({ type: 'message_start', message: { role: 'assistant', content: [] } });
    send({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' },
    });
    send({ type: 'agent_settled' });
  }
});
`,
  );
  chmodSync(bin, 0o755);
  return { bin, starts, prompts };
}

function readJsonLines(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('persistent Pi RPC attachments', () => {
  it('delivers image and file attachments over the live RPC session even while subagents are running', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-attach-'));
    tempDirs.push(root);
    const fake = writeRecordingFakePi(root);
    const dbPath = resolve(root, 'gateway.db');
    Object.assign(process.env, {
      DB_PATH: dbPath,
      SESSIONS_DIR: resolve(root, 'sessions'),
      WEB_MEDIA_DIR: resolve(root, 'web-media'),
      WEB_UPLOAD_DIR: resolve(root, 'web-uploads'),
      PI_BIN: fake.bin,
      PI_CWD: root,
      PIDG_CONFIG: resolve(root, 'missing.env'),
      POLL_INTERVAL_MS: '5',
      MAX_CONCURRENCY: '1',
      RPC_IDLE_TIMEOUT_MS: '60000',
      RPC_STEER: 'true',
      LIFE_RPC_RESIDENT: 'true',
      RPC_WARM_SESSIONS: '0',
      VOICE_ASR_ENABLED: 'false',
    });
    computeEffectiveChannelSettingsMock.mockResolvedValue({
      rawModelRef: 'fake/model',
      displayModel: 'fake/model',
      modelInfo: undefined,
      modelSource: 'default',
      requestedThinking: 'off',
      effectiveThinking: 'off',
      hasManagedThinking: true,
      thinkingSource: 'default',
      thinkingAdjusted: false,
      effectiveCwd: root,
      cwdSource: 'default',
    });

    vi.resetModules();
    const db = await import('../src/db.js');
    const queue = await import('../src/agent/queue.js');
    const rpc = await import('../src/agent/rpc-session.js');
    const transport = await import('../src/transport/index.js');
    db.initDb();
    const inspect = new Database(dbPath, { readonly: true });

    const replies: string[] = [];
    transport.setTransport({
      sendResponse: vi.fn(async (jid: string, text: string) => {
        replies.push(text);
        db.appendWebEvent({ channelJid: jid, kind: 'message', role: 'assistant', content: text });
        return true;
      }),
      sendFilesResponse: vi.fn().mockResolvedValue(true),
      setTyping: vi.fn(async (jid: string) => db.setChannelBusy(jid, true)),
      clearTyping: vi.fn(async (jid: string) => db.setChannelBusy(jid, false)),
      createEventStreamer: () => vi.fn().mockResolvedValue(undefined),
    });

    try {
      const life = db.getOrCreateLifeChannel().channel;
      queue.startProcessingLoop();

      // Turn 1: starts the parent RPC session and leaves a live subagent running.
      const row1 = db.enqueueMessage({
        channelJid: life.jid,
        sender: 'web',
        senderName: 'web',
        content: 'start loop',
        timestamp: new Date().toISOString(),
      });
      await vi.waitFor(
        () =>
          expect(inspect.prepare('select status from message_queue where rowid = ?').get(row1)).toEqual({
            status: 'done',
          }),
        { timeout: 5000 },
      );
      expect(rpc.rpcSessionHasLiveSubagents(life.folder)).toBe(true);

      // Turn 2: send a photo while the subagent is still live.
      const photoPath = join(root, 'parco.png');
      writeFileSync(photoPath, TINY_PNG);
      const row2 = db.enqueueMessage({
        channelJid: life.jid,
        sender: 'web',
        senderName: 'web',
        content: '這是什麼活動',
        timestamp: new Date().toISOString(),
        attachments: JSON.stringify([
          { url: '', name: 'parco.png', contentType: 'image/png', size: TINY_PNG.length, filePath: photoPath },
        ]),
      });
      await vi.waitFor(
        () =>
          expect(inspect.prepare('select status from message_queue where rowid = ?').get(row2)).toEqual({
            status: 'done',
          }),
        { timeout: 5000 },
      );

      // Turn 3: send a non-image document while the subagent is still live.
      const docPath = join(root, 'notes.txt');
      writeFileSync(docPath, 'SECRET_DOC_TEXT_NOT_INLINED');
      const row3 = db.enqueueMessage({
        channelJid: life.jid,
        sender: 'web',
        senderName: 'web',
        content: '幫我看附件',
        timestamp: new Date().toISOString(),
        attachments: JSON.stringify([
          { url: '', name: 'notes.txt', contentType: 'text/plain', size: 27, filePath: docPath },
        ]),
      });
      await vi.waitFor(
        () =>
          expect(inspect.prepare('select status from message_queue where rowid = ?').get(row3)).toEqual({
            status: 'done',
          }),
        { timeout: 5000 },
      );

      // Never killed or restarted the parent Pi process; all 3 turns reused the exact same PID.
      expect(readJsonLines(fake.starts)).toHaveLength(1);
      expect(replies).toEqual(['ok images=0', 'ok images=1', 'ok images=0']);

      const sentPrompts = readJsonLines(fake.prompts);
      expect(sentPrompts).toHaveLength(3);

      // Turn 2 carried inline ImageContent + local <file name="..."> reference.
      expect(sentPrompts[1].images).toHaveLength(1);
      expect(sentPrompts[1].images[0]).toEqual({
        type: 'image',
        mimeType: 'image/png',
        data: TINY_PNG.toString('base64'),
      });
      expect(sentPrompts[1].message).toMatch(/<file name="[^"]*parco\.png"><\/file>\n/);
      expect(sentPrompts[1].message).toContain('這是什麼活動');

      // Turn 3 carried only the local file path reference, no images, no inlined contents.
      expect(sentPrompts[2].images).toBeUndefined();
      expect(sentPrompts[2].message).toContain('[Uploaded file:');
      expect(sentPrompts[2].message).not.toContain('SECRET_DOC_TEXT_NOT_INLINED');
    } finally {
      await queue.stopProcessingLoop({ timeoutMs: 1_000 });
      inspect.close();
    }
  }, 20000);

  it('resizes oversized images before sending over RPC', async () => {
    const root = mkdtempSync(join(tmpdir(), 'piweb-rpc-resize-'));
    tempDirs.push(root);
    Object.assign(process.env, {
      SESSIONS_DIR: resolve(root, 'sessions'),
      VOICE_ASR_ENABLED: 'false',
    });
    vi.resetModules();
    const { preparePiAttachmentsForRpc } = await import('../src/agent/invoke.js');

    const bigPath = join(root, 'big.png');
    execFileSync('magick', ['-size', '2400x1200', 'xc:navy', bigPath]);

    const prepared = await preparePiAttachmentsForRpc(
      'web_resize',
      '看這張大圖',
      JSON.stringify([{ url: '', name: 'big.png', contentType: 'image/png', size: 1, filePath: bigPath }]),
    );

    expect(prepared.images).toHaveLength(1);
    expect(prepared.images[0].type).toBe('image');
    const outBytes = Buffer.from(prepared.images[0].data, 'base64');
    // Resized PNG header width must be <= 2000.
    expect(outBytes.readUInt32BE(16)).toBe(2000);
    expect(outBytes.readUInt32BE(20)).toBe(1000);
    expect(prepared.promptText).toContain('original 2400x1200, displayed at 2000x1000');
  });
});
