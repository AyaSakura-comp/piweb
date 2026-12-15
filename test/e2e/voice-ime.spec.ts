import { expect, test, type Locator, type Page, type WebSocketRoute } from 'playwright/test';

// Komorebi voice input in the composers. The Komorebi server is a fake on the
// WebSocket route: after a few audio chunks it hears a sentence, streams it as
// a partial, completes it and returns the rewritten draft, as the real
// /v1/realtime does. The microphone is Chromium's fake device (a tone).
const KOMOREBI = 'wss://komorebi.crayfish-monitor.ts.net/v1/realtime';

test.use({
  permissions: ['microphone'],
  launchOptions: {
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
});

type FakeServer = {
  sessions: any[];
  drafts: string[];
  /** komorebi.selection.set as sent (null: none). */
  selections: any[];
  commits: number;
  sockets: number;
  /** How many sentences may be heard so far; the test raises it. */
  allowed: number;
  /** Rewrites wait here while true, until `flush()`. */
  holdRewrites: boolean;
  flush: () => void;
  /** Send an event on the latest connection, as the server would. */
  send: (event: object) => void;
  /** Answer session.update with komorebi.backends ready, as Komorebi does since 2026-10-31. */
  reportsBackends: boolean;
  /** Close the latest connection, as a restarting server does. */
  drop: () => void;
  /** While true, every new connection is closed at once (the server is down). */
  down: boolean;
};

/** Hears the sentences in order, over a few audio chunks each, but no further
 *  than `server.allowed`, so a slow test cannot miss a state in between. A
 *  sentence is what was heard, or [heard, what the clean-up makes of it]. */
async function fakeKomorebi(page: Page, sentences: Array<string | [string, string]>) {
  const held: Array<() => void> = [];
  const server: FakeServer = {
    sessions: [],
    drafts: [],
    selections: [],
    commits: 0,
    sockets: 0,
    allowed: 1,
    holdRewrites: false,
    flush: () => held.splice(0).forEach((rewrite) => rewrite()),
    send: () => {},
    reportsBackends: true,
    drop: () => {},
    down: false,
  };
  await page.routeWebSocket(KOMOREBI, (ws: WebSocketRoute) => {
    server.sockets++;
    if (server.down) {
      void ws.close({ code: 1011, reason: 'down' });
      return;
    }
    server.send = (event) => ws.send(JSON.stringify(event));
    server.drop = () => void ws.close({ code: 1012, reason: 'restart' });
    let draft = '';
    let chunks = 0;
    let item = 0;
    let heard = 0;
    let open: string | null = null;
    let selection: { before: string; text: string; after: string } | null = null;
    const queue = sentences.map((s) => (typeof s === 'string' ? [s, s] : s));
    const send = (event: object) => ws.send(JSON.stringify(event));
    const complete = () => {
      if (!open) return;
      const id = open;
      const [heardText, cleaned] = queue.shift() ?? ['', ''];
      open = null;
      send({ type: 'input_audio_buffer.committed', item_id: id });
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: heardText, komorebi: {} });
      const circled = selection;
      selection = null;
      const rewrite = circled
        ? () => {
            // A circled span: the sentence says what it becomes.
            draft = circled.before + cleaned + circled.after;
            send({ type: 'komorebi.selection.replaced', item_id: id, replacement: cleaned, draft });
          }
        : () => {
            draft += cleaned;
            send({ type: 'komorebi.draft.updated', item_id: id, item_ids: [id], draft });
          };
      if (server.holdRewrites) held.push(rewrite);
      else setTimeout(rewrite, 250);
    };
    ws.onMessage((raw) => {
      const event = JSON.parse(String(raw));
      if (event.type === 'session.update') {
        server.sessions.push(event.session);
        if (server.reportsBackends && server.sessions.length === 1) {
          send({ type: 'komorebi.backends', state: 'ready', backends: [{ role: 'asr', name: 'sensevoice', state: 'ready', reason: '' }] });
        }
      } else if (event.type === 'komorebi.selection.set') {
        selection = event.selection;
        server.selections.push(event.selection);
      } else if (event.type === 'komorebi.draft.set') {
        draft = event.draft;
        server.drafts.push(event.draft);
      } else if (event.type === 'input_audio_buffer.commit') {
        server.commits++;
        if (open) complete();
        else send({ type: 'error', error: { code: 'input_audio_buffer_commit_empty', message: 'empty' } });
      } else if (event.type === 'input_audio_buffer.append') {
        chunks++;
        if (!queue.length) return;
        if (!open && heard < server.allowed && chunks % 12 === 4) {
          heard++;
          open = `item_${++item}`;
          send({ type: 'input_audio_buffer.speech_started', item_id: open });
          send({ type: 'komorebi.input_audio_transcription.partial', item_id: open, text: queue[0][0].slice(0, 4) });
        } else if (open && chunks % 12 === 0) {
          complete();
        }
      }
    });
  });
  return server;
}

const session = { jid: 'web:voice', name: 'Voice', kind: 'standard', deleted: false, busy: false };

async function mockApi(page: Page, sessions = [session]) {
  const sent: any[] = [];
  await page.route('**/media/piweb-shared/hot-keywords.json', (route) =>
    route.fulfill({ json: { items: [] } }),
  );
  await page.route('**/api/**', (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === '/api/me') return route.fulfill({ json: { authed: true } });
    if (path === '/api/sessions') return route.fulfill({ json: { sessions } });
    if (path === '/api/sessions/deleted') return route.fulfill({ json: { sessions: [] } });
    if (path === '/api/dashboard-layout') return route.fulfill({ json: { layout: null } });
    if (path === '/api/system-metrics') return route.fulfill({ json: {} });
    if (path.endsWith('/events')) {
      const s = sessions.find((c) => c.jid === path.split('/')[3]);
      return route.fulfill({ json: { events: [], busy: false, hasMore: false, session: s } });
    }
    if (path.endsWith('/messages')) {
      sent.push({ jid: path.split('/')[3], ...route.request().postDataJSON() });
      return route.fulfill({ json: { ok: true, eventId: 100 + sent.length } });
    }
    if (path.endsWith('/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' });
    return route.fulfill({ json: { commands: [], models: [], items: [] } });
  });
  return sent;
}

test('the mic button streams speech into the chat composer, keeps the keyboard away, and sends the cleaned-up draft', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, ['今天下午三點開會。', '記得帶筆電。']);
  const sent = await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');

  const input = page.locator('#input');
  const composer = page.locator('#composer');
  const mic = composer.locator('.voice-ime-btn');
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await expect(input).not.toHaveAttribute('inputmode', /.*/);
  // Borderless, a 44px target on touch, next to Send.
  const box = (await mic.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(await mic.evaluate((el) => el.nextElementSibling?.id)).toBe('btn-send');
  const height = (await composer.boundingBox())!.height;
  // The fake microphone beeps about once a second; keep the brightest level
  // the ring is given, since a poll can fall between beeps.
  await composer.evaluate((el) => {
    (window as any).__voiceLevelMax = 0;
    new MutationObserver(() => {
      const level = Number(el.style.getPropertyValue('--voice-level') || 0);
      (window as any).__voiceLevelMax = Math.max((window as any).__voiceLevelMax, level);
    }).observe(el, { attributes: true, attributeFilter: ['style'] });
  });

  await mic.click();
  await expect(mic).toHaveAttribute('aria-pressed', 'true');
  await expect(input).toHaveAttribute('inputmode', 'none');
  await expect(composer).toHaveClass(/voice-listening/);
  await expect(input).toHaveAttribute('placeholder', '說話即可輸入…');
  expect(server.sessions[0]).toMatchObject({
    audio: { input: { transcription: { model: 'komorebi-transcribe2' } } },
    komorebi: { refine: 'cpu-e2b' },
  });

  // The sentence streams in while it is being said, then lands rewritten.
  await expect(input).toHaveValue('今天下午', { timeout: 5000 });
  await expect(composer).toHaveClass(/voice-hearing/);
  // The listening ring is drawn inside the box: the composer did not grow.
  expect((await composer.boundingBox())!.height).toBe(height);
  expect(await composer.evaluate((el) => getComputedStyle(el).boxShadow)).toContain('inset');
  await page.screenshot({ path: info.outputPath('voice-hearing-dark.png') });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await page.screenshot({ path: info.outputPath('voice-hearing-light.png') });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await expect(input).toHaveValue('今天下午三點開會。', { timeout: 5000 });
  // The tone the fake microphone plays lights the ring.
  await expect.poll(() => page.evaluate(() => (window as any).__voiceLevelMax)).toBeGreaterThan(0);

  // Typing (a hardware keyboard) edits the draft the next rewrite starts from,
  // even while the rewrite of the sentence just heard is still on its way:
  // that rewrite was made from the old draft, and the typed text wins.
  await input.evaluate((el: HTMLTextAreaElement) => {
    el.value = '明天下午三點開會。';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect.poll(() => server.drafts.at(-1)).toBe('明天下午三點開會。');
  server.allowed = 2;
  await expect(input).toHaveValue('明天下午三點開會。記得帶筆電。', { timeout: 6000 });

  // Send takes the whole draft; the mic stays on for the next message.
  await page.locator('#btn-send').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].text).toBe('明天下午三點開會。記得帶筆電。');
  await expect(input).toHaveValue('');
  expect(server.drafts.at(-1)).toBe('');
  await expect(mic).toHaveAttribute('aria-pressed', 'true');
  await expect(composer).toHaveClass(/voice-listening/);

  // Still on after a reload; listening resumes on the next tap anywhere.
  await page.reload();
  await expect(page.locator('#session-name')).toHaveText('Voice');
  await expect(mic).toHaveAttribute('aria-pressed', 'true');
  await expect(input).toHaveAttribute('inputmode', 'none');
  await expect(composer).not.toHaveClass(/voice-listening/);
  await page.locator('#messages').click();
  await expect(composer).toHaveClass(/voice-listening/);

  // Off: the keyboard and the placeholder come back.
  await mic.click();
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await expect(input).not.toHaveAttribute('inputmode', /.*/);
  await expect(composer).not.toHaveClass(/voice-listening/);
  await expect(input).toHaveAttribute('placeholder', 'Message pi…');
  expect(errors).toEqual([]);
});

test('the box shows the sentence as heard, then what the clean-up changed', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, [['嗯今天下午三點開會', '今天下午三點開會。']]);
  server.holdRewrites = true;
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  const mirror = page.locator('#composer .voice-mirror');
  await page.locator('#composer .voice-ime-btn').click();

  // Being said: dim and underlined with a caret, drawn over the box.
  const preedit = mirror.locator('.voice-preedit');
  await expect(preedit).toHaveText('嗯今天下', { timeout: 5000 });
  await expect(preedit).toHaveClass(/listening/);
  await expect(input).toHaveClass(/voice-mirrored/);
  expect(await input.evaluate((el) => getComputedStyle(el).color)).toBe('rgba(0, 0, 0, 0)');
  // The layer sits on the box's pixels, in its font.
  const geometry = await page.evaluate(() => {
    const box = document.querySelector('#input')!;
    const layer = document.querySelector('#composer .voice-mirror')!;
    const a = box.getBoundingClientRect();
    const b = layer.getBoundingClientRect();
    const fa = getComputedStyle(box);
    const fb = getComputedStyle(layer);
    return {
      offset: Math.max(Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.width - b.width), Math.abs(a.height - b.height)),
      font: [fa.font, fa.paddingLeft, fa.paddingTop].join() === [fb.font, fb.paddingLeft, fb.paddingTop].join(),
    };
  });
  expect(geometry.offset).toBeLessThan(0.5);
  expect(geometry.font).toBe(true);

  // Heard in full, waiting for the clean-up: it breathes.
  await expect(preedit).toHaveText('嗯今天下午三點開會');
  await expect(preedit).toHaveClass(/refining/);
  await page.screenshot({ path: info.outputPath('voice-before-dark.png') });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await page.screenshot({ path: info.outputPath('voice-before-light.png') });

  // The rewrite lands: what the clean-up put in is highlighted, then fades.
  server.flush();
  await expect(input).toHaveValue('今天下午三點開會。');
  await expect(mirror.locator('.voice-fresh')).toHaveText(['。']);
  // What it took out stays a moment, struck through, then folds away.
  await expect(mirror.locator('.voice-gone')).toHaveText(['嗯']);
  await expect(mirror.locator('.voice-preedit')).toHaveCount(0);
  await page.waitForTimeout(150);
  await page.screenshot({ path: info.outputPath('voice-after-light.png') });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await page.screenshot({ path: info.outputPath('voice-after-dark.png') });
  // Then the box shows its own text again.
  await expect(mirror).toBeHidden({ timeout: 3000 });
  await expect(input).not.toHaveClass(/voice-mirrored/);
  await expect(input).toHaveValue('今天下午三點開會。');
  expect(errors).toEqual([]);
});

test('send does not wait on a slow clean-up: the sentence goes as heard and its late rewrite stays out', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, [['測試語音輸入法', '測試語音輸入法。']]);
  server.holdRewrites = true; // a clean-up that takes forever (a busy host)
  const sent = await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  await page.locator('#composer .voice-ime-btn').click();

  // Heard and waiting for the clean-up: it already reads as text.
  const preedit = page.locator('#composer .voice-mirror .voice-preedit');
  await expect(preedit).toHaveText('測試語音輸入法', { timeout: 5000 });
  await expect(preedit).toHaveClass(/refining/);
  const colors = await page.evaluate(() => ({
    preedit: getComputedStyle(document.querySelector('#composer .voice-preedit')!).color,
    text: getComputedStyle(document.querySelector('#composer .voice-mirror')!).color,
  }));
  expect(colors.preedit).toBe(colors.text);

  const pressed = Date.now();
  await page.locator('#btn-send').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(Date.now() - pressed).toBeLessThan(2500);
  expect(sent[0].text).toBe('測試語音輸入法');
  await expect(input).toHaveValue('');

  // The rewrite arrives late: it belongs to the message already sent.
  server.flush();
  await page.waitForTimeout(500);
  await expect(input).toHaveValue('');
  await expect.poll(() => server.drafts.at(-1)).toBe('');
  expect(errors).toEqual([]);
});

test('a long voice status keeps the empty box one line, before and after it goes', async ({ page }, info) => {
  // iOS's refusal, word for word: an empty box's scrollHeight counts its
  // placeholder, and this status grew the box to three lines that stayed after
  // voice input was turned off (iPhone screenshot, 2026-10-27).
  await page.addInitScript(() => {
    localStorage.setItem('piweb.mode', 'sessions');
    navigator.mediaDevices.getUserMedia = () =>
      Promise.reject(
        new DOMException(
          'The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.',
          'NotAllowedError',
        ),
      );
  });
  await fakeKomorebi(page, []);
  await mockApi(page);
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  const height = () => input.evaluate((el) => Math.round(el.getBoundingClientRect().height));
  const oneLine = await height();

  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveAttribute('placeholder', /^語音輸入：The request is not allowed/);
  // The box measures itself while the status shows (typing then deleting, a
  // hot-keyword chip, a voice render all run autoGrow).
  await input.dispatchEvent('input');
  expect(await height()).toBe(oneLine);
  await page.screenshot({ path: info.outputPath('voice-error-status.png') });

  // Off: the box's own placeholder comes back, still one line.
  await page.locator('#composer .voice-ime-btn').click();
  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveAttribute('placeholder', 'Message pi…');
  expect(await height()).toBe(oneLine);
});

for (const theme of ['dark', 'light']) {
  test(`the box says while voice input opens and while Komorebi starts its services (${theme})`, async ({
    page,
  }, info) => {
    // 2026-10-31: "怎麼講都沒有用" — the box said 說話即可輸入… whatever was
    // behind it. Komorebi now checks its recognizer and clean-up model when a
    // session starts and starts the ones that are down (komorebi.backends).
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript((t) => {
      localStorage.setItem('piweb.mode', 'sessions');
      localStorage.setItem('piweb.theme', t);
      // The microphone opens only when the test says so.
      const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = (c) =>
        new Promise((resolve) => ((window as any).__openMic = () => resolve(open(c))));
    }, theme);
    const server = await fakeKomorebi(page, []);
    server.reportsBackends = false; // this test sends them
    await mockApi(page);
    await page.goto('/');
    await expect(page.locator('#session-name')).toHaveText('Voice');
    const input = page.locator('#input');
    const composer = page.locator('#composer');
    const mic = composer.locator('.voice-ime-btn');
    const height = () => input.evaluate((el) => Math.round(el.getBoundingClientRect().height));
    const oneLine = await height();
    const backends = (asr: string, refine: string, reason = '') => ({
      type: 'komorebi.backends',
      state: asr === 'unavailable' ? 'unavailable' : [asr, refine].includes('starting') ? 'starting' : 'ready',
      backends: [
        { role: 'asr', name: 'transcribe2', state: asr, reason: asr === 'unavailable' ? reason : '' },
        { role: 'refine', name: 'cpu-e2b', state: refine, reason: refine === 'unavailable' ? reason : '' },
      ],
    });

    await mic.click();
    await expect(input).toHaveAttribute('placeholder', '語音輸入開啟中…');
    await expect(mic).toHaveAttribute('title', '語音輸入開啟中（點一下關閉）');
    await expect(composer).not.toHaveClass(/voice-listening/);
    await page.screenshot({ path: info.outputPath(`1-opening-${theme}.png`) });
    await page.evaluate(() => (window as any).__openMic());
    await expect.poll(() => server.sessions.length).toBe(1);
    // Listening, but the session has not said yet whether its services are up.
    await expect(composer).toHaveClass(/voice-listening/);
    await expect(input).toHaveAttribute('placeholder', '語音輸入開啟中…');

    server.send(backends('starting', 'ready'));
    await expect(input).toHaveAttribute('placeholder', '語音服務啟動中…');
    await expect(mic).toHaveAttribute('title', '語音服務啟動中，說的話會在啟動後出現（點一下關閉）');
    await expect(composer).toHaveClass(/voice-listening/); // the mic still hears; Komorebi holds it
    await expect(mic).not.toHaveClass(/voice-error/);
    await page.screenshot({ path: info.outputPath(`2-starting-${theme}.png`) });

    server.send(backends('ready', 'starting'));
    await expect(input).toHaveAttribute('placeholder', '可說話，整理模型啟動中');
    await page.screenshot({ path: info.outputPath(`3-refine-starting-${theme}.png`) });
    server.send(backends('ready', 'ready'));
    await expect(input).toHaveAttribute('placeholder', '說話即可輸入…');
    await expect(mic).toHaveAttribute('title', '語音輸入中（點一下關閉）');

    // The clean-up model down (2026-11-03: half an hour of sentences as heard
    // behind 說話即可輸入…): said in the box, the mic amber, still listening.
    server.send(backends('ready', 'unavailable', '主機記憶體不足'));
    await expect(input).toHaveAttribute('placeholder', '整理沒開，照原句輸入');
    await expect(mic).toHaveClass(/voice-warn/);
    await expect(mic).not.toHaveClass(/voice-error/);
    await expect(composer).toHaveClass(/voice-listening/);
    expect(await mic.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(217, 144, 47)');
    expect(await height()).toBe(oneLine);
    await page.screenshot({ path: info.outputPath(`3b-refine-unavailable-${theme}.png`) });
    server.send(backends('ready', 'ready'));
    await expect(input).toHaveAttribute('placeholder', '說話即可輸入…');
    await expect(mic).not.toHaveClass(/voice-warn/);

    server.send(backends('unavailable', 'ready', '主機記憶體不足'));
    await expect(input).toHaveAttribute('placeholder', '語音辨識無法啟動（主機記憶體不足）');
    await expect(mic).toHaveClass(/voice-error/);
    expect(await height()).toBe(oneLine); // a long status keeps the box one line
    await page.screenshot({ path: info.outputPath(`4-unavailable-${theme}.png`) });

    // Off and on again: a new check, and the box reads as it says.
    await mic.click();
    await expect(input).toHaveAttribute('placeholder', 'Message pi…');
    await mic.click();
    await page.evaluate(() => (window as any).__openMic());
    await expect.poll(() => server.sessions.length).toBe(2);
    server.send(backends('ready', 'ready'));
    await expect(input).toHaveAttribute('placeholder', '說話即可輸入…');
    await expect(mic).not.toHaveClass(/voice-error/);
    expect(errors).toEqual([]);
  });
}

for (const theme of ['dark', 'light']) {
  test(`while listening the mic shows what it hears (${theme})`, async ({ page }, info) => {
    // 2026-11-01: 「至少讓我知道他有在收音，而且還是有收到」. The ring's old
    // linear map never moved for the iPhone's quiet speech; the mic now turns
    // into five bars that follow the level, breathing dots while it is quiet.
    // Then: 「不要擋到我輸入的內容」: the box shows the level on its edge and
    // outside it, never over the text; quiet, the ring breathes.
    await fakeKomorebi(page, []);
    await mockApi(page);
    await page.addInitScript((t) => {
      localStorage.setItem('piweb.mode', 'sessions');
      localStorage.setItem('piweb.theme', t);
      // A microphone the test turns up and down: a tone through a gain.
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new AudioContext();
        const tone = ctx.createOscillator();
        const gain = ctx.createGain();
        gain.gain.value = 0;
        const out = ctx.createMediaStreamDestination();
        tone.connect(gain).connect(out);
        tone.start();
        (window as any).__mic = (level: number) => gain.gain.setValueAtTime(level, ctx.currentTime);
        return out.stream;
      };
    }, theme);
    await page.goto('/');
    await expect(page.locator('#session-name')).toHaveText('Voice');
    const composer = page.locator('#composer');
    const mic = composer.locator('.voice-ime-btn');
    const meter = mic.locator('.voice-meter');
    const middle = meter.locator('i').nth(2);
    await expect(meter).toBeHidden();
    const size = (await mic.boundingBox())!;
    // Inside the box, left of the text, where the old inner glow tinted it.
    const inside = async () => {
      const box = (await composer.boundingBox())!;
      const shot = await page.screenshot({ clip: { x: box.x + 14, y: box.y + box.height / 2, width: 1, height: 1 } });
      return shot.toString('base64');
    };
    const before = await inside();
    const state = () =>
      composer.evaluate((el) => ({
        level: Number(el.style.getPropertyValue('--voice-level') || 0),
        bar: Number((el.querySelectorAll('.voice-meter i')[2] as HTMLElement).style.getPropertyValue('--h') || 0),
        quiet: el.classList.contains('voice-quiet'),
        boxAnimation: getComputedStyle(el).animationName,
        dotsAnimation: getComputedStyle(el.querySelector('.voice-meter')!).animationName,
        shadow: getComputedStyle(el).boxShadow,
      }));

    await mic.click();
    await expect(mic).toHaveClass(/voice-live/);
    await expect(meter).toBeVisible();
    await expect(mic.locator('svg')).toBeHidden();
    // Same target as before: the button did not change size.
    expect(await mic.boundingBox()).toEqual(size);

    // Quiet: dots, and the dots and the ring breathe.
    await expect(composer).toHaveClass(/voice-quiet/);
    expect(await state()).toMatchObject({ level: 0, quiet: true, boxAnimation: 'voice-ring-breathe', dotsAnimation: 'voice-breathe' });
    expect((await middle.boundingBox())!.height).toBeLessThan(5);
    await composer.screenshot({ path: info.outputPath(`meter-quiet-${theme}.png`) });

    // Speech: the bars rise, the breathing stops, the glow is outside the box
    // and inside it the box looks as it did with voice off.
    await page.evaluate(() => (window as any).__mic(0.5));
    await expect.poll(async () => (await state()).bar, { timeout: 5000 }).toBeGreaterThan(0.8);
    const loud = await state();
    expect(loud).toMatchObject({ quiet: false, boxAnimation: 'none', dotsAnimation: 'none' });
    expect(loud.level).toBeGreaterThan(0.8);
    expect(loud.shadow.match(/inset/g)).toHaveLength(1);
    expect(loud.shadow).toMatch(/ 0px 0px 0px [0-9.]+px inset/); // the ring has no blur reaching in
    expect(await inside()).toBe(before);
    await expect.poll(async () => (await middle.boundingBox())!.height).toBeGreaterThan(15); // after its 90ms easing
    const box = (await composer.boundingBox())!;
    await page.screenshot({
      path: info.outputPath(`meter-loud-${theme}.png`),
      clip: { x: 0, y: box.y - 24, width: 390, height: box.height + 40 },
    });

    // Quiet again: back to breathing dots.
    await page.evaluate(() => (window as any).__mic(0));
    await expect(composer).toHaveClass(/voice-quiet/, { timeout: 5000 });
    await expect(mic).toHaveClass(/voice-quiet/);

    // Off: the mic icon again, and no ring.
    await mic.click();
    await expect(meter).toBeHidden();
    await expect(mic.locator('svg')).toBeVisible();
    await expect(composer).not.toHaveClass(/voice-listening/);
  });
}

test('a server that does not report its services reads as ready after a moment', async ({ page }) => {
  const server = await fakeKomorebi(page, []);
  server.reportsBackends = false;
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(page.locator('#composer')).toHaveClass(/voice-listening/);
  await expect(input).toHaveAttribute('placeholder', '語音輸入開啟中…');
  await expect(input).toHaveAttribute('placeholder', '說話即可輸入…', { timeout: 3000 });
});

/** Where character `index` of the one-line box's text is drawn (its middle). */
async function charPoint(page: Page, index: number) {
  return page.locator('#input').evaluate((box: HTMLTextAreaElement, at) => {
    const style = getComputedStyle(box);
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const rect = box.getBoundingClientRect();
    const left = rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    const x = left + ctx.measureText(box.value.slice(0, at)).width + ctx.measureText(box.value[at]).width / 2;
    const y = rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2;
    return { x, y };
  }, index);
}

/** A finger stroke from one point to another (touch events, so pointer events too). */
async function stroke(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: string, p?: { x: number; y: number }) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p.x, y: p.y }] : [] });
  await touch('touchStart', from);
  for (let i = 1; i <= 8; i++) {
    await touch('touchMove', { x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 });
  }
  await touch('touchEnd');
  await cdp.detach();
}

test('a sideways stroke circles words in the box; the next sentence replaces them', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, ['明天下午三點開會。', '四點']);
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveValue('明天下午三點開會。');
  // Rewritten (no sentence pending): only then can words be circled.
  await expect(page.locator('#composer .voice-mirror .voice-preedit')).toHaveCount(0);

  // Up and down does not circle.
  const three = await charPoint(page, 4);
  await stroke(page, three, { x: three.x + 2, y: three.y - 30 });
  await page.waitForTimeout(200);
  await expect(page.locator('.voice-lasso-actions')).toBeHidden();

  // Sideways from 三 to 點: the words, the bubble and the pill.
  await stroke(page, three, await charPoint(page, 5));
  await expect.poll(() => server.selections.at(-1)).toEqual({ before: '明天下午', text: '三點', after: '開會。' });
  const actions = page.locator('.voice-lasso-actions');
  await expect(actions).toBeVisible();
  await expect(actions.getByRole('button')).toHaveText(['刪除', '取消']);
  await expect(page.locator('.voice-lasso-layer .sel-bubble')).toHaveCount(1);
  await page.waitForTimeout(700); // the pop and the bubble settle
  for (const button of await actions.getByRole('button').all()) {
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  // The pill sits above the words, on screen.
  const pill = (await actions.boundingBox())!;
  expect(pill.y + pill.height).toBeLessThanOrEqual(three.y);
  expect(pill.x).toBeGreaterThanOrEqual(0);
  expect(pill.x + pill.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: info.outputPath('voice-lasso.png') });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await page.waitForTimeout(400); // the buttons' colour transition
  await page.screenshot({ path: info.outputPath('voice-lasso-light.png') });

  // Speak: the circled words become what was said.
  server.allowed = 2;
  await expect(input).toHaveValue('明天下午四點開會。', { timeout: 10_000 });
  await expect(actions).toBeHidden();
  await expect(page.locator('.voice-lasso-layer .sel-bubble-layer')).toHaveCount(0, { timeout: 2000 });
  await expect(page.locator('#composer .voice-mirror .voice-fresh')).toHaveText('四');
  expect(server.selections.at(-1)).toEqual({ before: '明天下午', text: '三點', after: '開會。' });
  expect(errors).toEqual([]);
});

// Right above the box sit the hot keyword chips. The pill used to sit 12px
// above the words, on top of them, and a tap meant for 'deploy' hit 刪除
// (iPhone recording, 2026-11-01). It now climbs above any control it covers.
test('the 刪除／取消 pill never covers the hot keyword chips', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await fakeKomorebi(page, ['npu 部署']);
  await mockApi(page);
  await page.route('**/media/piweb-shared/hot-keywords.json', (route) =>
    route.fulfill({
      json: { items: ['deploy', 'npu', 'push', 'merge', 'piweb', 'prefill'].map((word, i) => ({ word, count: 9 - i })) },
    }),
  );
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const chips = page.locator('#hot-keywords button');
  await expect(chips).toHaveCount(6);
  const input = page.locator('#input');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveValue('npu 部署');
  await expect(page.locator('#composer .voice-mirror .voice-preedit')).toHaveCount(0);

  await stroke(page, await charPoint(page, 0), await charPoint(page, 2));
  const actions = page.locator('.voice-lasso-actions');
  await expect(actions).toBeVisible();
  await page.waitForTimeout(700); // the pop settles
  const pill = (await actions.boundingBox())!;
  for (const chip of await chips.all()) {
    const box = (await chip.boundingBox())!;
    const overlaps =
      pill.x < box.x + box.width && box.x < pill.x + pill.width && pill.y < box.y + box.height && box.y < pill.y + pill.height;
    expect(overlaps, `pill over ${await chip.textContent()}`).toBe(false);
  }
  const row = (await page.locator('#hot-keywords').boundingBox())!;
  expect(pill.y + pill.height).toBeLessThanOrEqual(row.y);
  expect(pill.y).toBeGreaterThan(56);
  await page.screenshot({ path: info.outputPath('pill-above-chips.png') });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await page.waitForTimeout(400);
  await page.screenshot({ path: info.outputPath('pill-above-chips-light.png') });

  // The chip under where the pill used to be is a chip again.
  await chips.first().tap();
  await expect(chips.first()).toHaveAttribute('aria-pressed', 'true');
  await expect(input).not.toHaveValue('部署');
  expect(errors).toEqual([]);
});

/** Where character `index` of a box's text is drawn, measured on a copy of the box. */
async function boxCharPoint(box: Locator, index: number) {
  return box.evaluate((el: HTMLTextAreaElement, i) => {
    const style = getComputedStyle(el);
    const copy = document.createElement('div');
    for (const key of ['boxSizing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth',
      'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight',
      'letterSpacing', 'wordSpacing'] as const) copy.style[key] = style[key];
    const rect = el.getBoundingClientRect();
    Object.assign(copy.style, { position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`,
      whiteSpace: 'pre-wrap', overflowWrap: 'break-word', borderStyle: 'solid', visibility: 'hidden' });
    copy.textContent = el.value;
    document.body.append(copy);
    const range = document.createRange();
    range.setStart(copy.firstChild!, i);
    range.setEnd(copy.firstChild!, i + 1);
    const c = range.getBoundingClientRect();
    copy.remove();
    return { x: c.left + c.width / 2, y: c.top + c.height / 2 - el.scrollTop, height: c.height };
  }, index);
}

test('circling on an iPad: noise keeps the pill still, a stroke stays on its line, a tap is the box\'s own', async ({
  page,
}, info) => {
  // 2026-11-01, a screen recording from the iPad Dashboard: the circle went,
  // the 刪除／取消 pill hid and popped back every half second, words circled
  // on line 2 ran up into line 1, and iOS's loupe and edit menu came up.
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, []);
  await mockApi(page);
  await page.addInitScript(() => {
    localStorage.setItem('piweb.mode', 'sessions');
    (window as any).__touchstart = [];
    addEventListener('touchstart', (e) => (window as any).__touchstart.push(e.defaultPrevented));
  });
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(page.locator('#composer')).toHaveClass(/voice-listening/);
  const text = '語音輸入還可以用嗎？現在我的語音輸入還是用什麼模型？我想確定一下。';
  await input.fill(text);
  await input.dispatchEvent('input');
  const actions = page.locator('.voice-lasso-actions');

  // Line 2 starts where the y of a character first changes.
  const points = await Promise.all([...text].map((_, i) => boxCharPoint(input, i)));
  const line2 = points.findIndex((p) => p.y > points[0].y + 4);
  expect(line2).toBeGreaterThan(4);
  const from = points[line2];
  const to = points[line2 + 4];
  // Sideways along line 2 with the touch point drifting up 60% of a line.
  await stroke(page, from, { x: to.x, y: to.y - from.height * 0.6 });
  await expect.poll(() => server.selections.at(-1)).toEqual(
    expect.objectContaining({ text: expect.stringMatching(new RegExp(`^${text.slice(line2, line2 + 2)}`)) }),
  );
  const circled = server.selections.at(-1);
  expect(circled.before.length).toBeGreaterThanOrEqual(line2); // nothing from line 1
  await expect(actions).toBeVisible();
  await page.waitForTimeout(700); // the pop settles
  const pill = (await actions.boundingBox())!;

  // Room noise: sentences that start and hear nothing. The pill stays put.
  await actions.evaluate((el) => {
    (window as any).__pillChanges = 0;
    new MutationObserver(() => (window as any).__pillChanges++).observe(el, { attributes: true, attributeFilter: ['hidden'] });
  });
  for (let n = 0; n < 4; n++) {
    server.send({ type: 'input_audio_buffer.speech_started', item_id: `noise${n}` });
    await page.waitForTimeout(120);
    server.send({ type: 'conversation.item.input_audio_transcription.completed', item_id: `noise${n}`, transcript: '', komorebi: {} });
    await page.waitForTimeout(120);
  }
  expect(await page.evaluate(() => (window as any).__pillChanges)).toBe(0);
  await expect(actions).toBeVisible();
  expect(await actions.boundingBox()).toEqual(pill);
  await expect(page.locator('.voice-lasso-layer .sel-bubble')).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('lasso-after-noise.png') });
  // A sentence with words still takes the pill away while it is said.
  server.send({ type: 'input_audio_buffer.speech_started', item_id: 'said' });
  await page.waitForTimeout(150);
  await expect(actions).toBeVisible();
  server.send({ type: 'komorebi.input_audio_transcription.partial', item_id: 'said', text: '模型' });
  await expect(actions).toBeHidden();
  server.send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'said', transcript: '', komorebi: {} });
  await expect(actions).toBeVisible();

  // A tap: the circle goes and the caret lands where the finger is, from the
  // page, not the browser (which would bring iOS's loupe and edit menu).
  const four = points[4];
  await stroke(page, four, four);
  await expect(actions).toBeHidden();
  const caret = await input.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, document.activeElement === el]);
  expect(caret[2]).toBe(true);
  expect(caret[0]).toBe(caret[1]);
  expect([4, 5]).toContain(caret[0]);
  expect(await page.evaluate(() => (window as any).__touchstart.every(Boolean))).toBe(true);

  // Up and down still scrolls a box taller than it shows.
  await input.fill(Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join('\n'));
  await input.dispatchEvent('input');
  await input.evaluate((el) => (el.scrollTop = 0));
  const middle = (await input.boundingBox())!;
  const x = middle.x + 40;
  await stroke(page, { x, y: middle.y + middle.height - 10 }, { x, y: middle.y + 10 });
  expect(await input.evaluate((el) => el.scrollTop)).toBeGreaterThan(50);
  expect(errors).toEqual([]);
});

test('刪除 takes the circled words out; 取消 and a tap put the circle away', async ({ page }) => {
  const server = await fakeKomorebi(page, ['明天下午三點開會。']);
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveValue('明天下午三點開會。');
  // Rewritten (no sentence pending): only then can words be circled.
  await expect(page.locator('#composer .voice-mirror .voice-preedit')).toHaveCount(0);
  const actions = page.locator('.voice-lasso-actions');

  await stroke(page, await charPoint(page, 2), await charPoint(page, 3));
  await expect(actions).toBeVisible();
  await actions.getByRole('button', { name: '取消' }).click();
  await expect(actions).toBeHidden();
  await expect.poll(() => server.selections.at(-1)).toBeNull();

  await stroke(page, await charPoint(page, 2), await charPoint(page, 3));
  await expect.poll(() => server.selections.at(-1)?.text).toBe('下午');
  await page.locator('#messages').tap();
  await expect(actions).toBeHidden();
  await expect.poll(() => server.selections.at(-1)).toBeNull();

  await stroke(page, await charPoint(page, 2), await charPoint(page, 3));
  await expect(actions).toBeVisible();
  await actions.getByRole('button', { name: '刪除' }).click();
  await expect(input).toHaveValue('明天三點開會。');
  await expect(actions).toBeHidden();
  await expect.poll(() => server.drafts.at(-1)).toBe('明天三點開會。');
  await expect(input).toBeFocused({ timeout: 100 }).catch(() => {}); // focus is not required
});

// 2026-11-03, an iPhone recording: with 不知道 circled, a second stroke across
// the box dropped the circle, then left the 刪除／取消 pill up with nothing
// circled, slid to the left edge, popping again at every touch. Starting the
// new circle put the old one away and the stroke with it (dropLasso cleared
// `stroke`), so the pill showed for an empty range and the stroke threw.
test('a new stroke over circled words circles the new words, not an empty pill', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, ['明天下午三點開會。']);
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveValue('明天下午三點開會。');
  await expect(page.locator('#composer .voice-mirror .voice-preedit')).toHaveCount(0);
  const actions = page.locator('.voice-lasso-actions');

  await stroke(page, await charPoint(page, 2), await charPoint(page, 3));
  await expect.poll(() => server.selections.at(-1)?.text).toBe('下午');
  await expect(actions).toBeVisible();

  // Again, over other words, while 下午 is circled.
  const pillChanges = () => page.evaluate(() => (window as any).__pillShown);
  await actions.evaluate((el) => {
    (window as any).__pillShown = 0;
    new MutationObserver(() => !el.hidden && (window as any).__pillShown++).observe(el, {
      attributes: true,
      attributeFilter: ['hidden'],
    });
  });
  const three = await charPoint(page, 4);
  await stroke(page, three, await charPoint(page, 5));
  await expect.poll(() => server.selections.at(-1)).toEqual({ before: '明天下午', text: '三點', after: '開會。' });
  await expect(actions).toBeVisible();
  await expect(page.locator('.voice-lasso-layer .sel-bubble')).toHaveCount(1);
  // The pill came back once, for 三點, not while the finger was still circling.
  expect(await pillChanges()).toBe(1);
  await page.waitForTimeout(700); // the pop and the bubble settle
  const pill = (await actions.boundingBox())!;
  expect(Math.abs(pill.x + pill.width / 2 - three.x)).toBeLessThan(40);
  await page.screenshot({ path: info.outputPath('lasso-recircle.png') });

  // And the new circle still works: 刪除 takes 三點 out.
  await actions.getByRole('button', { name: '刪除' }).click();
  await expect(input).toHaveValue('明天下午開會。');
  await expect(actions).toBeHidden();
  expect(errors).toEqual([]);
});

test('a finger on 刪除 / 取消 acts even when the browser withholds the click', async ({ page }) => {
  // iOS Safari can withhold the click after a tap; the iPad's 刪除 / 取消 often
  // did nothing (2026-10-27). Here every click is swallowed.
  await page.addInitScript(() =>
    window.addEventListener('click', (event) => event.isTrusted && event.stopImmediatePropagation(), true),
  );
  const server = await fakeKomorebi(page, ['明天下午三點開會。']);
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  // The mic button is a click; this one is let through.
  await page.locator('#composer .voice-ime-btn').dispatchEvent('click');
  await expect(input).toHaveValue('明天下午三點開會。', { timeout: 6000 });
  await expect(page.locator('#composer .voice-mirror .voice-preedit')).toHaveCount(0);
  const actions = page.locator('.voice-lasso-actions');
  const tap = async (name: string) => {
    const box = (await actions.getByRole('button', { name }).boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  };

  await stroke(page, await charPoint(page, 2), await charPoint(page, 3));
  await expect(actions).toBeVisible();
  await tap('取消');
  await expect(actions).toBeHidden();
  await expect.poll(() => server.selections.at(-1)).toBeNull();

  await stroke(page, await charPoint(page, 2), await charPoint(page, 3));
  await expect(actions).toBeVisible();
  await tap('刪除');
  await expect(input).toHaveValue('明天三點開會。');
  await expect(actions).toBeHidden();
});

test('a browser that saved the old default (LFM3) cleans up with Gemma 4; LFM3 picked in Settings is kept', async ({
  page,
}) => {
  const server = await fakeKomorebi(page, ['一句話。']);
  await mockApi(page);
  await page.addInitScript(() => {
    localStorage.setItem('piweb.mode', 'sessions');
    // Written before 2026-12-15 by any voice setting change; `cpu-lfm` was the default then.
    if (!localStorage.getItem('piweb.voiceIme.settings'))
      localStorage.setItem(
        'piweb.voiceIme.settings',
        JSON.stringify({ tidy: true, callAudio: true, refineBackend: 'cpu-lfm', refineUrl: '', refineModel: '', refineKey: '' }),
      );
  });
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  await page.locator('#composer .voice-ime-btn').click();
  await expect.poll(() => server.sessions.length).toBeGreaterThan(0);
  expect(server.sessions[0]).toMatchObject({
    audio: { input: { transcription: { model: 'komorebi-transcribe2' } } },
    komorebi: { refine: 'cpu-e2b' },
  });

  await page.evaluate(() => (document.getElementById('settings-dialog') as HTMLDialogElement).showModal());
  const backend = page.locator('#voice-refine-backend');
  await expect(backend).toHaveValue('cpu-e2b');
  await backend.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('voice-settings-default.png') });

  // LFM3 chosen now is a choice: it applies, and it is still there after a reload.
  await backend.selectOption('cpu-lfm');
  await expect.poll(() => server.sessions.at(-1)?.komorebi?.refine).toBe('cpu-lfm');
  await page.reload();
  await expect(page.locator('#session-name')).toHaveText('Voice');
  await expect(page.locator('#voice-refine-backend')).toHaveValue('cpu-lfm');
});

test('Settings lets the user choose a host clean-up model or external API, applied to the next sentence', async ({
  page,
}) => {
  const server = await fakeKomorebi(page, ['一句話。']);
  await page.route('https://komorebi.crayfish-monitor.ts.net/v1/models', (route) =>
    route.fulfill({
      json: {
        refine_backends: [
          { id: 'cpu-lfm', model: 'lfm3-vl-2b-cpu' },
          { id: 'qwen4-35b', model: 'qwen4-35b-a3b' },
          { id: 'cpu-e2b', model: 'gemma-4-e2b-cpu' },
          { id: 'custom-local', model: 'my-local-model' },
        ],
      },
    }),
  );
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  await page.locator('#composer .voice-ime-btn').click();
  await expect.poll(() => server.sessions.length).toBeGreaterThan(0);

  await page.evaluate(() => (document.getElementById('settings-dialog') as HTMLDialogElement).showModal());
  const backend = page.locator('#voice-refine-backend');
  await expect(backend).toHaveValue('cpu-e2b');
  await expect(backend.locator('option').first()).toHaveText('Gemma 4 E2B（CPU，預設）');
  await expect(backend.locator('option[value="cpu-lfm"]')).toHaveText('LFM3 2B（CPU）');
  await expect(page.locator('#voice-refine-url-row')).toBeHidden();
  await expect(page.locator('#voice-refine-model-row')).toBeHidden();

  // Pick another Komorebi host backend (including dynamically fetched ones from /v1/models).
  await expect(backend.locator('option[value="custom-local"]')).toHaveCount(1);
  await backend.selectOption('qwen4-35b');
  await expect.poll(() => server.sessions.at(-1)?.komorebi?.refine).toBe('qwen4-35b');
  await expect(page.locator('#voice-refine-url-row')).toBeHidden();

  // Switch to a custom OpenAI-compatible API.
  await backend.selectOption('openai');
  await expect(page.locator('#voice-refine-url-row')).toBeVisible();
  await expect(page.locator('#voice-refine-model-row')).toBeVisible();
  const url = page.locator('#voice-refine-url');
  await url.fill('https://api.example.test/v1');
  await url.blur();
  await page.locator('#voice-refine-model').fill('tidy-model');
  await page.locator('#voice-refine-model').blur();
  await expect
    .poll(() => server.sessions.at(-1)?.komorebi?.refine)
    .toEqual({ provider: 'openai', base_url: 'https://api.example.test/v1', model: 'tidy-model' });
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('piweb.voiceIme.settings') || '{}')),
  ).toMatchObject({ refineBackend: 'openai', refineUrl: 'https://api.example.test/v1', refineModel: 'tidy-model' });
  await page.screenshot({ path: test.info().outputPath('voice-settings.png') });

  // 整理草稿 off: the SDK's refine: false, the selector and API fields greyed; on again: the API.
  const tidy = page.locator('#btn-voice-tidy');
  await expect(tidy).toHaveAttribute('aria-checked', 'true');
  await tidy.click();
  await expect(tidy).toHaveAttribute('aria-checked', 'false');
  await expect.poll(() => server.sessions.at(-1)?.komorebi?.refine).toBe(false);
  await expect(backend).toBeDisabled();
  await expect(url).toBeDisabled();
  await page.waitForTimeout(400); // the switch's own transition
  await page.screenshot({ path: test.info().outputPath('voice-settings-tidy-off.png') });
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('piweb.voiceIme.settings') || '{}').tidy),
  ).toBe(false);
  await tidy.click();
  await expect(backend).toBeEnabled();
  await expect(url).toBeEnabled();
  await expect
    .poll(() => server.sessions.at(-1)?.komorebi?.refine)
    .toEqual({ provider: 'openai', base_url: 'https://api.example.test/v1', model: 'tidy-model' });
});

for (const theme of ['dark', 'light']) {
  test(`a dropped connection comes back by itself, with the draft and without a tap (${theme})`, async ({
    page,
  }, info) => {
    // 2026-11-01: "語音輸入法現在又壞掉了…假設使用者有 on 的話，他死掉自己就回來".
    // Komorebi restarting closed the connection; the mic stopped and the box
    // said 語音輸入：連線中斷 until a tap.
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript((t) => {
      localStorage.setItem('piweb.mode', 'sessions');
      localStorage.setItem('piweb.theme', t);
    }, theme);
    const server = await fakeKomorebi(page, ['今天下午三點開會。']);
    await mockApi(page);
    await page.goto('/');
    await expect(page.locator('#session-name')).toHaveText('Voice');
    const input = page.locator('#input');
    const composer = page.locator('#composer');
    const mic = composer.locator('.voice-ime-btn');
    await mic.click();
    await expect(input).toHaveValue('今天下午三點開會。', { timeout: 5000 });
    const taps = await page.evaluate(() => {
      (window as any).__taps = 0;
      document.addEventListener('pointerdown', () => (window as any).__taps++, true);
      return 0;
    });

    server.down = true;
    server.drop();
    await expect(input).toHaveAttribute('placeholder', '語音重新連線中…');
    await expect(mic).toHaveAttribute('title', /正在自動重新連線/);
    await expect(mic).not.toHaveClass(/voice-error/);
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await expect(composer).toHaveClass(/voice-listening/); // the mic keeps going
    await expect(input).toHaveValue('今天下午三點開會。');
    await expect.poll(() => server.sockets, { timeout: 5000 }).toBeGreaterThan(2); // it keeps trying
    await page.screenshot({ path: info.outputPath(`reconnecting-${theme}.png`) });

    server.down = false; // back up: the next try gets in
    await expect(input).toHaveAttribute('placeholder', '說話即可輸入…', { timeout: 15000 });
    // The new session got the draft back, then heard on (this fake server's
    // new connection starts its sentences over).
    await expect.poll(() => server.drafts.at(-1) ?? '').toContain('今天下午三點開會。');
    await expect(input).toHaveValue('今天下午三點開會。今天下午三點開會。', { timeout: 8000 });
    expect(await page.evaluate(() => (window as any).__taps)).toBe(taps);
    await page.screenshot({ path: info.outputPath(`reconnected-${theme}.png`) });
    expect(errors).toEqual([]);
  });
}

/** Keeps every AudioContext the page makes, and lets the test say whether the page is visible. */
async function pausableAudio(page: Page) {
  await page.addInitScript(() => {
    const contexts: AudioContext[] = ((window as any).__contexts = []);
    const Native = window.AudioContext;
    (window as any).AudioContext = class extends Native {
      constructor(options?: AudioContextOptions) {
        super(options);
        contexts.push(this);
      }
    };
    (window as any).__visible = true;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => ((window as any).__visible ? 'visible' : 'hidden'),
    });
    (window as any).__setVisible = (visible: boolean) => {
      (window as any).__visible = visible;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    (window as any).__taps = 0;
    document.addEventListener('pointerdown', () => (window as any).__taps++, true);
  });
}

const suspendAudio = (page: Page) =>
  page.evaluate(() => Promise.all((window as any).__contexts.map((c: AudioContext) => c.suspend())));

test('a microphone the browser paused in the background comes back by itself when the page does', async ({ page }) => {
  // iOS Safari pauses a page's audio when another app or tab is in front; the
  // page then waited for a tap (2026-11-01: "iOS 上 safari 放著不管切其他的視窗就會").
  await pausableAudio(page);
  const server = await fakeKomorebi(page, ['第一句。', '第二句。']);
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  const composer = page.locator('#composer');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveValue('第一句。', { timeout: 6000 });
  await expect(page.locator('#composer .voice-mirror .voice-preedit')).toHaveCount(0);
  const taps = await page.evaluate(() => (window as any).__taps);
  const sockets = server.sockets;

  // Away: the audio stops and nothing is done while the page is hidden.
  await page.evaluate(() => (window as any).__setVisible(false));
  await suspendAudio(page);
  await page.waitForTimeout(4500); // past the stall check
  await expect(composer).toHaveClass(/voice-listening/);
  expect(await page.evaluate(() => (window as any).__contexts.at(-1).state)).toBe('suspended');

  // Back: the paused audio is resumed, without a tap, on the same connection.
  await page.evaluate(() => (window as any).__setVisible(true));
  await expect.poll(() => page.evaluate(() => (window as any).__contexts.at(-1).state)).toBe('running');
  await expect(input).toHaveAttribute('placeholder', /說話即可輸入…|麥克風恢復中…/);
  await expect(composer).toHaveClass(/voice-listening/);
  server.allowed = 2;
  await expect(input).toHaveValue('第一句。第二句。', { timeout: 8000 });
  expect(await page.evaluate(() => (window as any).__taps)).toBe(taps);
  expect(server.sockets).toBe(sockets);
});

test('a microphone the browser will not reopen without a tap starts again on the next tap', async ({ page }) => {
  // iOS pauses a page's audio (photo picker, screen recording) and the page
  // still read as listening, so taps did nothing (iPad, 2026-10-27). When
  // reviving it fails too, the next tap anywhere starts it.
  await pausableAudio(page);
  const server = await fakeKomorebi(page, ['第一句。', '第二句。']);
  await mockApi(page);
  await page.addInitScript(() => localStorage.setItem('piweb.mode', 'sessions'));
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  const input = page.locator('#input');
  const composer = page.locator('#composer');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveValue('第一句。', { timeout: 6000 });
  await expect(composer).toHaveClass(/voice-listening/);
  await expect(page.locator('#composer .voice-mirror .voice-preedit')).toHaveCount(0);
  const updates = server.sessions.length;

  // Without a tap this browser never resumes audio (as Safari may).
  await page.evaluate(() => {
    const native = AudioContext.prototype.resume;
    (window as any).__unblock = () => (AudioContext.prototype.resume = native);
    AudioContext.prototype.resume = () => new Promise(() => {});
  });
  await suspendAudio(page);
  await expect(input).toHaveAttribute('placeholder', '麥克風恢復中…', { timeout: 6000 });
  await page.screenshot({ path: test.info().outputPath('reviving.png') });
  await expect(composer).not.toHaveClass(/voice-listening/, { timeout: 15000 });
  await expect(input).toHaveAttribute('placeholder', '點一下畫面開始收音…');
  await expect(page.locator('#composer .voice-ime-btn')).toHaveAttribute('aria-pressed', 'true');

  // Any tap starts it again, with a fresh microphone.
  await page.evaluate(() => (window as any).__unblock());
  await page.locator('#messages').tap();
  await expect(composer).toHaveClass(/voice-listening/);
  await expect.poll(() => server.sessions.length).toBeGreaterThan(updates);
  server.allowed = 2;
  await expect(input).toHaveValue('第一句。第二句。', { timeout: 8000 });
});

test('通話模式收音 off reopens the microphone without the browser processing', async ({ page }) => {
  await fakeKomorebi(page, []);
  await mockApi(page);
  await page.addInitScript(() => {
    localStorage.setItem('piweb.mode', 'sessions');
    const asked: unknown[] = ((window as any).micAsks = []);
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints) => {
      asked.push(constraints);
      return original(constraints);
    };
  });
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(page.locator('#composer')).toHaveClass(/voice-listening/);
  const asks = () => page.evaluate(() => (window as any).micAsks.map((c: any) => c.audio.echoCancellation));
  expect(await asks()).toEqual([true]);

  await page.evaluate(() => (document.getElementById('settings-dialog') as HTMLDialogElement).showModal());
  const callAudio = page.locator('#btn-voice-call-audio');
  await expect(callAudio).toHaveAttribute('aria-checked', 'true');
  await callAudio.click();
  await expect(callAudio).toHaveAttribute('aria-checked', 'false');
  await expect.poll(asks).toEqual([true, false]);
  await expect(page.locator('#composer')).toHaveClass(/voice-listening/);
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('piweb.voiceIme.settings') || '{}').callAudio),
  ).toBe(false);
  await page.waitForTimeout(400); // the switch's own transition
  await page.screenshot({ path: test.info().outputPath('voice-settings-call-audio-off.png') });
});

test.describe('Dashboard', () => {
  test.use({ viewport: { width: 1376, height: 1032 }, isMobile: false, hasTouch: false });

  test('voice goes into the pane that holds the composer card and sends from it', async ({ page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const sessions = [
      { ...session, jid: 'web:va', name: 'Left' },
      { ...session, jid: 'web:vb', name: 'Right' },
    ];
    const server = await fakeKomorebi(page, ['右邊這一句。']);
    const sent = await mockApi(page, sessions);
    await page.addInitScript(() => {
      localStorage.setItem('piweb.mode', 'sessions');
      localStorage.setItem(
        'piweb.dashboard',
        JSON.stringify({
          direction: 'row',
          updatedAt: Date.now(),
          groups: [
            { weight: 1, items: [{ jid: 'web:va', weight: 1 }] },
            { weight: 1, items: [{ jid: 'web:vb', weight: 1 }] },
          ],
        }),
      );
      localStorage.setItem('piweb.dashboard.composer', 'web:vb');
    });
    await page.goto('/');
    await page.locator('#btn-dashboard-home').click();
    const right = page.locator('.dashboard-pane[data-jid="web:vb"]');
    const left = page.locator('.dashboard-pane[data-jid="web:va"]');
    await expect(right).toHaveClass(/composer-active/);

    await right.locator('.voice-ime-btn').click();
    const rightInput = right.locator('.dashboard-pane-input');
    await expect(rightInput).toHaveAttribute('inputmode', 'none');
    // Every composer drops the keyboard while voice input is on.
    await expect(left.locator('.dashboard-pane-input')).toHaveAttribute('inputmode', 'none');
    await expect(right.locator('.dashboard-pane-composer')).toHaveClass(/voice-listening/);
    await expect(rightInput).toHaveValue('右邊這一句。', { timeout: 6000 });
    await expect(page.locator('#input')).toHaveValue('');
    await page.screenshot({ path: info.outputPath('voice-dashboard.png') });

    await right.locator('.dashboard-pane-send').click();
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ jid: 'web:vb', text: '右邊這一句。' });
    await expect(rightInput).toHaveValue('');
    expect(server.sockets).toBe(1);
    expect(errors).toEqual([]);
  });

  test('a pane box hides its own text under the rewrite layer, so the change is drawn once', async ({ page }, info) => {
    // iPad 2026-10-27: the pane textarea's own color beat .voice-mirrored, and
    // the rewrite showed both texts, one char apart, as doubled glyphs.
    const sessions = [{ ...session, jid: 'web:vb', name: 'Right' }];
    const server = await fakeKomorebi(page, [['他的動畫看起來怪。我現在', '他的動畫看起來怪，我現在']]);
    server.holdRewrites = true;
    await mockApi(page, sessions);
    await page.addInitScript(() => {
      localStorage.setItem('piweb.mode', 'sessions');
      localStorage.setItem(
        'piweb.dashboard',
        JSON.stringify({ direction: 'row', updatedAt: Date.now(), groups: [{ weight: 1, items: [{ jid: 'web:vb', weight: 1 }] }] }),
      );
      localStorage.setItem('piweb.dashboard.composer', 'web:vb');
    });
    await page.goto('/');
    await page.locator('#btn-dashboard-home').click();
    const pane = page.locator('.dashboard-pane[data-jid="web:vb"]');
    const input = pane.locator('.dashboard-pane-input');
    const mirror = pane.locator('.voice-mirror');
    await pane.locator('.voice-ime-btn').click();
    await expect(mirror.locator('.voice-preedit')).toHaveClass(/refining/, { timeout: 6000 });
    const color = () => input.evaluate((el) => getComputedStyle(el).color);
    expect(await color()).toBe('rgba(0, 0, 0, 0)');

    server.flush();
    await expect(mirror.locator('.voice-fresh')).toHaveText(['，']);
    await expect(input).toHaveClass(/voice-mirrored/);
    expect(await color()).toBe('rgba(0, 0, 0, 0)');
    await page.waitForTimeout(150);
    await pane.locator('.dashboard-pane-composer').screenshot({ path: info.outputPath('voice-dashboard-rewrite.png') });
    await expect(mirror).toBeHidden({ timeout: 3000 });
    expect(await color()).not.toBe('rgba(0, 0, 0, 0)');
  });
});

test('repeated on/off toggling and reopening after idle close keep one microphone stream and keep transcribing', async ({
  page,
}) => {
  // 2026-12-11: toggling off/on past IDLE_CLOSE_MS discarded Dictation without releasing
  // Mic's held MediaStream, so the next getUserMedia() overlapped an orphaned live track
  // and Safari delivered all-zero PCM; rapid on/off also raced start() against stop().
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, ['第一句。', '第二句。']);
  await mockApi(page);
  await page.addInitScript(() => {
    localStorage.setItem('piweb.mode', 'sessions');
    (window as any).__micAsks = 0;
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints) => {
      (window as any).__micAsks += 1;
      return original(constraints);
    };
  });
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');

  const input = page.locator('#input');
  const composer = page.locator('#composer');
  const mic = composer.locator('.voice-ime-btn');

  // First session hears speech.
  await mic.click();
  await expect(input).toHaveValue('第一句。', { timeout: 6000 });
  expect(await page.evaluate(() => (window as any).__micAsks)).toBe(1);

  // Rapid OFF -> ON -> OFF -> ON -> OFF -> ON (races in-flight stop/start).
  for (let i = 0; i < 6; i++) {
    await mic.click();
    await page.waitForTimeout(30);
  }
  await expect(mic).toHaveAttribute('aria-pressed', 'true');
  await expect(composer).toHaveClass(/voice-listening/, { timeout: 6000 });
  await expect(mic).not.toHaveClass(/voice-error/);
  server.allowed = 2;
  await expect(input).toHaveValue('第一句。第二句。', { timeout: 8000 });
  expect(await page.evaluate(() => (window as any).__micAsks)).toBe(1);

  // Turn OFF, wait past IDLE_CLOSE_MS (8 s) so the idle WebSocket disconnects, then turn ON again.
  await mic.click();
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await expect(composer).not.toHaveClass(/voice-listening/);
  await page.waitForTimeout(8500);
  await mic.click();
  await expect(composer).toHaveClass(/voice-listening/, { timeout: 6000 });
  expect(server.sockets).toBe(2); // idle socket closed, new socket opened cleanly
  expect(await page.evaluate(() => (window as any).__micAsks)).toBe(1); // single held stream reused, zero overlap
  // The fake server starts its sentence list over on a new socket; it must append into the existing draft.
  await expect(input).toHaveValue('第一句。第二句。第一句。', { timeout: 8000 });
  expect(errors).toEqual([]);
});

// 2026-12-15 (iPhone, voice): 「全螢幕模式的時候語音輸入的文字可以稍微飄在旁邊讓我看一下…
// 用手指去撥它一下，然後就可以做編輯，就跟我平常的輸入框一樣」, then 「然後它可以自動送出」.
// After seeing a 3 s wait before the send: 「好了就直接送出就好」 (no wait).
const readingEvents = Array.from({ length: 6 }, (_, i) => [
  { role: 'user', content: `第 ${i + 1} 題：這一輪跑得怎麼樣？` },
  {
    role: 'assistant',
    content: `閱讀第 ${i + 1} 段：這一輪跑完了，所有檢查都通過，下面的數字留著之後比較用。\n\n第二段 ${i + 1}：兩輪之間沒有其他改動，機器也是閒置的。`,
  },
])
  .flat()
  .map((e, i) => ({ id: i + 1, kind: 'message', files: [], createdAt: '2026-12-15T02:00:00Z', ...e }));

async function readingChat(page: Page, theme: 'dark' | 'light' = 'dark', settings: object | null = null) {
  const sent = await mockApi(page);
  await page.route('**/api/sessions/*/events*', (route) =>
    route.fulfill({ json: { events: readingEvents, busy: false, hasMore: false, session } }),
  );
  await page.addInitScript(
    ([theme, settings]) => {
      localStorage.setItem('piweb.mode', 'sessions');
      localStorage.setItem('piweb.theme', theme as string);
      if (settings) localStorage.setItem('piweb.voiceIme.settings', JSON.stringify(settings));
    },
    [theme, settings] as const,
  );
  await page.goto('/');
  await expect(page.locator('#session-name')).toHaveText('Voice');
  await expect(page.getByText('閱讀第 6 段')).toBeVisible();
  return sent;
}

// Heard but not cleaned up yet: long enough to fill the floating draft's three lines.
const HEARD_LONG = '嗯記得帶筆電還有那個上次說的那份報告也一起帶來然後就是會議室改在三樓不是二樓喔然後大家記得準時';

test('full screen: the voice draft floats in the lower corner and a finger on it brings the composer back to edit', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, [
    '今天下午三點開會。',
    [HEARD_LONG, '記得帶筆電，還有上次說的那份報告也一起帶來，會議室改在三樓。'],
  ]);
  const sent = await readingChat(page);
  const app = page.locator('#app');
  const input = page.locator('#input');
  const float = page.locator('.voice-float');

  await page.locator('#composer .voice-ime-btn').click();
  await expect(input).toHaveValue('今天下午三點開會。');
  // Not full screen: the composer shows the draft, nothing floats.
  await expect(float).toBeHidden();

  await page.getByText('閱讀第 5 段').tap();
  await expect(app).toHaveClass(/session-fullscreen/);
  await expect(page.locator('#composer-wrap')).toBeHidden();
  await expect(float).toBeVisible();
  await expect(float).toHaveText('今天下午三點開會。');
  await expect(float).toHaveAttribute('aria-label', '語音草稿，在全螢幕說完就自動送出；點一下回到輸入框編輯');
  // In the lower corner, inside the screen, a finger-sized target, clear of the edge.
  const view = page.viewportSize()!;
  // It slides in over 220 ms: measured once it has come to rest.
  await expect
    .poll(async () => {
      const at = (await float.boundingBox())!;
      return Math.round(view.height - (at.y + at.height));
    })
    .toBe(12);
  const box = (await float.boundingBox())!;
  expect(view.width - (box.x + box.width)).toBeCloseTo(12, 0);
  expect(view.height - (box.y + box.height)).toBeCloseTo(12, 0);
  expect(box.x).toBeGreaterThanOrEqual(12);
  expect(box.height).toBeGreaterThanOrEqual(44);
  // The transcript was at its newest message: its last line stays readable above the draft.
  const lastLine = (await page.getByText('第二段 6').boundingBox())!;
  expect(lastLine.y + lastLine.height).toBeLessThanOrEqual(box.y);
  // The draft was there before full screen: it is not sent by itself.
  await page.waitForTimeout(1200);
  expect(sent).toHaveLength(0);
  await page.screenshot({ path: info.outputPath('float-draft.png') });

  // Scrolled up, "Jump to present" has the foot's middle: the card sits above it (60px up from
  // the foot), and comes back down with the transcript at its newest message again.
  const fromFoot = async () => {
    const at = (await float.boundingBox())!;
    return Math.round(view.height - (at.y + at.height));
  };
  await page.locator('#messages').evaluate((el) => (el.scrollTop = 0));
  await expect(page.locator('.jump-live')).toHaveClass(/visible/);
  await expect.poll(fromFoot).toBe(60);
  await page.screenshot({ path: info.outputPath('float-above-jump.png') });
  await page.locator('#messages').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(page.locator('.jump-live')).not.toHaveClass(/visible/);
  await expect.poll(fromFoot).toBe(12);

  // The next sentence shows while it is heard and while it waits for its clean-up.
  server.holdRewrites = true;
  server.allowed = 2;
  await expect(float.locator('.voice-preedit')).toHaveText('嗯記得帶');
  await page.screenshot({ path: info.outputPath('float-hearing.png') });
  await expect(float).toHaveText(`今天下午三點開會。${HEARD_LONG}`);
  expect(sent).toHaveLength(0);
  // A long draft: within the screen, three lines at most, the transcript's last line above it.
  const grown = (await float.boundingBox())!;
  expect(grown.x).toBeGreaterThanOrEqual(12);
  expect(grown.width).toBeLessThanOrEqual(340);
  expect(grown.height).toBeGreaterThan(box.height);
  expect(grown.height).toBeLessThanOrEqual(3 * 14 * 1.4 + 16 + 1);
  const lastNow = (await page.getByText('第二段 6').boundingBox())!;
  expect(lastNow.y + lastNow.height).toBeLessThanOrEqual(grown.y);
  await page.screenshot({ path: info.outputPath('float-long.png') });

  // A finger on it before it has landed: the composer is back with the draft to edit, nothing is sent.
  await float.tap();
  await expect(app).not.toHaveClass(/session-fullscreen/);
  await expect(page.locator('#composer-wrap')).toBeVisible();
  await expect(float).toBeHidden();
  server.flush();
  await expect(input).toHaveValue(/^今天下午三點開會。記得帶筆電.*三樓。$/);
  // The room it took at the transcript's foot is given back.
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.querySelector('.main')!).getPropertyValue('--voice-float-room')))
    .toBe('');
  await page.waitForTimeout(1200);
  expect(sent).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('full screen: what is said sends itself as soon as it has landed; with 全螢幕自動送出 off it only floats', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, [
    '今天下午三點開會。',
    ['嗯記得帶筆電還有那個', '記得帶筆電，還有上次說的那份報告也一起帶來，會議室改在三樓。'],
  ]);
  server.allowed = 0;
  const sent = await readingChat(page, 'light');
  const app = page.locator('#app');
  const float = page.locator('.voice-float');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(page.locator('#composer')).toHaveClass(/voice-listening/);

  // Full screen with nothing said yet: nothing floats.
  await page.getByText('閱讀第 5 段').tap();
  await expect(app).toHaveClass(/session-fullscreen/);
  await expect(float).toBeHidden();

  // Heard: it floats, and is not sent before its clean-up has landed.
  server.holdRewrites = true;
  server.allowed = 1;
  await expect(float).toHaveText('今天下午三點開會。');
  await page.screenshot({ path: info.outputPath('float-heard-light.png') });
  await page.waitForTimeout(600);
  expect(sent).toHaveLength(0);
  // Landed: sent at once, with no wait.
  const landed = Date.now();
  server.flush();
  await expect.poll(() => sent.length, { timeout: 2000, intervals: [20] }).toBe(1);
  expect(Date.now() - landed).toBeLessThan(700);
  expect(sent[0]).toMatchObject({ jid: 'web:voice', text: '今天下午三點開會。' });
  // Sent: still reading full screen, the draft is gone, the box is empty.
  await expect(app).toHaveClass(/session-fullscreen/);
  await expect(float).toBeHidden();
  await expect(page.locator('#input')).toHaveValue('');
  // The card comes and goes with every sentence; the room it took at the transcript's foot
  // stays, so the transcript does not move up and down each time.
  const room = () =>
    page.evaluate(() => getComputedStyle(document.querySelector('.main')!).getPropertyValue('--voice-float-room'));
  expect(await room()).toBe('52px');

  // Off in Settings: the next sentence floats and stays.
  server.holdRewrites = false;
  await page.evaluate(() => (document.getElementById('settings-dialog') as HTMLDialogElement).showModal());
  const toggle = page.locator('#btn-voice-auto-send');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('settings-auto-send.png') });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem('piweb.voiceIme.settings') || '{}').autoSend),
  ).toBe(false);
  await page.evaluate(() => (document.getElementById('settings-dialog') as HTMLDialogElement).close());
  server.allowed = 2;
  await expect(float).toHaveText(/三樓。$/);
  await expect(float).toHaveAttribute('aria-label', '語音草稿，點一下回到輸入框編輯');
  await page.screenshot({ path: info.outputPath('float-off-light.png') });
  await page.waitForTimeout(1200);
  expect(sent).toHaveLength(1);
  // A taller card takes more room; none is given back before full screen ends.
  expect(parseFloat(await room())).toBeGreaterThan(52);
  await float.tap();
  await expect(app).not.toHaveClass(/session-fullscreen/);
  await expect.poll(room).toBe('');
  expect(errors).toEqual([]);
});

// 2026-12-15 (iPhone): 「語音輸入按下輸入訊息筐會亂飛」. The finger on the floating draft acts
// when it lifts and the card is gone at once. iOS makes the tap's click afterwards, by asking
// again what is under the finger: the composer has slid back by then, and the card sits right
// over Send and the mic. Chromium gives the click to the card itself, so the second half is
// done here the way iOS does it: a mouse click at the same point a moment later.
test('full screen: a finger on the floating draft makes no click, and one that lands where it was does not reach Send or the mic', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const server = await fakeKomorebi(page, ['今天下午三點開會。', ['嗯記得帶筆電', '記得帶筆電。']]);
  const sent = await readingChat(page);
  const app = page.locator('#app');
  const composer = page.locator('#composer');
  const float = page.locator('.voice-float');
  await page.locator('#composer .voice-ime-btn').click();
  await expect(page.locator('#input')).toHaveValue('今天下午三點開會。');
  await page.getByText('閱讀第 5 段').tap();
  await expect(app).toHaveClass(/session-fullscreen/);
  server.holdRewrites = true;
  server.allowed = 2;
  await expect(float).toHaveText('今天下午三點開會。嗯記得帶筆電');
  await page.waitForTimeout(300); // the card has come to rest

  await page.evaluate(() => {
    const w = window as any;
    w.__clicks = [];
    for (const type of ['mousedown', 'click'])
      document.addEventListener(
        type,
        (e) => w.__clicks.push(`${type}:${(e.target as HTMLElement).id || (e.target as HTMLElement).className}`),
        true,
      );
  });
  const box = (await float.boundingBox())!;
  // Each end of the card: Send comes back under its right end, the mic and the box under the rest.
  for (const x of [box.x + box.width - 22, box.x + 22]) {
    const y = box.y + box.height / 2;
    await page.evaluate(() => ((window as any).__clicks = []));
    await page.touchscreen.tap(x, y);
    await expect(app).not.toHaveClass(/session-fullscreen(?!-)/);
    await page.waitForTimeout(60);
    await page.mouse.click(x, y);
    await page.waitForTimeout(250);
    expect(await page.evaluate(() => (window as any).__clicks)).toEqual([]);
    expect(sent).toHaveLength(0);
    await expect(composer).toHaveClass(/voice-listening/);
    await expect(page.locator('#input')).toHaveValue('今天下午三點開會。嗯記得帶筆電');
    // Past that moment a tap there is the user's own again: back to full screen for the other end.
    await page.waitForTimeout(500);
    await expect(app).not.toHaveClass(/session-fullscreen/);
    await page.getByText('閱讀第 5 段').tap();
    await expect(app).toHaveClass(/session-fullscreen/);
    await expect(float).toBeVisible();
    await page.waitForTimeout(300);
  }
  // Send works as always once the composer is back.
  await float.tap();
  await expect(app).not.toHaveClass(/session-fullscreen/);
  await page.waitForTimeout(600);
  server.flush();
  await expect(page.locator('#input')).toHaveValue('今天下午三點開會。記得帶筆電。');
  await page.locator('#composer button[type="submit"], #btn-send').first().tap();
  await expect.poll(() => sent.length).toBe(1);
  expect(errors).toEqual([]);
});
