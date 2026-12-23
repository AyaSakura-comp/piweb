import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const old = { ...process.env };
let dir = '';

afterEach(async () => {
  await (await import('../src/agent/rpc-session.js')).closeAllRpcSessions();
  vi.resetModules();
  for (const k of ['PI_BIN', 'PI_CWD', 'SESSIONS_DIR', 'RPC_IDLE_TIMEOUT_MS']) {
    if (old[k] === undefined) delete process.env[k];
    else process.env[k] = old[k];
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it('keeps persistent RPC alive while async-bash widget reports running tasks and releases once cleared', async () => {
  dir = mkdtempSync(join(tmpdir(), 'piweb-async-bash-live-'));
  const script = join(dir, 'pi.mjs');
  writeFileSync(
    script,
    `#!/usr/bin/env node
import readline from 'node:readline';
const send = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type !== 'prompt') return;
  if (cmd.message === 'start bg') {
    send({
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'async-bash',
      widgetLines: [
        'PI_ASYNC_BASH_JSON:' + JSON.stringify({
          kind: 'pi-async-bash.status',
          version: 1,
          running: 1,
          tasks: [{ id: 'bg-1', pid: 1234, label: 'build' }],
        }),
      ],
    });
    send({ type: 'message_start', message: { role: 'assistant', content: [] } });
    send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'started bg-1' }] } });
    send({ type: 'agent_settled' });
    setTimeout(() => {
      send({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'async-bash' });
    }, 350);
    return;
  }
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
  send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'other work ok' }] } });
  send({ type: 'agent_settled' });
});
`,
  );
  chmodSync(script, 0o755);
  Object.assign(process.env, {
    PI_BIN: script,
    PI_CWD: dir,
    SESSIONS_DIR: join(dir, 'sessions'),
    RPC_IDLE_TIMEOUT_MS: '50',
  });
  vi.resetModules();
  const rpc = await import('../src/agent/rpc-session.js');
  const session = rpc.getRpcSession('channel', {});

  const first = await session.prompt('start bg');
  expect(first).toMatchObject({ ok: true, text: 'started bg-1' });
  expect(rpc.rpcSessionHasLiveSubagents('channel')).toBe(true);

  // Stays alive past RPC_IDLE_TIMEOUT_MS while background bash is running.
  await new Promise((r) => setTimeout(r, 150));
  expect(session.isAlive).toBe(true);

  // Agent can handle unrelated prompts while background bash is still running.
  const second = await session.prompt('do other work');
  expect(second).toMatchObject({ ok: true, text: 'other work ok' });
  expect(session.isAlive).toBe(true);

  // Once the async-bash widget clears, the idle timeout retires the session cleanly.
  await vi.waitFor(() => expect(rpc.rpcSessionHasLiveSubagents('channel')).toBe(false), {
    timeout: 1500,
  });
  await vi.waitFor(() => expect(session.isAlive).toBe(false), { timeout: 1500 });
});
