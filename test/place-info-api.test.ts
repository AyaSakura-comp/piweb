import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

// GET /api/place-info: Google's card for a place on the full-screen map
// (「可以做成把一部分的Google map 資訊卡貼在這裡嗎」, 2026-11-29), and GET
// /api/place-point: where Google puts it, for its pin. Behind the login like
// every data route; Google itself (place-info.ts) is stood in for.

it('answers only a signed-in page, with the place asked for, and says when Google did not answer', async () => {
  const env = { ...process.env };
  const dir = mkdtempSync(join(tmpdir(), 'piweb-place-info-api-'));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('port unavailable');
  const port = address.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  Object.assign(process.env, {
    DB_PATH: join(dir, 'db.sqlite'),
    PIDG_CONFIG: join(dir, 'missing.json'),
    SESSIONS_DIR: join(dir, 'sessions'),
    WEB_MEDIA_DIR: join(dir, 'media'),
    WEB_UPLOAD_DIR: join(dir, 'uploads'),
    WEB_AUTH_TOKEN: 'place-info-test-only',
    WEB_HOST: '127.0.0.1',
    WEB_PORT: String(port),
    WEB_TRUST_TAILSCALE_IDENTITY: 'false',
  });
  const asked: unknown[] = [];
  const located: unknown[] = [];
  vi.resetModules();
  vi.doMock('../src/web/place-info.js', async (original) => ({
    ...(await original<typeof import('../src/web/place-info.js')>()),
    createPlaceInfoLookup: () =>
      Object.assign(
        async (query: { name: string }) => {
          asked.push(query);
          if (query.name === 'down') throw new Error('Google Maps embed answered 503');
          return query.name === '赤崁樓' ? { name: '赤崁樓', rating: 4.3 } : null;
        },
        {
          locate: async (query: { name: string }) => {
            located.push(query);
            if (query.name === 'down') throw new Error('Google Maps embed answered 503');
            return query.name === '赤崁樓' ? [22.9975, 120.2025] : null;
          },
        },
      ),
  }));
  const db = await import('../src/db.js');
  const { startWebServer } = await import('../src/web/server.js');
  db.initDb();
  const server = startWebServer();
  try {
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${port}`;
    expect((await fetch(`${origin}/api/place-info?name=赤崁樓`)).status).toBe(401);
    expect((await fetch(`${origin}/api/place-point?name=赤崁樓`)).status).toBe(401);
    expect(asked).toEqual([]);
    expect(located).toEqual([]);
    const login = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'place-info-test-only' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const get = (query: string) =>
      fetch(`${origin}/api/place-info?${query}`, { headers: { cookie } });

    const found = await get(
      `name=${encodeURIComponent('赤崁樓')}&address=${encodeURIComponent('臺南市中西區民族路二段212號')}&near=22.997,120.2025`,
    );
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ place: { name: '赤崁樓', rating: 4.3 } });
    expect(asked).toEqual([
      { name: '赤崁樓', address: '臺南市中西區民族路二段212號', near: [22.997, 120.2025] },
    ]);

    expect(await (await get('name=nowhere')).json()).toEqual({ place: null });
    expect((await get('name=down')).status).toBe(502);
    expect((await get('name=%20')).status).toBe(400);

    // Where Google puts a place, for its pin on a map (「另外他載入地圖太久了」, 2026-12-02).
    const point = (query: string) => fetch(`${origin}/api/place-point?${query}`, { headers: { cookie } });
    const pinned = await point(`name=${encodeURIComponent('赤崁樓')}&address=${encodeURIComponent('臺南市中西區民族路二段212號')}`);
    expect(pinned.status).toBe(200);
    expect(pinned.headers.get('cache-control')).toBe('no-store');
    expect(await pinned.json()).toEqual({ point: [22.9975, 120.2025] });
    expect(located).toEqual([{ name: '赤崁樓', address: '臺南市中西區民族路二段212號', near: null }]);
    expect(await (await point('name=nowhere')).json()).toEqual({ point: null });
    expect((await point('name=down')).status).toBe(502);
    expect((await point('address=')).status).toBe(400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    (await import('../src/web/push.js')).stopPush();
    db.closeDb();
    vi.doUnmock('../src/web/place-info.js');
    vi.resetModules();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    rmSync(dir, { recursive: true, force: true });
  }
});
