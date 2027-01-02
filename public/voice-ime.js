/**
 * Komorebi voice input for the composers (main chat and Dashboard panes).
 *
 * One mic button per composer turns voice input on for the whole app; it stays
 * on until the button turns it off again, across sends and reloads. While on:
 * - what is said streams into the visible composer (the draft so far plus the
 *   sentence being spoken), and the clean-up model rewrites the whole draft
 *   after each sentence, as in the Komorebi IME;
 * - the composers ask for no on-screen keyboard (`inputmode="none"`);
 * - the composer glows with the microphone level: a box-shadow, so it takes no
 *   space;
 * - the clean-up shows, as in the Komorebi IME page: a sentence still being
 *   heard is grey and underlined (a caret while it is spoken, breathing while
 *   it waits for the rewrite), and when the rewritten draft lands, the
 *   characters the clean-up put in are highlighted and fade out. A textarea
 *   cannot style parts of its text, so while there is something to show the
 *   same text is drawn in a layer over it (`.voice-mirror`) and the box's own
 *   text goes transparent, keeping its caret.
 * Send waits for the last sentence (take()) and sends the cleaned-up text.
 *
 * A dropped connection (Komorebi restarting, the network going) does not stop
 * voice input: the microphone keeps going and the SDK connects again by itself
 * (Dictation's reconnect), the box saying 語音重新連線中… meanwhile. A
 * microphone the browser paused (stall below: iOS Safari in the background)
 * is revived when the page is back, 麥克風恢復中… meanwhile; only when the
 * browser will not reopen it without one does it wait for a tap.
 *
 * The placeholder says what is happening, including the services behind it:
 * Komorebi checks its speech recognizer and clean-up model when a session
 * starts, starts the ones that are down and says so (`komorebi.backends`),
 * so the box reads 語音服務啟動中… instead of taking speech into nothing.
 *
 * A finger stroked sideways across the box's text circles those words (as on
 * the Komorebi IME page, in the quote selection's bubble): the next sentence
 * spoken replaces them, or 刪除 takes them out. Up and down still scrolls.
 *
 * The SDK is the third_party/komorebi-voice submodule, copied to
 * public/komorebi/ by `npm run build:client`, and loaded on first use.
 */

import { createSelectionBubble } from './selection-bubble.js';

const MODE_KEY = 'piweb.voiceIme';
const SETTINGS_KEY = 'piweb.voiceIme.settings';
// Which set of defaults a saved copy was written under: 2 = Gemma 4 E2B cleans
// up (2026-12-15). Copies without it were written while LFM3 was the default.
const SETTINGS_DEFAULTS = 2;
// Send waits this long for the sentence just spoken and its clean-up; what
// is not back by then goes as heard. The clean-up model can be slow when the
// host is busy (13s for a sentence on 2026-10-26 with the CPU saturated), and a
// send must not wait on it.
const TAKE_TIMEOUT_MS = 1200;
const IDLE_CLOSE_MS = 8000;
// The microphone sends a chunk every ~100ms, silent or not. None for this long
// while listening means the browser stopped it under us: iOS pauses a page's
// audio for the photo picker, a screen recording or another app, and the page
// still read as listening, so no tap could start it again (iPad, 2026-10-27:
// two minutes of nothing after attaching a video, until the mic was toggled).
// A muted track still sends (silence), so the SDK's micLive is checked too.
// While the page is hidden nothing is done; once it is visible the SDK revives
// the mic (2026-11-01: "iOS 上 safari 放著不管切其他的視窗就會" fail).
const STALL_MS = 3000;
// Back on the page, a mic silent for this long is revived at once, without
// waiting for the next stall check.
const RETURN_STALL_MS = 1000;
// A new session says whether its services are up (komorebi.backends) right
// after the microphone opens; until then the box still says it is opening. A
// server without that event reads as ready after this long.
const CHECK_WAIT_MS = 1500;
// The highlight on what the clean-up changed fades over 1.2s (app.css), then goes.
const FRESH_MS = 1400;
// Character diffs beyond this many cells highlight the whole changed middle.
const DIFF_CELLS = 250_000;
// What the layer over the box copies from it, so the text lands on the same pixels.
const MIRROR_STYLE = [
  'boxSizing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing',
  'wordSpacing', 'textIndent', 'textTransform', 'tabSize', 'direction',
];

export const DEFAULT_VOICE_SETTINGS = Object.freeze({
  url: 'wss://komorebi.crayfish-monitor.ts.net/v1/realtime',
  // Clean the draft up after each sentence; off, sentences go in as heard
  // (the SDK's refine: false, the Komorebi IME page's 整理全文 switch).
  tidy: true,
  // The browser's echo cancellation, noise suppression and gain control
  // (getUserMedia). On an iPhone they record like a phone call; off, the mic
  // records as is and Komorebi's own denoiser does the cleaning.
  callAudio: true,
  // Full-screen reading hides the composer: the draft floats over the
  // transcript (voice-float.js) and, a few seconds after the last sentence,
  // sends itself. Off, it only floats.
  autoSend: true,
  // Clean-up model choice: a Komorebi server backend id (e.g. 'cpu-e2b', 'qwen4-35b',
  // 'cpu-lfm', 'npu-lfm', 'npu-e2b', 'gpu'), 'openai' (custom OpenAI-compatible API),
  // or 'anthropic' (Claude API). Gemma 4 E2B on the CPU since 2026-12-15
  // (「整理操作功能改用 Gemma 4」); until then LFM3 2B (`cpu-lfm`).
  refineBackend: 'cpu-e2b',
  refineUrl: '',
  refineModel: '',
  refineKey: '',
});

const REFINE_BACKEND_LABELS = Object.freeze({
  'cpu-e2b': 'Gemma 4 E2B（CPU，預設）',
  'qwen4-35b': 'Qwen4 35B（GPU）',
  'cpu-lfm': 'LFM3 2B（CPU）',
  'npu-lfm': 'LFM3 2B（NPU）',
  'npu-e2b': 'Gemma 4 E2B（NPU）',
  gpu: 'Gemma 4 E2B（GPU）',
});

const FALLBACK_HOST_BACKENDS = Object.freeze([
  { id: 'cpu-e2b', model: 'gemma-4-e2b-cpu' },
  { id: 'qwen4-35b', model: 'qwen4-35b-a3b' },
  { id: 'cpu-lfm', model: 'lfm3-vl-2b-cpu' },
  { id: 'npu-lfm', model: 'lfm3-vl-2b-npu' },
  { id: 'npu-e2b', model: 'gemma-4-e2b-int8-npu' },
  { id: 'gpu', model: 'gemma-4-e2b-qat-q4-mtp' },
]);

/** Convert a Komorebi WebSocket endpoint (wss://host/v1/realtime) to its GET /v1/models URL. */
export function komorebiModelsUrl(wsUrl = DEFAULT_VOICE_SETTINGS.url) {
  try {
    const parsed = new URL(wsUrl || DEFAULT_VOICE_SETTINGS.url);
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol;
    parsed.pathname = '/v1/models';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Dropdown options for Settings → 語音輸入 → 整理模型. Deduplicates Komorebi's short
 * aliases (`npu`/`cpu` when `npu-e2b`/`cpu-e2b` exist), puts the default `cpu-e2b` first,
 * keeps any custom server-side backends from KOMOREBI_REFINE_CONFIG, and appends external APIs.
 */
export function refineBackendOptions(serverBackends = null) {
  const list = Array.isArray(serverBackends) && serverBackends.length ? serverBackends : FALLBACK_HOST_BACKENDS;
  const ids = new Set(list.map((item) => item?.id).filter((id) => typeof id === 'string' && id));
  const seen = new Set();
  const host = [];
  for (const item of list) {
    const id = item?.id;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    if (id === 'npu' && ids.has('npu-e2b')) continue;
    if (id === 'cpu' && ids.has('cpu-e2b')) continue;
    seen.add(id);
    const label = REFINE_BACKEND_LABELS[id] || (item.model ? `${id}（${item.model}）` : id);
    host.push({ value: id, label, group: 'host' });
  }
  // Keep the default first, then server-configured models (e.g. qwen4-35b), then the rest.
  const rank = (id) => {
    if (id === DEFAULT_VOICE_SETTINGS.refineBackend) return 0;
    if (id === 'qwen4-35b') return 1;
    if (!(id in REFINE_BACKEND_LABELS)) return 2;
    return 3;
  };
  host.sort((a, b) => rank(a.value) - rank(b.value));
  return [
    ...host,
    { value: 'openai', label: '自訂 OpenAI 相容 API…', group: 'external' },
    { value: 'anthropic', label: 'Anthropic API（Claude）…', group: 'external' },
  ];
}

const MIC_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>';
// While listening the mic shows what it hears instead (`.voice-live`).
const METER = '<span class="voice-meter" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>';

export function readVoiceSettings(storage = globalThis.localStorage) {
  try {
    const saved = JSON.parse(storage.getItem(SETTINGS_KEY) || '{}');
    const settings = { ...DEFAULT_VOICE_SETTINGS };
    for (const key of Object.keys(settings)) {
      if (typeof settings[key] === 'boolean') {
        if (typeof saved[key] === 'boolean') settings[key] = saved[key];
      } else if (typeof saved[key] === 'string') settings[key] = saved[key].trim();
    }
    // Migrate browsers that saved a custom OpenAI URL before refineBackend existed.
    if (!saved?.refineBackend && settings.refineUrl) settings.refineBackend = 'openai';
    // A browser that saved any voice setting while LFM3 was the default has
    // `cpu-lfm` stored without having picked it: it follows the default to
    // Gemma 4. Picking LFM3 after that is a choice, and is kept (`defaults`).
    if (saved?.defaults !== SETTINGS_DEFAULTS && settings.refineBackend === 'cpu-lfm')
      settings.refineBackend = DEFAULT_VOICE_SETTINGS.refineBackend;
    if (!settings.refineBackend) settings.refineBackend = DEFAULT_VOICE_SETTINGS.refineBackend;
    return settings;
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
}

export function saveVoiceSettings(settings, storage = globalThis.localStorage) {
  try {
    storage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, defaults: SETTINGS_DEFAULTS }));
  } catch {
    // Not persisted; this page keeps using them.
  }
}

/**
 * The Dictation model and refine options for these settings. Finished sentences are
 * recognized by Qwen3-ASR-1.7B-zh-TW (the Taiwan Mandarin and code-switching fine-tune,
 * Q5_K_M via transcribe.cpp on pure CPU, 0 VRAM; `komorebi-qwen3tw*`), the words shown
 * while speaking by Cohere Transcribe 2. The clean-up model can be any Komorebi
 * server backend (default `cpu-e2b`, e.g. `qwen4-35b`, `cpu-lfm`, `npu-lfm`, `npu-e2b`,
 * `gpu`), a custom OpenAI-compatible API, or Anthropic's Claude API.
 */
export function dictationOptions(settings) {
  // LFM3 on the CPU has its own model id; every other backend goes by name.
  const hostModel = (id) => (id === 'cpu-lfm' ? 'komorebi-qwen3tw-cpu-lfm' : 'komorebi-qwen3tw');
  // An external API with a field still missing cleans up with the default model.
  const fallback = DEFAULT_VOICE_SETTINGS.refineBackend;
  const url = settings.url || DEFAULT_VOICE_SETTINGS.url;
  const processing = settings.callAudio !== false;
  const backend = settings.refineBackend || (settings.refineUrl ? 'openai' : DEFAULT_VOICE_SETTINGS.refineBackend);
  if (settings.tidy === false) {
    return {
      url,
      processing,
      model: hostModel(backend),
      refine: false,
    };
  }
  if (backend === 'openai') {
    const baseUrl =
      settings.refineUrl || (settings.refineModel && settings.refineKey ? 'https://api.openai.com/v1' : '');
    if (baseUrl) {
      return {
        url,
        processing,
        model: 'komorebi-qwen3tw',
        refine: {
          provider: 'openai',
          base_url: baseUrl,
          model: settings.refineModel || 'default',
          ...(settings.refineKey ? { api_key: settings.refineKey } : {}),
        },
      };
    }
    return { url, processing, model: hostModel(fallback), refine: fallback };
  }
  if (backend === 'anthropic') {
    if (settings.refineModel && settings.refineKey) {
      return {
        url,
        processing,
        model: 'komorebi-qwen3tw',
        refine: {
          provider: 'anthropic',
          ...(settings.refineUrl ? { base_url: settings.refineUrl } : {}),
          model: settings.refineModel,
          api_key: settings.refineKey,
        },
      };
    }
    return { url, processing, model: hostModel(fallback), refine: fallback };
  }
  return {
    url,
    processing,
    model: hostModel(backend),
    refine: backend,
  };
}

/**
 * The box shows `text + live`; what the user typed is that minus the live tail
 * (the sentence still being heard, which the server will fold in itself).
 */
export function typedText(value, live) {
  return live && value.endsWith(live) ? value.slice(0, -live.length) : value;
}

/**
 * Someone else wrote the box since we last did (a send restoring its draft, an
 * autocomplete pick). Keep their text, and keep a sentence the server only
 * appended; a rewrite of text that is no longer there is dropped.
 */
export function mergeOutsideEdit(boxText, previousText, nextText) {
  return nextText.startsWith(previousText) ? boxText + nextText.slice(previousText.length) : boxText;
}

/**
 * How `before` became `after`, as [op, text] runs: '=' kept, '+' put in, '-'
 * taken out. Common prefix and suffix first, then a character LCS over the
 * middle (or the whole middle replaced, when it is too large to diff).
 */
export function diffRuns(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  const a = before.slice(start, before.length - end);
  const b = after.slice(start, after.length - end);
  const runs = [];
  const push = (op, text) => {
    if (!text) return;
    const last = runs.at(-1);
    if (last?.[0] === op) last[1] += text;
    else runs.push([op, text]);
  };
  push('=', before.slice(0, start));
  if (a.length * b.length > DIFF_CELLS) {
    push('-', a);
    push('+', b);
  } else {
    const n = a.length;
    const m = b.length;
    const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        push('=', a[i]);
        i++;
        j++;
      } else if (j >= m || (i < n && table[i + 1][j] >= table[i][j + 1])) {
        push('-', a[i++]);
      } else {
        push('+', b[j++]);
      }
    }
  }
  push('=', before.slice(before.length - end));
  return runs;
}

/** The [start, end) ranges of `after` that are not in `before`. */
export function freshRanges(before, after) {
  const ranges = [];
  let at = 0;
  for (const [op, text] of diffRuns(before, after)) {
    if (op === '-') continue;
    if (op === '+') ranges.push([at, at + text.length]);
    at += text.length;
  }
  return ranges;
}

/**
 * What the box's placeholder and the mic button's title say. `service` is the
 * session's last `komorebi.backends` event: whether the speech recognizer
 * (role asr) and clean-up model (role refine) are up, or being started.
 */
export function voiceStatus({ error = '', connecting = false, listening = false, reconnecting = false, reviving = false, service = null } = {}) {
  const asr = service?.backends?.find((b) => b.role === 'asr');
  const refine = service?.backends?.find((b) => b.role === 'refine');
  const why = (b) => (b.reason ? `（${b.reason}）` : '');
  if (error) return { placeholder: `語音輸入：${error}`, title: `語音輸入：${error}（點一下重試，再點一下關閉）`, failed: true };
  if (listening && reviving) {
    return { placeholder: '麥克風恢復中…', title: '麥克風被系統暫停，正在自動恢復（點一下關閉）', failed: false };
  }
  if (listening && reconnecting) {
    // Still listening: what is said meanwhile goes in once it is back.
    return { placeholder: '語音重新連線中…', title: '語音輸入連線中斷，正在自動重新連線，說的話接上後會出現（點一下關閉）', failed: false };
  }
  if (connecting) return { placeholder: '語音輸入開啟中…', title: '語音輸入開啟中（點一下關閉）', failed: false };
  if (!listening) return { placeholder: '點一下畫面開始收音…', title: '語音輸入（點畫面任何地方開始收音）', failed: false };
  // The placeholder stays on one line and a phone shows about 11 characters of
  // it, so what matters comes first; the title has the rest.
  if (asr?.state === 'unavailable') {
    const text = `語音辨識無法啟動${why(asr)}`;
    return { placeholder: text, title: `${text}（點一下關閉）`, failed: true };
  }
  if (asr?.state === 'starting') {
    // Komorebi holds what is said meanwhile and transcribes it once it is up.
    return { placeholder: '語音服務啟動中…', title: '語音服務啟動中，說的話會在啟動後出現（點一下關閉）', failed: false };
  }
  if (refine?.state === 'starting') {
    return { placeholder: '可說話，整理模型啟動中', title: '整理模型啟動中，先照原句輸入（點一下關閉）', failed: false };
  }
  if (refine?.state === 'unavailable') {
    // Said in the box and on the mic (`warn`), not only in the title, which a
    // phone never shows: on 2026-11-03 every sentence went in as heard for half
    // an hour while the box read 說話即可輸入….
    return {
      placeholder: '整理沒開，照原句輸入',
      title: `語音輸入中：整理模型無法啟動${why(refine)}，照原句輸入（點一下關閉）`,
      failed: false,
      warn: true,
    };
  }
  return { placeholder: '說話即可輸入…', title: '語音輸入中（點一下關閉）', failed: false };
}

/**
 * Microphone RMS (0–1) → level (0–1) for the ring and the meter, on a dB
 * scale from −58 dBFS (a quiet room stays at 0) to −32 dBFS. The iPhone with
 * call processing records speech quietly: in a Komorebi capture (2026-10-31)
 * 100 ms readings were 0.0031 median and 0.0065 at the 90th percentile while
 * speaking, 0.0006 in the pauses. The old linear map started at 0.012, so the
 * ring never moved for that speech.
 */
export function glowLevel(rms) {
  if (!(rms > 0)) return 0;
  return Math.max(0, Math.min(1, (20 * Math.log10(rms) + 58) / 26));
}

/** Bar heights (0.17–1) for the last three levels, newest in the middle. */
export function meterBars([l0 = 0, l1 = 0, l2 = 0] = []) {
  return [l2 * 0.6, l1 * 0.85, l0, l1 * 0.85, l2 * 0.6].map((l) => 0.17 + 0.83 * l);
}

export function createVoiceIme({
  resolveTarget,
  storage = globalThis.localStorage,
  loadSdk = () => import('./komorebi/index.js'),
  doc = globalThis.document,
} = {}) {
  const composers = new Map(); // textarea → { frame, button, mirror, onRender, placeholder }
  const stages = new Map(); // item_id → 'listening' | 'refining'
  // Sentences still being rewritten when the user typed: their rewrite was made
  // from the draft before the typing, so when it lands the typed text wins.
  const staleItems = new Set();
  // Sentences already sent as heard because their clean-up was late: their
  // events no longer belong to the box, and their rewrite is of a sent draft.
  const sentItems = new Set();
  let keepTyped = false;
  let fresh = { text: '', runs: [], timer: 0 }; // how the last rewrite changed the text, while it shows
  let on = false;
  let dictation = null;
  let target = null;
  let shown = { text: '', live: '', value: '' }; // what render() last wrote into target
  let starting = null;
  let stopping = null;
  let opId = 0; // monotonic toggle/reconfigure generation; cancels stale in-flight starts
  let service = null; // the session's last komorebi.backends: its recognizer and clean-up model
  let checkTimer = 0; // listening, waiting for the new session's first komorebi.backends
  let reconnecting = false; // listening, the SDK connecting again after a drop
  let reviving = false; // listening, the SDK getting a paused microphone going again
  let error = '';
  let retried = false; // the tap after an error retried; the next one turns voice off
  let closeTimer = 0;
  let armed = false;
  let disarmGesture = () => {};
  let heardAt = 0; // the last microphone chunk (its level), while listening
  let levels = [0, 0, 0]; // the last three, newest first, for the meter
  let stallTimer = 0;
  // The lasso over the box's text: { start, end, text, item } in shown.text;
  // `item` is the sentence that is replacing it.
  let lasso = null;
  let stroke = null; // a finger on the box that may become a lasso
  let measuring = false; // the layer drawn only to find a character under a finger
  let lassoUi = null; // the bubble and the 刪除/取消 pill, made on first use
  const segmenter = globalThis.Intl?.Segmenter ? new Intl.Segmenter('zh-Hant', { granularity: 'word' }) : null;

  try {
    on = storage.getItem(MODE_KEY) === 'on';
  } catch {
    on = false;
  }

  // Who else shows the draft (voice-float.js): told after every change.
  const watchers = new Set();
  const snapshot = () => ({
    on,
    listening: Boolean(dictation?.listening),
    target,
    text: shown.text,
    live: shown.live,
    // A sentence being heard or waiting for its clean-up.
    busy: Boolean(dictation?.busy),
  });
  function notify() {
    if (!watchers.size) return;
    const state = snapshot();
    for (const watcher of watchers) watcher(state);
  }

  function persist() {
    try {
      storage.setItem(MODE_KEY, on ? 'on' : 'off');
    } catch {
      // In-memory only.
    }
  }

  function setLevel(rms) {
    heardAt = Date.now();
    const entry = target && composers.get(target);
    if (!entry) return;
    const level = glowLevel(rms);
    levels = [level, levels[0], levels[1]];
    entry.frame.style.setProperty('--voice-level', level.toFixed(3));
    meterBars(levels).forEach((h, i) => entry.bars[i]?.style.setProperty('--h', h.toFixed(3)));
    // Dots and a ring that breathe while nothing is heard: the mic is open, just quiet.
    const quiet = !levels[0] && !levels[1];
    entry.button.classList.toggle('voice-quiet', quiet);
    entry.frame.classList.toggle('voice-quiet', quiet);
  }

  function sync() {
    const listening = Boolean(dictation?.listening);
    // Opening until start() is done and, on a new session, until it has said
    // whether its services are up (or CHECK_WAIT_MS passed).
    const connecting = Boolean(starting || checkTimer);
    const state = voiceStatus({ error, connecting, listening, reconnecting, reviving, service });
    for (const [textarea, entry] of composers) {
      const mine = textarea === target;
      entry.button.setAttribute('aria-pressed', String(on));
      entry.button.classList.toggle('voice-on', on);
      entry.button.classList.toggle('voice-error', on && state.failed);
      entry.button.classList.toggle('voice-warn', on && mine && Boolean(state.warn));
      entry.button.title = on ? state.title : '語音輸入';
      entry.button.setAttribute('aria-label', on ? '關閉語音輸入' : '開啟語音輸入');
      // No on-screen keyboard while voice input is on; the box still takes a
      // hardware keyboard, paste and the caret.
      if (on) textarea.setAttribute('inputmode', 'none');
      else textarea.removeAttribute('inputmode');
      // The box says what voice input is doing; its own placeholder (which the
      // Dashboard rewrites for renames and BTW) comes back afterwards.
      const status = on && mine ? state.placeholder : null;
      const before = textarea.placeholder;
      if (status) {
        if (!entry.overridden) entry.placeholder = textarea.placeholder;
        entry.overridden = true;
        textarea.placeholder = status;
      } else if (entry.overridden) {
        entry.overridden = false;
        textarea.placeholder = entry.placeholder;
      }
      // An empty box is as tall as its placeholder: measure it again, or the
      // height a long status gave it stays after the status goes.
      if (textarea.placeholder !== before && !textarea.value) entry.onRender?.(textarea);
      entry.frame.classList.toggle('voice-listening', on && mine && listening);
      entry.frame.classList.toggle('voice-hearing', on && mine && listening && Boolean(shown.live));
      const live = on && mine && listening && !state.failed;
      entry.button.classList.toggle('voice-live', live);
      if (!(on && mine && listening)) entry.frame.style.removeProperty('--voice-level');
      if (!live) {
        entry.button.classList.add('voice-quiet');
        entry.frame.classList.remove('voice-quiet');
        for (const bar of entry.bars) bar.style.removeProperty('--h');
      }
    }
    notify();
  }

  function render({ text, live }) {
    if (!target) return;
    const entry = composers.get(target);
    if (keepTyped && target.value === shown.value) {
      // A rewrite of the draft from before the user typed: keep the typing.
      keepTyped = false;
      if (text !== shown.text) {
        dictation.setText(shown.text);
        dictation.syncDraft();
      }
      shown = { text: shown.text, live, value: shown.text + live };
    } else if (target.value !== shown.value) {
      // Written behind our back: keep that text as the draft.
      const merged = mergeOutsideEdit(typedText(target.value, shown.live), shown.text, text);
      shown = { text: merged, live, value: merged + live };
      dictation.setText(merged);
    } else {
      // The draft was rewritten: what it says now against what was on screen
      // (the old draft and the sentences as heard) is what the clean-up did.
      if (text !== shown.text && text) showFresh(text, diffRuns(shown.text + shown.live, text));
      shown = { text, live, value: text + live };
    }
    target.value = shown.value;
    if (lasso && shown.text.slice(lasso.start, lasso.end) !== lasso.text) {
      lasso = null;
      if (dictation?.selection) dictation.select(null);
      lassoUi?.bubble.clear();
      if (lassoUi) lassoUi.actions.hidden = true;
    }
    entry?.onRender?.(target);
    sync();
    decorate();
  }

  function showFresh(text, runs) {
    clearTimeout(fresh.timer);
    fresh = {
      text,
      runs: runs.some(([op]) => op !== '=') ? runs : [],
      timer: setTimeout(() => {
        fresh = { text: '', runs: [], timer: 0 };
        decorate();
      }, FRESH_MS),
    };
  }

  function trackStage(event) {
    const id = event.item_id;
    if (!id) return;
    if (event.type === 'input_audio_buffer.speech_started') stages.set(id, 'listening');
    else if (
      event.type === 'input_audio_buffer.speech_stopped' ||
      event.type === 'input_audio_buffer.committed' ||
      event.type === 'conversation.item.input_audio_transcription.completed' ||
      (event.type === 'komorebi.input_audio_transcription.partial' && event.stage === 'asr_final')
    )
      stages.set(id, 'refining');
    else if (event.type === 'komorebi.draft.updated') {
      for (const item of event.item_ids || [id]) stages.delete(item);
    }
  }

  /** Draw the box's text over it with the sentences being heard and what the
   *  clean-up changed marked, or hand the box back its own text. */
  function decorate() {
    for (const [textarea, entry] of composers) {
      const pending = textarea === target && dictation ? [...dictation.pending] : [];
      // While circling, the layer holds the text as one node to measure.
      const runs = textarea === target && fresh.text === shown.text && !lasso ? fresh.runs : [];
      const live = pending.some(([, heard]) => heard);
      const show =
        textarea === target &&
        on &&
        (live || runs.length > 0 || Boolean(lasso) || measuring) &&
        textarea.value === shown.value;
      textarea.classList.toggle('voice-mirrored', show);
      entry.mirror.hidden = !show;
      if (!show) {
        entry.mirror.replaceChildren();
        continue;
      }
      const style = getComputedStyle(textarea);
      for (const key of MIRROR_STYLE) entry.mirror.style[key] = style[key];
      Object.assign(entry.mirror.style, {
        left: `${textarea.offsetLeft}px`,
        top: `${textarea.offsetTop}px`,
        width: `${textarea.offsetWidth}px`,
        height: `${textarea.offsetHeight}px`,
      });
      // What the rewrite put in is highlighted; what it took out stays a
      // moment, struck through, and shrinks away (app.css).
      const nodes = [];
      for (const [op, text] of runs.length ? runs : [['=', shown.text]]) {
        if (op === '=') {
          nodes.push(doc.createTextNode(text));
          continue;
        }
        const run = doc.createElement(op === '+' ? 'mark' : 'del');
        run.className = op === '+' ? 'voice-fresh' : 'voice-gone';
        run.textContent = text;
        nodes.push(run);
      }
      for (const [id, heard] of pending) {
        if (!heard) continue;
        const span = doc.createElement('span');
        span.className = `voice-preedit ${stages.get(id) || 'refining'}`;
        span.textContent = heard;
        nodes.push(span);
      }
      // A trailing newline only takes a line in the layer with something after it.
      nodes.push(doc.createTextNode('\u200b'));
      entry.mirror.replaceChildren(...nodes);
      entry.mirror.scrollTop = textarea.scrollTop;
      entry.text = nodes[0]?.nodeType === 3 ? nodes[0] : null;
      if (runs.length) {
        // Painted as changed first, then eased out (the transitions in app.css).
        const marks = entry.mirror.querySelectorAll('.voice-fresh:not(.settled), .voice-gone:not(.settled)');
        requestAnimationFrame(() =>
          requestAnimationFrame(() => marks.forEach((mark) => mark.classList.add('settled'))),
        );
      }
    }
    if (lasso) renderLasso();
  }

  // ---- lasso: stroke across words to circle them, then say what they become ----

  function lassoParts() {
    if (lassoUi || !doc?.body) return lassoUi;
    const layer = doc.createElement('div');
    layer.className = 'voice-lasso-layer';
    layer.setAttribute('aria-hidden', 'true');
    const actions = doc.createElement('div');
    actions.className = 'selection-actions voice-lasso-actions';
    actions.setAttribute('role', 'toolbar');
    actions.setAttribute('aria-label', '圈選的字：說話就換掉');
    actions.hidden = true;
    actions.innerHTML =
      '<button type="button" data-act="delete">刪除</button><button type="button" data-act="cancel">取消</button>';
    const act = (event) => {
      const name = event.target.closest?.('[data-act]')?.dataset.act;
      if (name === 'delete') deleteLasso();
      else if (name === 'cancel') dropLasso();
    };
    // A finger acts on pointerup (≤10px of movement) and the click after it is
    // ignored: iOS Safari can withhold that click, and the iPad's 刪除 / 取消
    // often did nothing (2026-10-27), as the BTW link did (DESIGN.md).
    let tapStart = null;
    let tapHandledAt = 0;
    actions.addEventListener('pointerdown', (event) => {
      // Keep the box's focus (no keyboard) and the circle while a button is pressed.
      event.preventDefault();
      tapStart = event.pointerType === 'mouse' ? null : { id: event.pointerId, x: event.clientX, y: event.clientY };
    });
    actions.addEventListener('pointercancel', () => (tapStart = null));
    actions.addEventListener('pointerup', (event) => {
      const start = tapStart;
      tapStart = null;
      if (!start || start.id !== event.pointerId) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) return;
      tapHandledAt = event.timeStamp;
      act(event);
    });
    actions.addEventListener('click', (event) => {
      if (tapHandledAt && event.timeStamp - tapHandledAt < 800) return;
      act(event);
    });
    doc.body.append(layer, actions);
    const bubble = createSelectionBubble(layer, {
      window: doc.defaultView,
      scroller: { get scrollTop() { return target?.scrollTop ?? 0; } },
    });
    lassoUi = { layer, actions, bubble };
    return lassoUi;
  }

  /** The text node the layer draws shown.text in, while circling. */
  function lassoText() {
    const node = target && composers.get(target)?.text;
    return node?.isConnected && node.data === shown.text ? node : null;
  }

  /** The character of shown.text under (x, y): on the line under the finger,
   *  the nearest one; null without text. */
  function charAtPoint(x, y) {
    const node = lassoText();
    if (!node) return null;
    const range = doc.createRange();
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < node.data.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const rect = range.getBoundingClientRect();
      if (!rect.width) continue;
      const dy = Math.max(rect.top - y, y - rect.bottom, 0);
      const dx = Math.max(rect.left - x, x - rect.right, 0);
      const score = dy * 1000 + dx;
      if (score < bestScore) {
        bestScore = score;
        best = i;
        if (!score) break;
      }
    }
    return best;
  }

  /** Where character `index` of the layer's text is drawn. */
  function charRect(index) {
    const node = lassoText();
    if (!node || index == null || index >= node.data.length) return null;
    const range = doc.createRange();
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    return range.getBoundingClientRect();
  }

  /** Run `fn` with the box's text drawn in the layer, to measure it. */
  function measure(fn) {
    measuring = true;
    decorate();
    try {
      return fn();
    } finally {
      measuring = false;
      decorate();
    }
  }

  /** A tap on the box: the caret goes where the finger is (iOS no longer does it, see touchstart). */
  function placeCaret(textarea, x, y) {
    const offset = measure(() => {
      const index = charAtPoint(x, y);
      const rect = charRect(index);
      if (index == null || !rect) return textarea.value.length;
      return x > rect.left + rect.width / 2 ? index + 1 : index;
    });
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(offset, offset);
  }

  /** Whole words, so a quick stroke does not have to land on character edges. */
  function wordAt(text, index) {
    const segment = segmenter?.segment(text).containing(index);
    return segment ? [segment.index, segment.index + segment.segment.length] : [index, index + 1];
  }

  function setLasso(anchor, focus) {
    const [a0, a1] = wordAt(shown.text, anchor);
    const [f0, f1] = wordAt(shown.text, focus);
    const start = Math.min(a0, f0);
    const end = Math.max(a1, f1);
    if (lasso?.start === start && lasso?.end === end) return;
    lasso = { start, end, text: shown.text.slice(start, end), item: null };
    renderLasso();
  }

  function renderLasso() {
    const ui = lassoParts();
    const node = lassoText();
    if (!ui || !lasso || !node || lasso.end > node.data.length) return;
    const range = doc.createRange();
    range.setStart(node, lasso.start);
    range.setEnd(node, lasso.end);
    ui.bubble.set(Array.from(range.getClientRects()));
    // No pill while the finger is still circling, nor while the sentence that
    // replaces the words is spoken.
    ui.actions.hidden = Boolean(stroke || lasso.item);
    if (ui.actions.hidden) return;
    const box = range.getBoundingClientRect();
    const view = doc.defaultView;
    const width = ui.actions.offsetWidth;
    const height = ui.actions.offsetHeight;
    const half = width / 2 + 8;
    const center = Math.min(view.innerWidth - half, Math.max(half, box.left + box.width / 2));
    ui.actions.style.left = `${center}px`;
    // Above the words: the box sits at the bottom of the screen. Right above
    // the box are the hot keyword chips (and BTW), and a pill over them took
    // the tap meant for a chip: 刪除 landed on 'deploy' (iPhone, 2026-11-01).
    // So it climbs above any control it would cover.
    let top = box.top - height - 12;
    for (let i = 0; i < 4 && top > 56; i++) {
      const covered = coveredControlTop(ui.actions, center - width / 2, top, width, height);
      if (covered == null) break;
      top = covered - height - 8;
    }
    ui.actions.style.top = `${top > 56 ? top : box.bottom + 12}px`;
  }

  const CONTROLS = 'button, a[href], input, select, textarea, summary, label, [role="button"]';

  /** The top of the highest control a pill at this rect would cover, or null. */
  function coveredControlTop(pill, left, top, width, height) {
    if (!doc.elementsFromPoint) return null;
    let highest = null;
    for (const fx of [0.04, 0.5, 0.96]) {
      for (const fy of [0.08, 0.5, 0.92]) {
        for (const el of doc.elementsFromPoint(left + width * fx, top + height * fy)) {
          const control = el.closest?.(CONTROLS);
          if (!control || control === target || pill.contains(control)) continue;
          const rect = control.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          highest = highest == null ? rect.top : Math.min(highest, rect.top);
        }
      }
    }
    return highest;
  }

  function finishLasso() {
    const ui = lassoParts();
    if (!lasso || !dictation || !ui) return;
    ui.actions.hidden = false;
    ui.actions.style.animation = 'none';
    void ui.actions.offsetWidth; // the pop again for every new circle
    ui.actions.style.animation = '';
    renderLasso();
    dictation.select(lasso.start, lasso.end);
    if (!dictation.listening) void start();
  }

  /** Put the circle away; the server forgets it too. */
  function dropLasso() {
    if (!lasso && !stroke) return;
    lasso = null;
    stroke = null;
    if (dictation?.selection) dictation.select(null);
    if (lassoUi) {
      lassoUi.bubble.clear();
      lassoUi.actions.hidden = true;
    }
    decorate();
  }

  function deleteLasso() {
    if (!lasso || !target || !dictation) return;
    const before = shown.text;
    const text = before.slice(0, lasso.start) + before.slice(lasso.end);
    dropLasso();
    shown = { text, live: shown.live, value: text + shown.live };
    target.value = shown.value;
    dictation.setText(text);
    dictation.syncDraft();
    showFresh(text, diffRuns(before, text));
    composers.get(target)?.onRender?.(target);
    sync();
    decorate();
  }

  function lassoEvent(event) {
    if (!lasso) return;
    // The pill goes once a sentence is heard (Komorebi spends the selection
    // only on a sentence with words), not at every start of speech: a room's
    // noise started and ended "sentences" that heard nothing every half second
    // on the iPad, and the pill hid and popped back each time (2026-11-01).
    const heard =
      (event.type === 'komorebi.input_audio_transcription.partial' && event.text) ||
      (event.type === 'conversation.item.input_audio_transcription.completed' && event.transcript);
    if (heard && dictation?.selection && !lasso.item) {
      lasso.item = event.item_id;
      renderLasso();
    } else if (event.item_id && event.item_id === lasso.item) {
      const heardNothing =
        event.type === 'conversation.item.input_audio_transcription.failed' ||
        (event.type === 'conversation.item.input_audio_transcription.completed' && !event.transcript);
      if (event.type === 'komorebi.selection.replaced') dropLasso();
      else if (heardNothing) {
        // Nothing was said: the words stay circled for the next sentence.
        lasso.item = null;
        renderLasso();
      }
    }
  }

  function strokeMove(event) {
    if (!stroke || event.pointerId !== stroke.id) return;
    if (stroke.anchor == null) {
      const dx = event.clientX - stroke.x;
      const dy = event.clientY - stroke.y;
      if (Math.hypot(dx, dy) < 8) return;
      // Up and down scrolls; only a sideways stroke circles, and not while a
      // sentence is still being heard or rewritten (its offsets would move).
      if (Math.abs(dx) <= Math.abs(dy) || dictation?.pending.size || lasso?.item || !shown.text) {
        stroke = null;
        return;
      }
      if (lasso) {
        // The old circle goes, not this stroke: dropLasso() clears `stroke`, and
        // without it the pill came up for the empty range below and this
        // stroke threw (iPhone, 2026-11-03).
        const current = stroke;
        dropLasso();
        stroke = current;
      }
      lasso = { start: 0, end: 0, text: '', item: null }; // draws the layer to measure
      decorate();
      const anchor = charAtPoint(stroke.x, stroke.y);
      if (anchor == null) {
        dropLasso();
        return;
      }
      stroke.anchor = anchor;
      const rect = charRect(anchor);
      stroke.line = rect ? { y: rect.top + rect.height / 2, height: rect.height } : null;
      lasso = null;
      globalThis.navigator?.vibrate?.(10);
    }
    // A sideways stroke stays on its line until the finger is a line away: on
    // the iPad the touch point sat a few pixels above where the finger seemed
    // to be, and words circled from line 2 ran up into line 1 (2026-11-01).
    const line = stroke.line;
    const y = line && Math.abs(event.clientY - line.y) < line.height ? line.y : event.clientY;
    setLasso(stroke.anchor, charAtPoint(event.clientX, y) ?? stroke.anchor);
  }

  function strokeEnd(event) {
    if (!stroke || event.pointerId !== stroke.id) return;
    const { anchor, box } = stroke;
    const tap = anchor == null && event.type === 'pointerup' && Math.hypot(event.clientX - stroke.x, event.clientY - stroke.y) < 8;
    stroke = null;
    if (anchor != null) finishLasso();
    else if (tap) {
      if (lasso && !lasso.item) dropLasso(); // a tap puts it away
      if (box) placeCaret(box, event.clientX, event.clientY);
    }
  }

  if (doc?.addEventListener) {
    doc.addEventListener('pointermove', strokeMove);
    doc.addEventListener('pointerup', strokeEnd);
    doc.addEventListener('pointercancel', strokeEnd);
    // A tap anywhere but the box and the pill puts the circle away.
    doc.addEventListener(
      'pointerdown',
      (event) => {
        if (!lasso || lasso.item || stroke) return;
        const at = event.target;
        if (at === target || lassoUi?.actions.contains(at)) return;
        dropLasso();
      },
      true,
    );
    doc.defaultView?.addEventListener?.('resize', () => lasso && renderLasso());
  }

  function retarget() {
    const next = resolveTarget?.() || null;
    if (next === target) return;
    dropLasso();
    target = next;
    shown = { text: target?.value ?? '', live: '', value: target?.value ?? '' };
    if (dictation && target) dictation.setText(target.value);
    sync();
    decorate();
  }

  async function ensureDictation() {
    if (dictation) return dictation;
    const { Dictation } = await loadSdk();
    if (dictation) return dictation; // another start() finished loading while we awaited
    const options = dictationOptions(readVoiceSettings(storage));
    dictation = new Dictation({
      ...options,
      reconnect: true,
      onchange: render,
      onconnection: (state) => {
        reconnecting = state === 'reconnecting';
        if (!reconnecting) awaitService();
        sync();
      },
      onerror: (err) => {
        error = err?.message || '連線失敗';
        sync();
        if (on && !dictation?.listening) armGesture();
      },
    });
    dictation.voice.onLevel = setLevel;
    // A new connection is a new session, which checks its services again.
    const closed = dictation.voice.onClose;
    dictation.voice.onClose = (...args) => {
      service = null;
      closed(...args);
    };
    const handle = dictation.voice.onEvent;
    dictation.voice.onEvent = (event) => {
      if (event.type === 'komorebi.backends') {
        service = event;
        clearTimeout(checkTimer);
        checkTimer = 0;
        sync();
        return;
      }
      trackStage(event);
      if (event.type === 'komorebi.draft.updated') {
        const items = event.item_ids || [event.item_id];
        if (items.some((item) => staleItems.has(item) || sentItems.has(item))) keepTyped = true;
        for (const item of items) {
          staleItems.delete(item);
          sentItems.delete(item);
        }
      } else if (event.item_id && sentItems.has(event.item_id)) {
        return; // a sentence that already went out with the last send
      }
      handle(event);
      lassoEvent(event);
    };
    return dictation;
  }

  async function start() {
    if (!on) return;
    clearTimeout(closeTimer);
    disarmGesture();
    const op = ++opId;
    const run = (async () => {
      // Wait for any in-flight stop() (AudioContext.close) before opening the mic again.
      if (stopping) await stopping.catch(() => {});
      if (op !== opId || !on) return;
      retarget();
      const d = await ensureDictation();
      if (op !== opId || !on) return;
      if (d.listening) return;
      const options = dictationOptions(readVoiceSettings(storage));
      d.model = options.model;
      d.refine = options.refine;
      error = '';
      if (target) {
        const draft = typedText(target.value, d.live);
        shown = { text: draft, live: d.live, value: draft + d.live };
        d.setText(draft);
      }
      // Without the keyboard there is nothing to type into: drop it now.
      if (doc?.activeElement && composers.has(doc.activeElement)) doc.activeElement.blur();
      await d.start();
      if (op !== opId || !on) {
        await d.stop().catch(() => {});
        return;
      }
      retried = false;
      watchStall(d);
      awaitService();
    })()
      .catch((err) => {
        if (op !== opId || !on) return; // cancelled by a newer toggle
        error = err?.message || '無法開始收音';
        armGesture();
      })
      .finally(() => {
        if (starting === run) starting = null;
        sync();
      });
    starting = run;
    sync(); // 語音輸入開啟中… while it connects and opens the microphone
    return run;
  }

  /** Not 說話即可輸入… before a new session has said its services are up. */
  function awaitService() {
    if (service || checkTimer) return;
    checkTimer = setTimeout(() => {
      checkTimer = 0;
      sync();
    }, CHECK_WAIT_MS);
  }

  async function stop() {
    const op = ++opId;
    clearTimeout(closeTimer);
    clearInterval(stallTimer);
    clearTimeout(checkTimer);
    checkTimer = 0;
    disarmGesture();
    reconnecting = false;
    reviving = false;
    const d = dictation;
    if (!d) {
      sync();
      return;
    }
    const run = d
      .stop()
      .catch(() => {})
      .finally(() => {
        if (stopping === run) stopping = null;
      });
    stopping = run;
    await run;
    if (op !== opId || on) return; // turned back on while stop() was finishing
    sync();
    // Let the last sentence land, then close the idle WebSocket while keeping the single
    // Dictation/Mic instance alive. Discarding Dictation without releasing its held MediaStream
    // left an orphaned live track for 5 minutes and caused iOS/macOS Safari to deliver all-zero
    // PCM on the next getUserMedia() call (seen 8/8 times in komorebi-capture, e.g. 2026-12-11).
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (on || dictation !== d) return;
      if (typeof d.disconnect === 'function') d.disconnect();
      else d.close();
      service = null;
    }, IDLE_CLOSE_MS);
  }

  /** Listening without chunks (or with a muted mic): revive it once the page is visible. */
  function watchStall(d) {
    heardAt = Date.now();
    clearInterval(stallTimer);
    stallTimer = setInterval(() => {
      if (dictation !== d || !d.listening) {
        clearInterval(stallTimer);
        return;
      }
      if (stalled(d, STALL_MS)) void revive(d);
    }, 1000);
  }

  function stalled(d, ms) {
    if (reviving || doc?.visibilityState === 'hidden') return false;
    return Date.now() - heardAt >= ms || d.voice?.micLive === false;
  }

  /** Resume or reopen the paused mic; when the browser wants a tap, stop and wait for one. */
  async function revive(d) {
    reviving = true;
    sync();
    const back = (await d.voice?.revive?.().catch(() => false)) ?? false;
    reviving = false;
    if (dictation !== d) return;
    if (back) {
      heardAt = Date.now();
      sync();
      return;
    }
    clearInterval(stallTimer);
    reconnecting = false;
    await d.stop().catch(() => {});
    sync();
    if (on && dictation === d) armGesture();
  }

  // Browsers only start audio from a user gesture, so after a reload, a return
  // to the page or a dropped connection the next tap anywhere starts it again.
  function armGesture() {
    if (armed || !doc) return;
    armed = true;
    const go = (event) => {
      if (event.target?.closest?.('.voice-ime-btn')) return; // the button decides itself
      disarmGesture();
      void start();
    };
    disarmGesture = () => {
      armed = false;
      doc.removeEventListener('pointerdown', go, true);
      doc.removeEventListener('keydown', go, true);
      disarmGesture = () => {};
    };
    doc.addEventListener('pointerdown', go, true);
    doc.addEventListener('keydown', go, true);
  }

  function toggle() {
    if (on && error && !dictation?.listening && !retried) {
      // The first tap after an error retries; if that fails too, the next
      // turns voice input off (a refused microphone failed every retry at
      // once, so voice input could not be turned off at all).
      retried = true;
      error = '';
      void start();
      return;
    }
    retried = false;
    on = !on;
    if (!on) dropLasso();
    persist();
    error = '';
    if (on) void start();
    else void stop();
    sync();
    decorate();
  }

  doc?.addEventListener?.('visibilitychange', () => {
    if (!on || doc.visibilityState !== 'visible') return;
    const d = dictation;
    if (!d?.listening) armGesture();
    else if (stalled(d, RETURN_STALL_MS)) void revive(d);
  });

  return {
    get on() {
      return on;
    },
    get listening() {
      return Boolean(dictation?.listening);
    },
    /** The draft as the box shows it: { on, listening, target, text, live, busy }. */
    get state() {
      return snapshot();
    },
    /** Call `watcher(state)` after every change to it; returns how to stop. */
    watch(watcher) {
      watchers.add(watcher);
      return () => watchers.delete(watcher);
    },
    /** Add the mic button to a composer. `frame` glows; `before` is where the
     *  button goes; `onRender` runs after voice writes the box (autoGrow). */
    register(textarea, { frame, before, onRender }) {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'icon-btn voice-ime-btn';
      button.innerHTML = MIC_ICON + METER;
      // Keep focus (and so any keyboard) where it is.
      button.addEventListener('pointerdown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        retarget();
        toggle();
      });
      before.before(button);
      const mirror = doc.createElement('div');
      mirror.className = 'voice-mirror';
      mirror.setAttribute('aria-hidden', 'true');
      mirror.hidden = true;
      frame.classList.add('voice-ime-frame');
      frame.append(mirror);
      const bars = [...button.querySelectorAll('.voice-meter i')];
      composers.set(textarea, { frame, button, bars, mirror, onRender, placeholder: textarea.placeholder, overridden: false });
      // A finger on the box may stroke sideways and circle words (see lasso).
      textarea.addEventListener('pointerdown', (event) => {
        if (!on || textarea !== target || event.pointerType === 'mouse' || !event.isPrimary) return;
        stroke = { id: event.pointerId, x: event.clientX, y: event.clientY, anchor: null, box: textarea };
      });
      // iOS answers a finger on a focused box with its own edit menu (貼上／選取／
      // 全選), a loupe on a long press and a moved caret, which cut into circling
      // words (iPhone and iPad, 2026-11-01). While voice input is on the box
      // takes the finger itself: a tap places the caret (strokeEnd), up and down
      // scrolls it (below), sideways circles words.
      let scroll = null;
      textarea.addEventListener(
        'touchstart',
        (event) => {
          if (!on || textarea !== target || event.touches.length !== 1) return;
          if (event.cancelable) event.preventDefault();
          scroll = { y: event.touches[0].clientY, top: textarea.scrollTop };
        },
        { passive: false },
      );
      textarea.addEventListener(
        'touchmove',
        (event) => {
          if (stroke?.anchor != null) {
            if (event.cancelable) event.preventDefault();
          } else if (scroll && !stroke && event.touches.length === 1) {
            textarea.scrollTop = scroll.top - (event.touches[0].clientY - scroll.y);
          }
        },
        { passive: false },
      );
      textarea.addEventListener('touchend', () => (scroll = null));
      textarea.addEventListener('touchcancel', () => (scroll = null));
      // A mouse selects in the box as usual; letting go circles the selection.
      textarea.addEventListener('mouseup', () =>
        setTimeout(() => {
          const { selectionStart: start, selectionEnd: end } = textarea;
          if (!on || !dictation || textarea !== target || start >= end || dictation.pending.size) return;
          if (end > shown.text.length || lasso?.item) return;
          dropLasso();
          lasso = { start, end, text: shown.text.slice(start, end), item: null };
          textarea.setSelectionRange(end, end);
          decorate();
          finishLasso();
        }),
      );
      textarea.addEventListener('scroll', () => lasso && renderLasso(), { passive: true });
      textarea.addEventListener('input', () => {
        if (textarea === target) dropLasso();
        if (!dictation || textarea !== target) return;
        const typed = typedText(textarea.value, shown.live);
        shown = { text: typed, live: shown.live, value: textarea.value };
        for (const item of dictation.pending.keys()) staleItems.add(item);
        dictation.setText(typed);
        // Now, not after the SDK's 300ms: a sentence ending in between would
        // be rewritten from the old draft.
        dictation.syncDraft();
        decorate();
        notify();
      });
      textarea.addEventListener('scroll', () => {
        if (!mirror.hidden) mirror.scrollTop = textarea.scrollTop;
      }, { passive: true });
      sync();
      return button;
    },
    unregister(textarea) {
      const entry = composers.get(textarea);
      if (!entry) return;
      entry.button.remove();
      entry.mirror.remove();
      composers.delete(textarea);
      if (target === textarea) retarget();
    },
    /** The visible composer may have changed (Dashboard on/off, pane switch). */
    retarget,
    /** The app wrote the box itself (autocomplete): that is the draft now. */
    sync(textarea) {
      if (!dictation || textarea !== target) return;
      shown = { text: textarea.value, live: '', value: textarea.value };
      dictation.setText(textarea.value);
      decorate();
      notify();
    },
    /**
     * Before sending from `textarea`: finish the sentence being spoken, wait for
     * the clean-up, and return the text to send (and clear the draft). Null
     * when voice input is not writing this box.
     */
    async take(textarea) {
      const d = dictation;
      if (!d || textarea !== target) return null;
      if (!d.listening && !d.busy && !d.text) return null;
      dropLasso();
      // End the sentence being spoken, and give it and the clean-up a moment.
      if (d.voice.listening && d.voice.finishUtterance()) d.awaitingCommit = true;
      if (d.busy && d.voice.connected) {
        await new Promise((resolve) => {
          d.waiters.push(resolve);
          setTimeout(resolve, TAKE_TIMEOUT_MS);
        });
      }
      // Whatever is not cleaned up yet goes as heard; its late rewrite is dropped.
      const text = d.text + d.live;
      for (const item of d.pending.keys()) sentItems.add(item);
      d.pending.clear();
      d.awaitingCommit = false;
      d.selection = null;
      d.text = '';
      d.syncDraft();
      // Empty the box too before telling anyone: a box still showing the
      // sentence would read as text typed behind voice input's back, and
      // render() would put it back into the draft. The caller sends `text`.
      textarea.value = '';
      shown = { text: '', live: '', value: '' };
      d.emit();
      notify();
      return text;
    },
    /** The settings changed: a new server reconnects, a new clean-up model
     *  applies from the next sentence, new mic processing reopens the mic. */
    reconfigure() {
      const d = dictation;
      if (!d) return;
      const options = dictationOptions(readVoiceSettings(storage));
      if (d.voice.url !== options.url) {
        const op = ++opId;
        dictation = null;
        service = null;
        reconnecting = false;
        const run = d
          .stop()
          .catch(() => {})
          .finally(() => {
            d.close();
            if (stopping === run) stopping = null;
          });
        stopping = run;
        if (on) {
          void run.then(() => {
            if (op === opId && on) void start();
          });
        }
        return;
      }
      if (d.model !== options.model) {
        if (typeof d.setModel === 'function') d.setModel(options.model);
        else d.model = options.model;
      }
      d.setRefine(options.refine);
      // A running microphone reopens with the new processing.
      d.setProcessing(options.processing).catch((err) => {
        error = err?.message || '無法開始收音';
        sync();
        armGesture();
      });
    },
    /** Called once at boot: voice input that was left on resumes on the next tap. */
    resume() {
      sync();
      if (on) armGesture();
    },
  };
}
