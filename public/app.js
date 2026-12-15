/**
 * piweb client.
 *
 * Single-file, no framework — the whole app is a session list, a transcript,
 * and a composer. State lives in `state`; the server is the source of truth and
 * every mutation round-trips through the API.
 *
 * Live updates come over SSE. The stream is resumed by event id (`cursor`), so
 * a phone that slept through a long pi run reconnects and replays exactly the
 * events it missed instead of losing them or double-rendering.
 */

import { openTableViewer, renderRich } from './markdown.js';
import { mountMetricsStrip, mountSystemMetrics } from './system-metrics.js';
import { canReuseStreamingRich, updateStreamingRich } from './streaming-rich.js';
import { renderLobehubStatic } from './lobehub-rich.js';
import { createCameraComposer } from './camera-composer.js';
import { createImageAnnotator } from './image-annotator.js';
import { createBtwWorkspace } from './btw-workspace.js';
import { createSubagentsView } from './subagents.js';
import { createSettingsMotion } from './settings-motion.js';
import { createCommandsRunningView } from './commands-running.js';
import { createAudioTrack, createVideoAttachment } from './media-files.js';
import { createStreamPlayer } from './stream-player.js';
import {
  IMAGE_COMPRESSION_KEY,
  prepareImageUpload,
  readCompressionPreference,
} from './image-compression.js';
import { bindThemeToggle } from './theme.js';
import { createPromptTurnScroll } from './prompt-turn-scroll.js';
import { bindViewportShell } from './viewport-shell.js';
import { createPromptPin } from './prompt-pin.js';
import { parseUsageReport, renderUsageReport } from './usage-report.js';
import { createSessionFullscreen } from './session-fullscreen.js';
import { createHotKeywords } from './hot-keywords.js';
import { buildResearchSites } from './research-sites.js';
import {
  DEFAULT_VOICE_SETTINGS,
  createVoiceIme,
  komorebiModelsUrl,
  readVoiceSettings,
  refineBackendOptions,
  saveVoiceSettings,
} from './voice-ime.js?v=voice-float-1';
import { createVoiceFloat } from './voice-float.js';
import { createSessionDashboard } from './session-dashboard.js?v=host-strip-1';
import { bindCodeCopy } from './message-copy.js';
import { bindCustomSelection, quotePreview, selectedTranscriptText } from './text-selection.js';
import { readClipboard } from './clipboard-paste.js';
import { guardDocumentFileDrops } from './file-drop.js';
import { createComposerSecrets } from './composer-secrets.js';
import { bindAndroidBack, isAndroid } from './android-back.js';
import {
  closeLinkViewer,
  isHomeScreenApp,
  linkViewerOpen,
  openLinkViewer,
  opensInViewer,
} from './link-viewer.js';
import {
  bindLongPress,
  formatElapsed,
  isTranscriptNearBottom,
  jumpToLatest,
  readAutoScrollPreference,
  saveAutoScrollPreference,
  readDashboardPreference,
  saveDashboardPreference,
  bindTypingLabel,
  shouldAutoScrollTranscript,
  runningToolNode,
  setDrawerCollapsed,
  shouldLoadOlderHistory,
  settleTranscriptUpdate,
} from './session-ui.js';
import {
  attachmentLimitProblem,
  DEFAULT_UPLOAD_LIMITS,
  hideUploadProgress,
  sendJsonWithUploadProgress,
  showUploadProgress,
  uploadLimitsFrom,
} from './upload-progress.js';

const $ = (id) => document.getElementById(id);
// Video and audio play in one player: embedded in place of the tapped
// transcript item, or in a dock above the composer (Media sheet, or after the
// item left the transcript), so playback survives switching sessions.
const streamDock = document.createElement('div');
streamDock.className = 'stream-dock';
$('composer-wrap').before(streamDock);
// Transcripts that hold playable items: the chat and every Dashboard pane.
const STREAM_ROOTS = '#messages, .dashboard-pane-messages';
const streamPlayer = createStreamPlayer(document, globalThis, {
  dock: streamDock,
  resolveAnchor: (url) => {
    const nodes = [...document.querySelectorAll('[data-stream-url]')].filter(
      (node) =>
        node.dataset.streamUrl === url && !node.closest('.stream-player') && node.closest(STREAM_ROOTS),
    );
    // The same session can be open in the chat and a pane: stay where it shows.
    return nodes.find((node) => node.offsetParent) ?? nodes[0] ?? null;
  },
});
if (typeof ResizeObserver === 'function') {
  const composerWrap = $('composer-wrap');
  const syncBottomChrome = () => {
    document.documentElement.style.setProperty('--stream-player-h', `${streamDock.offsetHeight}px`);
    if (composerWrap) {
      document.documentElement.style.setProperty('--composer-h', `${composerWrap.offsetHeight}px`);
    }
  };
  const bottomChromeObserver = new ResizeObserver(syncBottomChrome);
  bottomChromeObserver.observe(streamDock);
  if (composerWrap) bottomChromeObserver.observe(composerWrap);
  syncBottomChrome();
}
// Transcript re-renders drop the node an embedded player stands in for;
// re-home it (same item re-rendered, else the dock) before playback notices.
new MutationObserver(() => streamPlayer.relocate()).observe($('messages'), {
  childList: true,
  subtree: true,
});

const MODE_KEY = 'piweb.mode';
const LIFE_JID = 'web:life';
// Life quick tags: the chosen label is sent as a 【label】 card in front of the
// next message. Add entries here for more tags.
const LIFE_TAGS = [
  { label: '記帳', placeholder: '例如：晚餐 120 元' },
  { label: '生圖', placeholder: '想畫什麼？' },
  { label: '修圖', placeholder: '附上照片，說明要怎麼修' },
];
const DEFAULT_INPUT_PLACEHOLDER = 'Message pi…';
let lifeNavigationGeneration = 0;
let sessionsLoadGeneration = 0;
let sessionSelectionGeneration = 0;
let deletingSessionJid = null;
let searchOwnershipGeneration = 0;
let mediaOwnershipGeneration = 0;

const state = {
  sessions: [],
  activeJid: null,
  mode: 'sessions',
  lifeSession: null,
  lifeTag: null,
  lastStandardJid: null,
  cursor: 0,
  source: null,
  attachments: [],
  pendingQuote: '',
  uploading: false,
  selectionPending: false,
  commands: [],
  models: [],
  // Settings' default thinking per mode ('' = Pi's own default), from /api/sessions.
  thinkingDefaults: { life: '', standard: '' },
  modelDefaults: { life: '', standard: '', piDefault: '' },
  previewingDeleted: false,
  renamingJid: null,
  renameDraft: '',
  ac: { open: false, items: [], index: 0, mode: null },
  // Infinite scroll upward: `oldest` is the lowest event id currently rendered,
  // `hasMore` says whether anything precedes it, `loadingOlder` prevents the
  // scroll handler from firing overlapping fetches.
  oldest: 0,
  hasMore: false,
  loadingOlder: false,
  // Jumping to a search hit detaches the view from the live tail: newer events
  // must then be paged in downward, and incoming SSE events must NOT be
  // appended (they belong after history the user cannot see yet).
  newest: 0,
  hasMoreNewer: false,
  loadingNewer: false,
  atLive: true,
};

// ── api ──────────────────────────────────────────────────────────────────

function withLifeGeneration(path, jid, generation = state.lifeSession?.generation) {
  if (jid !== LIFE_JID) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}generation=${encodeURIComponent(generation || '')}`;
}

/**
 * Boot's GETs, started by index.html's head before the module graph loaded.
 * api() hands each one to the first plain call for that exact path; the rest
 * are dropped when boot ends or the login gate shows, so none is served stale.
 */
const bootPrefetch = window.piwebBootPrefetch instanceof Map ? window.piwebBootPrefetch : new Map();
const BOOT_JID_KEY = 'piweb.bootJid';

/** Remember the session the next boot will open, so the head can prefetch it. */
function rememberBootJid(jid) {
  try {
    if (jid) localStorage.setItem(BOOT_JID_KEY, jid);
    else localStorage.removeItem(BOOT_JID_KEY);
  } catch {
    // Storage is optional; boot then fetches the session's events itself.
  }
}

async function api(path, options = {}) {
  const prefetched = Object.keys(options).length === 0 ? bootPrefetch.get(path) : undefined;
  bootPrefetch.delete(path);
  const res =
    (await prefetched) ??
    (await fetch(path, {
      credentials: 'same-origin',
      headers: options.body ? { 'content-type': 'application/json' } : undefined,
      ...options,
    }));

  if (res.status === 401) {
    showLogin();
    throw new Error('Not authenticated');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const error = new Error(body.error || `Request failed (${res.status})`);
    error.status = res.status;
    throw error;
  }
  return res.status === 204 ? null : res.json();
}

// ── auth ─────────────────────────────────────────────────────────────────

let metricsStorage;
try { metricsStorage = localStorage; } catch { /* storage is optional */ }
const systemMetricsMonitor = mountSystemMetrics({
  panel: $('host-metrics'), input: $('metrics-interval'), document, storage: metricsStorage,
});

function showLogin() {
  bootPrefetch.clear();
  systemMetricsMonitor.stop();
  streamPlayer.stop();
  $('login').hidden = false;
  $('app').hidden = true;
  closeStream();
}

function showApp() {
  $('login').hidden = true;
  $('app').hidden = false;
  systemMetricsMonitor.start();
}

// Remembering the entered token so it never has to be retyped. The durable
// session cookie already keeps you logged in across restarts; this additionally
// re-logs-in automatically if that cookie ever expires. Tradeoff: the token
// sits in localStorage, readable by any script on this origin — acceptable for
// a personal PIN, but it is why logout wipes it.
const TOKEN_KEY = 'piweb.token';

function rememberToken(token) {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // private mode / quota — auto-login just won't persist
  }
}

function forgetToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

async function submitToken(token, { remember }) {
  await api('/api/login', { method: 'POST', body: JSON.stringify({ token }) });
  if (remember) rememberToken(token);
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('login-error');
  err.hidden = true;
  try {
    await submitToken($('login-token').value, { remember: $('login-remember').checked });
    $('login-token').value = '';
    showApp();
    await boot();
  } catch (e2) {
    err.textContent = e2.message;
    err.hidden = false;
  }
});

$('btn-logout').addEventListener('click', async () => {
  forgetToken();
  closeSettings();
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

/** Try a stored token when there is no valid session cookie. Returns true on success. */
async function tryStoredToken() {
  let token;
  try {
    token = localStorage.getItem(TOKEN_KEY);
  } catch {
    return false;
  }
  if (!token) return false;
  try {
    await submitToken(token, { remember: true });
    return true;
  } catch {
    // Token no longer valid (changed on the server) — drop it and fall back to
    // the login screen rather than silently retrying a dead credential.
    forgetToken();
    return false;
  }
}

// ── toast ────────────────────────────────────────────────────────────────

let toastTimer;

function showToast(text, action) {
  const toast = $('toast');
  const btn = $('toast-action');
  $('toast-text').textContent = text;

  btn.hidden = !action;
  btn.onclick = null;
  if (action) {
    btn.textContent = action.label;
    btn.onclick = () => {
      hideToast();
      action.run();
    };
  }

  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action ? 4500 : 2200);
}

function hideToast() {
  $('toast').hidden = true;
  clearTimeout(toastTimer);
}

// ── copy links on tap ────────────────────────────────────────────────────
//
// Tapping a URL copies it instead of navigating: on a phone the usual way to
// grab a link is a long-press and a fiddly menu. Opening is still one tap away
// via the toast, so nothing is actually lost.

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }

  // Older iOS Safari has no async clipboard outside a few contexts.
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

bindCodeCopy(document, {
  copyText,
  onResult: (copied) => showToast(copied ? 'Copied code' : 'Could not copy code'),
});

document.addEventListener('click', async (e) => {
  const link = e.target.closest('#messages .msg-text a, #messages .event-body a');
  if (!link || link.classList.contains('youtube-inline-link')) return;

  const url = link.href;
  e.preventDefault();

  const copied = await copyText(url);
  const shown = url.length > 48 ? `${url.slice(0, 47)}…` : url;
  showToast(copied ? `Copied ${shown}` : `Could not copy — ${shown}`, {
    label: 'Open',
    run: () => openLink(url),
  });
});

// ── links open inside the Home Screen app ────────────────────────────────
//
// 「每次點開連接都不知道怎麼返回piweb」 (2026-11-30): installed on the Home Screen,
// piweb has no tabs and no back button, so a link handed to iOS left it with no
// plain way back. There a link to another site opens in piweb's own viewer
// (link-viewer.js), whose ✕ comes back. Links that open their site's app
// (Google Maps, YouTube…) still go to the app; in a browser tab, a new tab.

function openLink(url) {
  if (isHomeScreenApp(window) && opensInViewer(url, location.origin)) openLinkViewer(url);
  else window.open(url, '_blank', 'noopener');
}

// Links elsewhere (Dashboard panes, the map's Google card, Subagents, BTW):
// the transcript's own are above (copy, then Open). Sign-in links in Settings
// keep going to the browser, where the sign-in is. Caught on the way down:
// the map's links stop their click from reaching the document.
document.addEventListener(
  'click',
  (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target.closest?.('a[href]');
    if (!link || link.closest('.link-viewer, .settings-dialog, #messages .msg-text, #messages .event-body')) return;
    if (!isHomeScreenApp(window) || !opensInViewer(link.href, location.origin)) return;
    e.preventDefault();
    e.stopPropagation();
    openLinkViewer(link.href);
  },
  true,
);

// ── transcript selection actions ─────────────────────────────────────────

let selectedText = '';
let selectionFrame = 0;
let customSelectionActive = false;
let clearCustomSelection = () => {};

function hideSelectionActions(clearSelection = false) {
  selectedText = '';
  $('selection-actions').hidden = true;
  if (clearSelection) {
    window.getSelection()?.removeAllRanges();
    clearCustomSelection();
  }
}

// A tap outside a selection only ends the selection (the overlay's backdrop
// catches it). When that tap lands on a control under the backdrop — the BTW
// switch and the keyword chips sit right under the last transcript line — iOS
// can still deliver the click to the control once the overlay is gone. Drop
// that click: ending a selection never also switches to BTW or presses a chip.
let selectionDismissTapAt = -Infinity;
document.addEventListener(
  'pointerdown',
  (event) => {
    if (event.target?.closest?.('#sel-backdrop')) selectionDismissTapAt = event.timeStamp;
  },
  true,
);
document.addEventListener(
  'click',
  (event) => {
    if (event.timeStamp - selectionDismissTapAt > 700) return;
    if (!event.target?.closest?.('button, a, [role="button"]')) return;
    selectionDismissTapAt = -Infinity;
    event.preventDefault();
    event.stopImmediatePropagation();
  },
  true,
);

let selectionTargetPaneJid = null;

function showSelectionActions(text, rect, paneJid = null) {
  selectedText = text;
  selectionTargetPaneJid = paneJid;
  const inPane = Boolean(paneJid && typeof sessionDashboard !== 'undefined' && sessionDashboard.active);
  if (text && (inPane || !state.previewingDeleted)) {
    // The first selection opens the quote bar (in a pane, with the card), which
    // scrolls the transcript up by its height; the selection moved with it.
    let shift;
    if (inPane) {
      shift = sessionDashboard.quoteSelection(paneJid, text, rect);
    } else {
      state.pendingQuote = text;
      shift = renderQuotePreview();
    }
    if (shift) {
      rect = { left: rect.left, width: rect.width, top: rect.top - shift, bottom: rect.bottom - shift };
    }
  }
  $('selection-quote').disabled = !paneJid && state.previewingDeleted;
  const actions = $('selection-actions');
  actions.hidden = false;

  const toolbarWidth = actions.offsetWidth || 150;
  const toolbarHeight = actions.offsetHeight || 42;
  const paneComposer = paneJid
    ? document.querySelector(`.dashboard-pane[data-jid="${CSS.escape(paneJid)}"] .dashboard-pane-composer-wrap`)
    : null;
  const composer = paneComposer || $('composer-wrap');
  // A pane without the card has a hidden composer (an all-zero rect): every
  // selection would "overflow" it and flip above, over the pane header.
  const composerRect = composer?.getBoundingClientRect();
  const composerTop = composerRect?.height ? composerRect.top : window.innerHeight - 70;

  // Center horizontally over selection, clamped within margins
  const left = Math.min(
    window.innerWidth - toolbarWidth / 2 - 12,
    Math.max(toolbarWidth / 2 + 12, rect.left + rect.width / 2),
  );

  // Position directly BELOW the selection box
  let top = rect.bottom + 12;

  // If placing below overflows past the composer/screen bottom, flip directly above
  if (top + toolbarHeight > composerTop - 8) {
    top = Math.max(8, rect.top - toolbarHeight - 12);
  }

  actions.style.left = `${left}px`;
  actions.style.top = `${top}px`;
  actions.style.bottom = 'auto';
}

// A mouse dragging out a selection in a transcript: the pill and the quote
// wait for the button to come up, as they wait for a finger to lift. Shown on
// every move, the pill hopped after the pointer, went away wherever the
// pointer crossed something that is not transcript text and came back, and the
// quote was rewritten every frame ("這個會閃爍", 2026-11-12).
let mouseSelecting = false;
document.addEventListener(
  'pointerdown',
  (event) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    if (!event.target?.closest?.('#messages, #dashboard-grid .dashboard-pane-messages')) return;
    mouseSelecting = true;
  },
  true,
);
function mouseSelectionDone(event) {
  if (!mouseSelecting || (event?.pointerType && event.pointerType !== 'mouse')) return;
  mouseSelecting = false;
  cancelAnimationFrame(selectionFrame);
  selectionFrame = requestAnimationFrame(syncSelectionActions);
}
document.addEventListener('pointerup', mouseSelectionDone, true);
document.addEventListener('pointercancel', mouseSelectionDone, true);
window.addEventListener('blur', () => mouseSelectionDone());

function syncSelectionActions() {
  selectionFrame = 0;
  if (mouseSelecting) {
    if (!$('selection-actions').hidden) hideSelectionActions();
    return;
  }
  const selection = window.getSelection();
  if (typeof sessionDashboard !== 'undefined' && sessionDashboard.active) {
    for (const scroller of document.querySelectorAll('#dashboard-grid .dashboard-pane-messages')) {
      const paneText = selectedTranscriptText(selection, scroller);
      if (paneText) {
        const paneEl = scroller.closest('.dashboard-pane');
        showSelectionActions(
          paneText,
          selection.getRangeAt(0).getBoundingClientRect(),
          paneEl?.dataset?.jid || null,
        );
        return;
      }
    }
  }
  const text = selectedTranscriptText(selection, $('messages'));
  if (customSelectionActive && !text) return;
  if (!text) {
    hideSelectionActions();
    return;
  }
  showSelectionActions(text, selection.getRangeAt(0).getBoundingClientRect(), null);
}

document.addEventListener('selectionchange', () => {
  cancelAnimationFrame(selectionFrame);
  selectionFrame = requestAnimationFrame(syncSelectionActions);
});

$('messages')?.addEventListener(
  'scroll',
  () => {
    if (!$('selection-actions').hidden) {
      cancelAnimationFrame(selectionFrame);
      selectionFrame = requestAnimationFrame(syncSelectionActions);
    }
  },
  { passive: true },
);

$('messages')?.addEventListener('contextmenu', (event) => {
  if (event.target.closest('.msg-text, .event-body')) {
    event.preventDefault();
  }
});

$('messages')?.addEventListener('click', (event) => {
  const img = event.target.closest('.msg-text img, .msg-inline-media img');
  if (img && !img.closest('a')) {
    const src = img.getAttribute('src');
    if (src) {
      event.preventDefault();
      openLightbox(src);
    }
  }
});

clearCustomSelection = bindCustomSelection($('messages'), $('custom-selection-overlay'), {
  onSelection: (text, rect) => {
    customSelectionActive = true;
    cancelEdgeGestures();
    showSelectionActions(text, rect);
  },
  onClear: () => {
    customSelectionActive = false;
    hideSelectionActions();
  },
});

// Keep the native drag handles and selection alive until the chosen action's
// click fires. Without this, iOS collapses the range on pointer-down.
$('selection-actions').addEventListener('pointerdown', (event) => event.preventDefault());

$('selection-copy').addEventListener('click', async () => {
  const copied = selectedText ? await copyText(selectedText) : false;
  hideSelectionActions(true);
  showToast(copied ? '已複製選取文字' : '無法複製文字');
});

$('selection-quote').addEventListener('click', () => {
  if (!selectedText) return;
  if (selectionTargetPaneJid && typeof sessionDashboard !== 'undefined' && sessionDashboard.active) {
    sessionDashboard.setPaneQuote?.(selectionTargetPaneJid, selectedText, true);
    hideSelectionActions(true);
    return;
  }
  state.pendingQuote = selectedText;
  renderQuotePreview();
  hideSelectionActions(true);
  $('input').focus();
});

// Returns how far the transcript was scrolled to make room (px, may be < 0).
function renderQuotePreview() {
  const preview = $('quote-preview');
  const composer = $('composer-wrap');
  const before = composer.offsetHeight;
  preview.hidden = !state.pendingQuote;
  $('quote-preview-text').textContent = state.pendingQuote
    ? `「${quotePreview(state.pendingQuote)}」`
    : '';
  // The quote bar grows the composer upward over the transcript's last lines —
  // exactly where the text being quoted often is. Scroll by the same height so
  // the lines above the composer stay put on screen (and back when it closes).
  const shift = composer.hidden || !before ? 0 : composer.offsetHeight - before;
  if (!shift) return 0;
  const messages = $('messages');
  const from = messages.scrollTop;
  messages.scrollTop = from + shift;
  return messages.scrollTop - from;
}

$('quote-preview-remove').addEventListener('pointerdown', (e) => {
  e.stopPropagation();
});

$('quote-preview-remove').addEventListener('click', (e) => {
  e.stopPropagation();
  state.pendingQuote = '';
  renderQuotePreview();
  hideSelectionActions(true);
});

// ── push notifications ───────────────────────────────────────────────────
//
// iOS only delivers Web Push to a site launched from the Home Screen, and only
// lets permission be requested from a user gesture — hence a button rather
// than asking on load.

function isStandalone() {
  return (
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true
  );
}

function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

function renderNotifyState(state) {
  const enabled = state === 'on';
  const control = $('btn-notify');
  control.setAttribute('aria-checked', String(enabled));
  control.setAttribute(
    'aria-label',
    `Notifications, ${state === 'home-screen' ? 'add to Home Screen' : state}`,
  );
  control.dataset.notificationState = state;
  $('notify-state').dataset.state = state;
}

async function refreshNotifyState() {
  if (!pushSupported()) {
    // Safari in a normal tab has no PushManager at all; keep the switch off and
    // expose the reason through its accessible label.
    renderNotifyState(isStandalone() ? 'unsupported' : 'home-screen');
    return;
  }

  if (Notification.permission === 'denied') {
    renderNotifyState('blocked');
    return;
  }

  const reg = await navigator.serviceWorker.getRegistration();
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  renderNotifyState(sub ? 'on' : 'off');
}

async function toggleNotifications() {
  if (!pushSupported()) {
    alert(
      isStandalone()
        ? 'This browser does not support web push notifications.'
        : 'iOS only allows notifications for apps added to the Home Screen.\n\nShare → Add to Home Screen, then open piweb from there.',
    );
    return;
  }

  // iOS only accepts the permission prompt while the tap's transient user
  // activation is still alive. Do this before awaiting service-worker setup or
  // subscription lookup, both of which previously consumed that activation.
  if (Notification.permission === 'denied') {
    await refreshNotifyState();
    return;
  }
  if (Notification.permission === 'default') {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      await refreshNotifyState();
      return;
    }
  }

  await navigator.serviceWorker.register('/sw.js');
  const reg = await navigator.serviceWorker.ready;
  const existing = await reg.pushManager.getSubscription();

  if (existing) {
    await api('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint: existing.endpoint }),
    }).catch(() => {});
    await existing.unsubscribe();
    await refreshNotifyState();
    return;
  }

  const { key } = await api('/api/push/key');
  if (!key) {
    alert('Server has no push key configured.');
    return;
  }

  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(key),
  });

  await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify(sub.toJSON()) });
  await refreshNotifyState();
}

$('btn-notify').addEventListener('click', () => {
  toggleNotifications().catch((err) => alert(err.message));
});

// ── settings + Pi subscriptions ─────────────────────────────────────────

let subscriptionPollTimer;
let autoScrollEnabled = readAutoScrollPreference();

function renderAutoScrollSetting() {
  $('messages').dataset.autoScroll = autoScrollEnabled ? 'on' : 'off';
  const toggle = $('btn-auto-scroll');
  toggle.setAttribute('aria-checked', String(autoScrollEnabled));
  toggle.setAttribute('aria-label', `自動捲動，${autoScrollEnabled ? '開啟' : '關閉'}`);
  toggle.querySelector('.settings-toggle').dataset.state = autoScrollEnabled ? 'on' : 'off';
}

$('btn-auto-scroll').addEventListener('click', () => {
  autoScrollEnabled = !autoScrollEnabled;
  saveAutoScrollPreference(autoScrollEnabled);
  if (!autoScrollEnabled) releaseComposerBottomLock();
  renderAutoScrollSetting();
});
renderAutoScrollSetting();

function stopSubscriptionPolling() {
  clearTimeout(subscriptionPollTimer);
  subscriptionPollTimer = undefined;
}

const SUBSCRIPTION_ACTIVE = ['pending', 'processing', 'waiting'];
// The worker claims a queued job within a second; this long means it is not running.
const SUBSCRIPTION_STALL_MS = 15_000;
// What the worker writes while a pasted code is fine so far; any other message
// on a waiting job explains why the last code failed.
const SUBSCRIPTION_CODE_WAITING = 'Waiting for authorization code';
const SUBSCRIPTION_CODE_CHECKING = ['Checking authorization code', 'Connecting to provider'];

// When this page first saw each job still queued, to notice a worker that is down.
const subscriptionPendingSince = new Map();
function subscriptionStalled(job) {
  if (job?.status !== 'pending') return false;
  if (!subscriptionPendingSince.has(job.id)) subscriptionPendingSince.set(job.id, Date.now());
  return Date.now() - subscriptionPendingSince.get(job.id) > SUBSCRIPTION_STALL_MS;
}

// A sign-in link pasted back instead of the code it leads to.
function looksLikeSignInLink(value) {
  return /^https?:\/\/[^/]*(claude\.ai|claude\.com|accounts\.google\.com)\/[^?]*(oauth\/authorize|o\/oauth2)/i.test(value);
}

// Cards whose sign-in is a browser link: the provider ends on a page that
// shows a code, which is pasted back here and relayed to the worker. A code
// that fails for a fixable reason keeps the sign-in waiting, with the reason
// shown under the field.
function pasteCodeCard(provider, connectedLabel) {
  const id = (part) => `subscription-${provider}-${part}`;
  return {
    status: id('status'),
    action: id('action'),
    panel: id('auth'),
    form: id('code-form'),
    input: id('code'),
    submit: id('submit'),
    progress: id('progress'),
    connectedLabel,
    jobId: '',
    renderPanel(job) {
      if (!job.authUrl) return false;
      const input = $(this.input);
      // A new sign-in gets a fresh field; polling never clears what is typed.
      if (this.jobId !== job.id) {
        this.jobId = job.id;
        input.value = '';
      }
      $(id('link')).href = job.authUrl;
      const checking = job.codeSubmitted || SUBSCRIPTION_CODE_CHECKING.includes(job.message);
      const notice = !checking && job.message && job.message !== SUBSCRIPTION_CODE_WAITING;
      input.disabled = checking;
      $(this.submit).disabled = checking;
      const progress = $(this.progress);
      progress.textContent = checking
        ? 'Checking code…'
        : notice
          ? job.message
          : 'Waiting for authorization code…';
      progress.classList.toggle('is-error', Boolean(notice));
      return true;
    },
  };
}

// One card per subscription. OpenAI Codex signs in with a device code;
// Claude (pi's `anthropic` provider) and Antigravity (the host's `agy` CLI)
// with a pasted code.
const subscriptionCards = {
  'openai-codex': {
    status: 'subscription-status',
    action: 'subscription-action',
    panel: 'subscription-device',
    connectedLabel: 'Connected to ChatGPT Plus / Pro',
    renderPanel(job) {
      if (!job.userCode || !job.verificationUri) return false;
      $('subscription-device-code').textContent = job.userCode;
      $('subscription-verification-link').href = job.verificationUri;
      $('subscription-progress').textContent = job.message || 'Waiting for authorization…';
      return true;
    },
  },
  anthropic: pasteCodeCard('anthropic', 'Connected to Claude Pro / Max'),
  agy: pasteCodeCard('agy', 'Connected to Google'),
};
const subscriptionState = {};

function renderSubscriptionStatus(provider, status) {
  const card = subscriptionCards[provider];
  const job = status.job;
  const active = Boolean(job && SUBSCRIPTION_ACTIVE.includes(job.status));
  const connected = Boolean(status.connected);
  subscriptionState[provider] = { connected, active };
  const action = $(card.action);
  const panel = $(card.panel);

  action.disabled = false;
  action.textContent = connected ? 'Disconnect' : active ? 'Cancel' : 'Connect';
  const failed = job?.status === 'failed' && job.error !== 'Cancelled';
  // A refused Disconnect leaves the card connected; say why it stayed.
  const refusedLogout = connected && failed && job.action === 'logout';
  const statusText = $(card.status);
  statusText.textContent = subscriptionStalled(job)
    ? 'The host worker is not answering — check that piweb-worker is running'
    : active
      ? job.action === 'logout'
        ? 'Disconnecting…'
        : 'Waiting for sign-in'
      : connected
        ? refusedLogout
          ? job.error || card.connectedLabel
          : card.connectedLabel
        : failed
          ? job.error || 'Sign-in failed'
          : 'Not connected';
  statusText.classList.toggle('is-error', Boolean((failed && !connected && !active) || subscriptionStalled(job)));

  const shown = active && card.renderPanel(job);
  const appearing = shown && panel.hidden;
  panel.hidden = !shown;
  // The code or link appears below Connect, under the fold on a phone; bring it up.
  if (appearing) panel.scrollIntoView({ block: 'nearest' });
  return active;
}

async function refreshSubscriptionStatus({ keepPolling = true } = {}) {
  stopSubscriptionPolling();
  const results = await Promise.all(
    Object.keys(subscriptionCards).map(async (provider) => {
      try {
        return renderSubscriptionStatus(provider, await api(`/api/subscriptions/${provider}`));
      } catch (error) {
        const card = subscriptionCards[provider];
        const status = $(card.status);
        status.textContent =
          error.status === undefined ? 'Could not reach Piweb — retrying…' : error.message;
        status.classList.add('is-error');
        $(card.action).disabled = false;
        // A sign-in in progress keeps polling through a dropped connection.
        return Boolean(subscriptionState[provider]?.active);
      }
    }),
  );
  // Keep polling while anything is active; otherwise slowly, so a sign-in made
  // on the host (or one that lapses) shows up while Settings stays open.
  if (keepPolling && $('settings-dialog').open) {
    subscriptionPollTimer = setTimeout(
      () => refreshSubscriptionStatus(),
      results.some(Boolean) ? 2000 : 15000,
    );
  }
}

// Settings slides in from the right and back out; Escape, the close button
// and a right drag all leave through settingsMotion.close().
const settingsMotion = createSettingsMotion({
  dialog: $('settings-dialog'),
  onClosed: stopSubscriptionPolling,
});

async function openSettings({ animate = true } = {}) {
  // The drawer stays put while Settings slides over it and closes once it is
  // hidden, so only one surface is ever moving.
  const covered = settingsMotion.open({ animate }).then(() => {
    if ($('settings-dialog').open) closeDrawer();
  });
  await Promise.all([
    covered,
    refreshNotifyState(),
    refreshSubscriptionStatus(),
    refreshModelDefaults(),
  ]);
}

// Programmatic closes (logout, leaving from Recently deleted) are immediate.
function closeSettings({ animate = false } = {}) {
  stopSubscriptionPolling();
  settingsMotion.close({ animate });
}

$('btn-settings').addEventListener('click', () => void openSettings());
$('btn-settings-close').addEventListener('click', () => closeSettings({ animate: true }));
$('settings-dialog').addEventListener('close', stopSubscriptionPolling);

for (const [provider, card] of Object.entries(subscriptionCards)) {
  $(card.action).addEventListener('click', async () => {
    const { connected, active } = subscriptionState[provider] ?? {};
    $(card.action).disabled = true;
    try {
      if (active) {
        await api(`/api/subscriptions/${provider}/cancel`, { method: 'POST' });
      } else {
        await api(`/api/subscriptions/${provider}`, { method: connected ? 'DELETE' : 'POST' });
      }
      await refreshSubscriptionStatus();
    } catch (error) {
      // 409: another tab or device already started one; show that one.
      if (error.status === 409) {
        await refreshSubscriptionStatus().catch(() => undefined);
        return;
      }
      $(card.status).textContent =
        error.status === undefined ? 'Could not reach Piweb; try again' : error.message;
      $(card.status).classList.add('is-error');
      $(card.action).disabled = false;
    }
  });
}

for (const [provider, card] of Object.entries(subscriptionCards)) {
  if (!card.form) continue;
  $(card.form).addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $(card.input);
    const progress = $(card.progress);
    const code = input.value.trim();
    const say = (message) => {
      progress.textContent = message;
      progress.classList.add('is-error');
    };
    if (!code) {
      say('Paste the code first.');
      input.focus();
      return;
    }
    if (looksLikeSignInLink(code)) {
      say('That is the sign-in link itself. Open it, approve, then paste the code it shows.');
      input.select();
      return;
    }
    if (code.length > 4096) {
      say('That is too long to be a code. Copy just the code and paste it again.');
      return;
    }
    $(card.submit).disabled = true;
    try {
      await api(`/api/subscriptions/${provider}/code`, {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      input.blur();
      await refreshSubscriptionStatus();
    } catch (error) {
      $(card.submit).disabled = false;
      if (error.status === undefined) {
        say('Could not reach Piweb. Check the connection, then Submit again.');
        return;
      }
      say(error.message);
      // 409: the sign-in ended (timed out, cancelled, host restarted).
      if (error.status === 409) await refreshSubscriptionStatus().catch(() => undefined);
    }
  });
}

$('subscription-device-code').addEventListener('click', async () => {
  const copied = await copyText($('subscription-device-code').textContent.trim());
  showToast(copied ? 'Device code copied' : 'Could not copy device code');
});

// Tapping a notification asks the open window to switch sessions. The worker
// is registered on every launch, not only with notifications: it is also what
// turns a launch that cannot reach Piweb into a reconnect page (see sw.js).
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type !== 'open-session' || !e.data.jid) return;
    if (e.data.jid === LIFE_JID) enterLifeMode();
    else openStandardSession(e.data.jid);
    closeDrawer();
  });
}

// ── unread tracking ──────────────────────────────────────────────────────
//
// "Replied but not yet read" is a per-device notion, so the high-water mark
// lives in localStorage rather than the database: reading a session on the
// phone should not clear the marker on a laptop.

const SEEN_KEY = 'piweb.seen';

function loadSeen() {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveSeen(seen) {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    // Private mode / quota — unread marks simply do not persist.
  }
}

/** True when this moved the mark forward (something was unread until now). */
function markSeen(jid, replyId) {
  if (!jid || !replyId) return false;
  const seen = loadSeen();
  if ((seen[jid] ?? 0) >= replyId) return false;
  seen[jid] = replyId;
  saveSeen(seen);
  return true;
}

function isUnread(session) {
  const seen = loadSeen();
  return session.lastReplyId > (seen[session.jid] ?? 0);
}

let sessionsRenderFrame = 0;
/** One list render per frame, outside the caller's stack (it re-syncs the Dashboard). */
function scheduleSessionsRender() {
  if (sessionsRenderFrame) return;
  sessionsRenderFrame = requestAnimationFrame(() => {
    sessionsRenderFrame = 0;
    renderSessions();
  });
}

// ── sessions ─────────────────────────────────────────────────────────────

function storedMode() {
  try {
    return localStorage.getItem(MODE_KEY) === 'life' ? 'life' : 'sessions';
  } catch {
    return 'sessions';
  }
}

function saveMode(mode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    // Presentation persistence is optional in private/quota-limited contexts.
  }
}

function setPresentationMode(mode, { persist = true } = {}) {
  state.mode = mode;
  if (persist) saveMode(mode);
  const life = mode === 'life';
  $('app').classList.toggle('life-mode', life);
  setLifeTag(null);
  $('btn-life-back').hidden = !life;
  $('btn-life-new-session').hidden = !life;
  // Session controls belong to a confirmed destination. Keep them unavailable
  // while the Life endpoint and event metadata are validating ownership.
  $('btn-status').hidden = true;
  $('btn-thinking').hidden = true;
  $('life-title-mark').hidden = !life;
  if (life) {
    if (typeof sessionDashboard !== 'undefined' && sessionDashboard.active) {
      sessionDashboard.setActive(false);
    }
    closeDrawer();
    closeTrash();
    closeModelSheet();
    closeThinkingSheet();
    closeMoreMenu();
    closeMediaSheet();
  }
  renderHeaderBadge();
}

function standardFallbackJid() {
  // A notification can successfully open a session before the background
  // session-list cache sees it. The successful event load, not list presence,
  // owns the return target; a failed later selection is handled by its caller.
  if (state.lastStandardJid) return state.lastStandardJid;
  return sessionsForDisplay()[0]?.jid ?? null;
}

/** Render the same truthful standard-mode shell boot shows when no session exists. */
function clearStandardSelection() {
  promptTurnScroll.clear();
  ++sessionSelectionGeneration;
  composerSecrets.clear();
  closeStream();
  closeSearch();
  state.activeJid = null;
  state.selectionPending = false;
  state.lifeSession = null;
  state.lastStandardJid = null;
  state.previewingDeleted = false;
  state.cursor = 0;
  state.oldest = 0;
  state.hasMore = false;
  state.loadingOlder = false;
  state.newest = 0;
  state.hasMoreNewer = false;
  state.loadingNewer = false;
  state.atLive = true;
  state.pendingQuote = '';
  $('btn-new-session').disabled = false;
  $('btn-trash').disabled = false;

  closeModelSheet();
  closeThinkingSheet();
  closeMoreMenu();
  closeMediaSheet();
  $('session-name').textContent = 'no session';
  $('session-name').tabIndex = 0;
  $('messages').textContent = '';
  renderPartial('');
  renderQuotePreview();
  setJumpLive(false);
  setBusy(false);
  $('deleted-banner').hidden = true;
  $('composer-wrap').hidden = false;
  for (const id of ['btn-model', 'btn-thinking', 'btn-status', 'btn-gpt-usage']) {
    $(id).hidden = false;
  }
  syncUsageButton();
  renderHeaderBadge();
  renderSessions();
}

function beginStandardNavigation({ preserveSwipePreview = false } = {}) {
  if (!preserveSwipePreview) cancelLifePreview();
  cancelDrawerDrag();
  const navigation = ++lifeNavigationGeneration;
  setPresentationMode('sessions');
  closeTrash();
  return navigation;
}

async function selectStandardCandidates(candidates, navigation) {
  const attempted = new Set();
  for (const jid of candidates) {
    if (!jid || attempted.has(jid)) continue;
    attempted.add(jid);
    if (navigation !== lifeNavigationGeneration) return false;
    try {
      const selected = await selectSession(jid, { navigation });
      if (navigation !== lifeNavigationGeneration) return false;
      if (selected) return true;
    } catch {
      // A remembered notification target may since have been deleted. Continue
      // through the current standard list before settling on an empty shell.
    }
  }
  if (navigation !== lifeNavigationGeneration) return false;
  clearStandardSelection();
  return false;
}

function standardSelectionCandidates(preferred) {
  return [preferred, ...sessionsForDisplay().map((session) => session.jid)];
}

async function restoreStandardAfterLifeFailure(navigation) {
  if (navigation !== lifeNavigationGeneration) return false;
  cancelDrawerDrag();
  setPresentationMode('sessions');
  return selectStandardCandidates(standardSelectionCandidates(standardFallbackJid()), navigation);
}

async function enterLifeMode({ preserveSwipePreview = false } = {}) {
  if (!preserveSwipePreview) cancelLifePreview();
  cancelDrawerDrag();
  // Re-entry can be generation recovery for an already visible Life session.
  // Retire its old shortcut before the endpoint resolves so no stale generation
  // can be submitted while ownership is being revalidated.
  $('btn-status').hidden = true;
  const navigation = ++lifeNavigationGeneration;
  const fallback = state.activeJid && state.activeJid !== LIFE_JID ? state.activeJid : null;
  if (fallback && state.sessions.some((s) => s.jid === fallback)) state.lastStandardJid = fallback;

  try {
    const life = await api('/api/life-session', { method: 'POST' });
    if (navigation !== lifeNavigationGeneration) return false;
    if (life?.jid !== LIFE_JID || life?.kind !== 'life' || !life?.generation) {
      throw new Error('Life endpoint returned an invalid singleton identity');
    }
    state.lifeSession = life;
    setPresentationMode('life', { persist: false });
    const selected = await selectSession(life.jid, {
      name: life.name,
      life: true,
      navigation,
    });
    if (!selected || navigation !== lifeNavigationGeneration) return false;
    saveMode('life');
    return true;
  } catch (err) {
    if (navigation !== lifeNavigationGeneration) return false;
    await restoreStandardAfterLifeFailure(navigation);
    return false;
  }
}

async function exitLifeMode({ preserveSwipePreview = false } = {}) {
  const navigation = beginStandardNavigation({ preserveSwipePreview });
  return selectStandardCandidates(standardSelectionCandidates(standardFallbackJid()), navigation);
}

async function openStandardSession(jid, ownedNavigation = null) {
  const navigation = ownedNavigation ?? beginStandardNavigation();
  if (navigation !== lifeNavigationGeneration) return false;
  setPresentationMode('sessions');
  // Notification targets can be newer than a background tab's cached list.
  // Try the exact JID, then the remembered/current standard candidates.
  return selectStandardCandidates(
    [jid, ...standardSelectionCandidates(standardFallbackJid())],
    navigation,
  );
}

async function openDeletedSession(jid, name) {
  const navigation = beginStandardNavigation();
  try {
    const selected = await selectSession(jid, { deleted: true, name, navigation });
    if (navigation !== lifeNavigationGeneration) return false;
    return selected;
  } catch {
    if (navigation !== lifeNavigationGeneration) return false;
    return selectStandardCandidates(standardSelectionCandidates(standardFallbackJid()), navigation);
  }
}

function syncSessionTitle(session) {
  if (state.selectionPending) return;
  if (
    session &&
    !state.previewingDeleted &&
    $('session-name-input').hidden &&
    state.renamingJid !== session.jid &&
    state.activeJid === session.jid
  ) {
    $('session-name').textContent = session.name;
  }
}

function applyImmediateSessionTitle(jid, name) {
  if (!name) return;
  const session = state.sessions.find((candidate) => candidate.jid === jid);
  if (!session) return;
  session.name = name;
  syncSessionTitle(session);
  renderSessions();
}

async function loadSessions() {
  const generation = ++sessionsLoadGeneration;
  const { sessions, thinkingDefaults, modelDefaults } = await api('/api/sessions');
  if (generation !== sessionsLoadGeneration) return false;
  state.sessions = sessions;
  if (thinkingDefaults) setThinkingDefaults(thinkingDefaults);
  if (modelDefaults) setModelDefaults(modelDefaults);
  // Boot opens the most recent session (standardFallbackJid).
  rememberBootJid(sessionsForDisplay()[0]?.jid);

  // The message response updates the active title immediately. Polling remains
  // the fallback for another tab and crash-recovered worker jobs, but never
  // overwrites an inline or drawer rename while the user is typing it.
  if (state.mode !== 'life' && !state.selectionPending) {
    syncSessionTitle(state.sessions.find((session) => session.jid === state.activeJid));
  }

  renderSessions();
  renderHeaderBadge();
  renderThinkingButton();
  return true;
}

/** Mirror the provider badge next to the title, so it is visible without opening the drawer. */
function renderHeaderBadge() {
  syncUsageButton();
  $('mi-commands-running').hidden = !isAgyCommandSession();
  syncBtwAvailability();
  const host = $('header-badge');
  host.textContent = '';
  if (state.mode === 'life') {
    host.hidden = true;
    return;
  }
  const session = state.sessions.find((s) => s.jid === state.activeJid);
  const badge = sessionBadge(session);
  if (!session || !badge || state.previewingDeleted) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  host.className = `provider-badge ${badge.kind}`;
  host.textContent = badge.label;
  host.title = session.runningModel || session.provider;
}

// Drawer order: most recently active session first, by the timestamp of its
// newest event (`lastActivity` = max(web_events.created_at) for the channel).
// Anything that touches a session — your message, pi's reply, a command's
// output — moves it up, so a session with a new message is at the top for free.
//
// Recomputed on every render, and `lastActivity` comes fresh from the 5s
// loadSessions poll (SSE only carries the open session), so a reply landing in
// a background session moves it up while the drawer is open.
//
// Timestamps are SQLite's 'YYYY-MM-DD HH:MM:SS' in UTC: fixed-width and
// zero-padded, so a plain string compare is a correct chronological compare and
// needs no Date parsing (which would also need the 'Z' fix — see CLAUDE.md).
// A session with no events yet was only just created, so it sorts newest.
function activityKey(session) {
  return session.lastActivity || '9999-12-31 23:59:59';
}

function sessionsForDisplay() {
  return state.sessions
    .map((session, index) => ({ session, index }))
    .sort(
      (a, b) => activityKey(b.session).localeCompare(activityKey(a.session)) || a.index - b.index,
    )
    .map((e) => e.session);
}

async function deleteSession(session) {
  if (deletingSessionJid || state.selectionPending || !session || session.kind === 'life') return;
  if (!confirm(`Move "${session.name}" to Recently deleted?`)) return;

  const navigation = beginStandardNavigation();
  const jid = session.jid;
  deletingSessionJid = jid;
  try {
    await api(`/api/sessions/${encodeURIComponent(jid)}`, { method: 'DELETE' });
  } catch (err) {
    if (navigation === lifeNavigationGeneration) alert(err.message);
    return;
  } finally {
    deletingSessionJid = null;
  }
  if (navigation !== lifeNavigationGeneration) return;

  void refreshTrashCount({ navigation });
  if (state.activeJid === jid) {
    state.activeJid = null;
    $('messages').textContent = '';
    $('session-name').textContent = 'no session';
    closeStream();
  }
  await loadSessions();
  if (navigation !== lifeNavigationGeneration) return;
  if (!state.activeJid) {
    await selectStandardCandidates(standardSelectionCandidates(standardFallbackJid()), navigation);
  }
}

// ── session row menu ──
//
// Holding a drawer row opens Rename / Delete anchored to it. The row keeps a
// highlight while open; the 5s session poll re-renders rows, so the open jid
// (not the DOM node) is the state. The menu is placed against the row on
// screen now, found by jid: a poll or busy change that re-renders the list
// during the hold leaves the held node detached, and its all-zero box put the
// menu in the top-left corner under the status bar (iPad, 2026-11-17).
let rowMenuJid = null;

function isRowMenuOpen() {
  return rowMenuJid !== null;
}

function openSessionRowMenu(jid) {
  const session = state.sessions.find((s) => s.jid === jid);
  if (!session || state.renamingJid) return;
  rowMenuJid = jid;
  const menu = $('session-row-menu');
  $('session-row-menu-title').textContent = session.name;
  $('srm-rename').disabled = state.selectionPending;
  $('srm-delete').disabled = state.selectionPending || Boolean(deletingSessionJid);
  $('srm-delete').setAttribute('aria-label', `Delete ${session.name}`);
  $('session-row-scrim').hidden = false;
  menu.hidden = false;
  for (const row of $('session-list').querySelectorAll('.session-item')) {
    row.classList.toggle('menu-open', row.dataset.jid === jid);
  }
  placeSessionRowMenu();
}

/** Under the open row when it fits, otherwise above it; never off-screen or over the list's header. */
function placeSessionRowMenu() {
  if (!isRowMenuOpen()) return;
  const list = $('session-list');
  const row = list.querySelector(`.session-item[data-jid="${CSS.escape(rowMenuJid)}"]`);
  const rect = row?.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) {
    // The row is gone (deleted, filtered) or not laid out: nothing to anchor to.
    closeSessionRowMenu();
    return;
  }
  const menu = $('session-row-menu');
  const viewportHeight = visibleHeight();
  const floor = Math.max(8, list.getBoundingClientRect().top);
  const height = menu.offsetHeight;
  const below = rect.bottom + 4;
  const top = below + height <= viewportHeight - 8 ? below : Math.max(floor, rect.top - height - 4);
  menu.style.top = `${top}px`;
  menu.style.left = `${Math.max(8, rect.left + 8)}px`;
  menu.style.right = 'auto';
}

function closeSessionRowMenu() {
  if (!isRowMenuOpen()) return;
  rowMenuJid = null;
  $('session-row-menu').hidden = true;
  $('session-row-scrim').hidden = true;
  for (const row of $('session-list').querySelectorAll('.session-item.menu-open')) {
    row.classList.remove('menu-open');
  }
}

$('session-row-scrim').addEventListener('click', closeSessionRowMenu);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSessionRowMenu();
});
$('srm-rename').addEventListener('click', () => {
  const session = state.sessions.find((s) => s.jid === rowMenuJid);
  closeSessionRowMenu();
  // Synchronous from the tap, so iOS raises the keyboard for the field.
  if (session) startListRename(session);
});
$('srm-delete').addEventListener('click', () => {
  const session = state.sessions.find((s) => s.jid === rowMenuJid);
  closeSessionRowMenu();
  if (session) void deleteSession(session);
});

/** Compact "how long ago" for a SQLite UTC stamp: now, 5m, 3h, 2d, then M/D. */
function activityAgo(stamp) {
  if (!stamp) return '';
  const then = new Date(`${stamp.replace(' ', 'T')}Z`);
  if (Number.isNaN(then.getTime())) return '';
  const minutes = Math.floor((Date.now() - then.getTime()) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return `${then.getMonth() + 1}/${then.getDate()}`;
}

// What the rendered rows show, so the 5s poll can leave an unchanged list alone.
let renderedSessionRows = '';

function sessionRowsKey(sessions) {
  return JSON.stringify([
    state.activeJid,
    rowMenuJid,
    state.selectionPending,
    state.renamingJid,
    sessions.map((s) => {
      const badge = sessionBadge(s);
      return [s.jid, s.name, s.kind, Boolean(s.busy), Boolean(s.subagentsBusy), isUnread(s),
        badge?.label, badge?.kind, s.runningModel || s.provider];
    }),
  ]);
}

/** The hover/long-press hint's "Active 5m ago": refreshed in place, no rebuild. */
function sessionRowTitle(session) {
  const when = activityAgo(session.lastActivity);
  const active = when === 'now' ? 'just now' : when.includes('/') ? when : `${when} ago`;
  return `${when ? `Active ${active} · ` : ''}Press and hold for Rename / Delete`;
}

function renderSessions(force = false) {
  const list = $('session-list');
  // The 5s session poll and busy-state updates must not replace an input while
  // someone is typing into it. The next render happens when the edit finishes.
  if (!force && state.renamingJid && list.querySelector('.session-name-edit')) return;
  // Rebuilding every row on each 5s poll, with nothing changed, cost a dropped
  // frame or more mid-scroll on a phone. Same rows: only the hints move on.
  const displayed = sessionsForDisplay();
  const key = sessionRowsKey(displayed);
  if (!force && key === renderedSessionRows && list.childElementCount === displayed.length) {
    for (const session of displayed) {
      const item = list.querySelector(`.session-item[data-jid="${CSS.escape(session.jid)}"]`);
      if (item && !state.renamingJid) item.title = sessionRowTitle(session);
    }
    if (typeof sessionDashboard !== 'undefined') sessionDashboard.syncSessions();
    return;
  }
  renderedSessionRows = key;
  list.textContent = '';

  if (state.sessions.length === 0) {
    const note = el('div', 'empty-note', 'No sessions yet.\nTap + to start one.');
    list.append(note);
    return;
  }

  for (const session of displayed) {
    const busy = Boolean(session.busy || session.subagentsBusy);
    const unread = !busy && isUnread(session);
    const item = el('div', 'session-item');
    item.classList.toggle('active', session.jid === state.activeJid);
    item.classList.toggle('unread', unread);
    item.classList.toggle('menu-open', session.jid === rowMenuJid);
    item.dataset.jid = session.jid;

    // The leading slot carries state, so the trailing edge stays quiet.
    // Busy and unread are different states: a spinner means pi is working
    // right now, the dot means it finished and you have not looked yet.
    const lead = el('span', 'session-lead');
    if (busy) {
      const spinner = el('span', 'work-spinner');
      spinner.title = session.subagentsBusy ? 'Subagent is working' : 'pi is working';
      lead.append(spinner);
    } else if (unread) {
      const dot = el('span', 'unread-dot');
      dot.title = 'New reply';
      lead.append(dot);
    } else {
      lead.append(el('span', 'hash', '#'));
    }
    item.append(lead);

    const body = el('div', 'session-body');
    if (state.renamingJid === session.jid) {
      const input = el('input', 'session-name-edit');
      input.value = state.renameDraft;
      input.maxLength = 80;
      input.setAttribute('aria-label', `Rename ${session.name}`);
      input.addEventListener('input', () => {
        if (state.renamingJid === session.jid) state.renameDraft = input.value;
      });
      input.addEventListener('click', (e) => e.stopPropagation());
      input.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          commitListRename(session.jid, true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          commitListRename(session.jid, false);
        }
      });
      input.addEventListener('blur', () => commitListRename(session.jid, true));
      body.append(input);
    } else {
      // One line: the name, then the model tag at the trailing edge. The list
      // is already newest-first, so recency lives in the tooltip, not the row.
      body.append(el('span', 'name', session.name));
      const sessionBadgeInfo = sessionBadge(session);
      if (sessionBadgeInfo) {
        const badge = el('span', `provider-badge ${sessionBadgeInfo.kind}`, sessionBadgeInfo.label);
        // The full model id is long; keep it to the tooltip/long-press.
        badge.title = session.runningModel || session.provider;
        body.append(badge);
      }
      // Rename (and delete again) also live behind a hold or right-click.
      item.title = sessionRowTitle(session);
      bindLongPress(
        item,
        () => {
          // A row being dragged into the dashboard is not asking for the menu.
          if (document.body.classList.contains('dashboard-pointer-dragging')) return;
          openSessionRowMenu(session.jid);
        },
        {
          // Mouse users get the same menu from right-click; a held mouse
          // button here is the start of a drag into the dashboard.
          shouldStart: (e) => e.pointerType !== 'mouse' && !e.target.closest?.('button'),
        },
      );
      item.addEventListener('contextmenu', (e) => {
        if (e.target.closest('input')) return;
        e.preventDefault();
        openSessionRowMenu(session.jid);
      });
    }
    item.append(body);

    // Delete sits at the trailing edge, after the dashboard toggle. It still
    // asks first and only moves the session to Recently deleted.
    const del = el('button', 'icon-btn del');
    del.type = 'button';
    del.disabled = state.selectionPending;
    del.title = 'Delete session';
    del.setAttribute('aria-label', `Delete ${session.name}`);
    del.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" /></svg>';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      await deleteSession(session);
    });
    item.append(del);

    item.addEventListener('click', (e) => {
      if (state.selectionPending || e.defaultPrevented || state.renamingJid === session.jid) return;
      if (typeof sessionDashboard !== 'undefined' && sessionDashboard.active) {
        // In the Dashboard a tap tiles the session and shows where it is.
        if (session.kind !== 'life') {
          sessionDashboard.revealSession(session.jid);
          closeDrawer();
          return;
        }
        sessionDashboard.setActive(false);
      }
      openStandardSession(session.jid);
      closeDrawer();
    });
    list.append(item);
  }
  // Rows can move under an open menu (a session with new activity sorts up).
  placeSessionRowMenu();
  if (typeof sessionDashboard !== 'undefined') sessionDashboard.syncSessions();
}

async function createSession() {
  if (state.selectionPending) return;
  // Open immediately. The worker replaces "New session" with a <=10-character
  // one-shot summary of the first prompt; no naming dialog and no chat context
  // is consumed by that auxiliary request.
  const navigation = beginStandardNavigation();
  const session = await api('/api/sessions', { method: 'POST' });
  if (navigation !== lifeNavigationGeneration) return;
  await loadSessions();
  if (navigation !== lifeNavigationGeneration) return;
  await openStandardSession(session.jid, navigation);
  if (navigation === lifeNavigationGeneration) closeDrawer();
}

async function selectSession(jid, opts = {}) {
  sessionFullscreen.exit({ animate: false });
  closeLightbox();
  cameraComposer.close();
  btwWorkspace.reset();
  subagentsView.close();
  commandsRunningView.close();
  const selection = ++sessionSelectionGeneration;
  const navigation = opts.navigation ?? lifeNavigationGeneration;
  if (jid !== state.activeJid) composerSecrets.clear();
  const previewingDeleted = Boolean(opts.deleted);
  closeStream();
  state.selectionPending = true;
  state.renamingJid = null;
  state.renameDraft = '';
  $('btn-new-session').disabled = true;
  $('btn-trash').disabled = true;
  state.cursor = 0;
  state.oldest = 0;
  state.hasMore = false;
  state.loadingOlder = false;
  state.newest = 0;
  state.hasMoreNewer = false;
  state.loadingNewer = false;
  state.atLive = true;
  closeSearch();
  // A trashed or Life channel is not in the standard session list, so its name
  // is supplied by the owner that selected it.
  const session = state.sessions.find((s) => s.jid === jid);
  const lifeName = jid === LIFE_JID ? state.lifeSession?.name || 'Life' : null;
  commitRename(false);
  $('session-name').textContent = opts.name || session?.name || lifeName || jid;
  $('session-name').tabIndex = -1;
  promptTurnScroll.clear();
  $('messages').textContent = '';
  state.pendingQuote = '';
  renderQuotePreview();
  $('deleted-banner').hidden = true;
  $('composer-wrap').hidden = true;
  for (const id of ['btn-model', 'btn-thinking', 'btn-status', 'btn-gpt-usage']) {
    $(id).hidden = true;
  }
  closeModelSheet();
  closeThinkingSheet();
  closeMoreMenu();
  closeMediaSheet();
  renderPartial('');
  renderSessions();

  // Only the newest page; older history is pulled in as the user scrolls up.
  const requestedLifeGeneration = jid === LIFE_JID ? state.lifeSession?.generation : undefined;
  const {
    events,
    busy,
    hasMore,
    partial,
    session: sessionMeta,
  } = await api(
    withLifeGeneration(
      `/api/sessions/${encodeURIComponent(jid)}/events?limit=${PAGE_SIZE}`,
      jid,
      requestedLifeGeneration,
    ),
  );
  if (selection !== sessionSelectionGeneration || navigation !== lifeNavigationGeneration)
    return false;

  const exactMetadata = sessionMeta?.jid === jid;
  const confirmedDestination = opts.life
    ? jid === LIFE_JID &&
      exactMetadata &&
      sessionMeta.kind === 'life' &&
      sessionMeta.generation === requestedLifeGeneration &&
      sessionMeta.generation === state.lifeSession?.generation &&
      sessionMeta.deleted === false
    : previewingDeleted
      ? jid !== LIFE_JID &&
        exactMetadata &&
        sessionMeta.kind === 'standard' &&
        sessionMeta.deleted === true
      : jid !== LIFE_JID &&
        exactMetadata &&
        sessionMeta.kind === 'standard' &&
        sessionMeta.deleted === false;
  if (!confirmedDestination) {
    throw new Error('Session metadata does not match the requested destination');
  }

  state.activeJid = jid;
  state.selectionPending = false;
  $('btn-new-session').disabled = false;
  $('btn-trash').disabled = false;
  state.previewingDeleted = previewingDeleted;
  $('session-name').textContent = sessionMeta.name || opts.name || session?.name || jid;
  $('session-name').tabIndex = state.mode === 'life' ? -1 : 0;
  renderHeaderBadge();
  renderThinkingButton();
  $('deleted-banner').hidden = !previewingDeleted;
  $('composer-wrap').hidden = previewingDeleted;
  const settingsHidden = previewingDeleted || state.mode === 'life';
  for (const id of ['btn-model', 'btn-gpt-usage']) {
    $(id).hidden = settingsHidden;
  }
  $('btn-thinking').hidden = previewingDeleted;
  $('btn-status').hidden = previewingDeleted;
  syncUsageButton();

  for (const event of events) appendEvent(event, false);
  renderPartial(partial?.content ?? '');
  const openedSession = state.sessions.find((s) => s.jid === jid);
  if (jid !== LIFE_JID && !previewingDeleted) {
    // The events endpoint can succeed before polling refreshes state.sessions
    // (for example, a notification for a newly restored session). Preserve
    // that confirmed standard destination and mark the loaded tail as read.
    state.lastStandardJid = jid;
    markSeen(jid, Math.max(openedSession?.lastReplyId ?? 0, events[events.length - 1]?.id ?? 0));
  }
  renderSessions();
  state.oldest = events.length > 0 ? events[0].id : 0;
  state.newest = events.length > 0 ? events[events.length - 1].id : 0;
  state.hasMore = Boolean(hasMore);
  state.hasMoreNewer = false;
  state.atLive = true;
  setJumpLive(false);
  renderTopSentinel();
  setBusy(busy);
  scrollToBottom(true);
  openStream(selection, jid);
  return true;
}

const PAGE_SIZE = 50;

/**
 * Prepend one page of older events, keeping the viewport visually still.
 *
 * Inserting above the scroll position would otherwise jump the content down by
 * the height of whatever was added, so the scroll offset is re-anchored by the
 * change in scrollHeight — the standard trick, and the reason this measures
 * before and after the DOM insert.
 */
async function loadOlder() {
  if (
    state.selectionPending ||
    state.loadingOlder ||
    !state.hasMore ||
    !state.activeJid ||
    !state.oldest
  )
    return;
  const selection = sessionSelectionGeneration;
  const jid = state.activeJid;
  const oldest = state.oldest;
  state.loadingOlder = true;
  setTopSentinel('loading');

  try {
    const { events, hasMore } = await api(
      withLifeGeneration(
        `/api/sessions/${encodeURIComponent(jid)}/events?before=${oldest}&limit=${PAGE_SIZE}`,
        jid,
      ),
    );
    if (selection !== sessionSelectionGeneration || state.activeJid !== jid) return;

    const messages = $('messages');
    const heightBefore = messages.scrollHeight;
    const topBefore = messages.scrollTop;
    const viewportTop = messages.getBoundingClientRect().top;
    const viewportAnchor = Array.from(messages.children).find((node) => {
      if (node.id === 'top-sentinel') return false;
      return node.getBoundingClientRect().bottom > viewportTop + 1;
    });
    const anchorTopBefore = viewportAnchor?.getBoundingClientRect().top;
    // Piweb compensates this prepend explicitly below. Temporarily exclude the
    // same mutation from native scroll anchoring so momentum cannot apply a
    // second, one-row correction; restore it next frame for lazy media reflow.
    const previousOverflowAnchor = messages.style.overflowAnchor;
    messages.style.overflowAnchor = 'none';
    requestAnimationFrame(() => {
      messages.style.overflowAnchor = previousOverflowAnchor;
    });

    // Build detached, then insert in one go so layout is touched once.
    const frag = document.createDocumentFragment();
    for (const event of events) frag.append(buildEventNode(event));
    const anchor = $('top-sentinel');
    messages.insertBefore(frag, anchor ? anchor.nextSibling : messages.firstChild);

    if (events.length > 0) state.oldest = events[0].id;
    state.hasMore = Boolean(hasMore);

    if (viewportAnchor?.isConnected && anchorTopBefore != null) {
      messages.scrollTop += viewportAnchor.getBoundingClientRect().top - anchorTopBefore;
    } else {
      messages.scrollTop = topBefore + (messages.scrollHeight - heightBefore);
    }
  } finally {
    if (selection === sessionSelectionGeneration && state.activeJid === jid) {
      state.loadingOlder = false;
      renderTopSentinel();
    }
  }
}

/** A marker row at the top: "load more" affordance, spinner, or start-of-history. */
function renderTopSentinel() {
  const messages = $('messages');
  let sentinel = $('top-sentinel');
  if (!sentinel) {
    sentinel = el('div', 'top-sentinel');
    sentinel.id = 'top-sentinel';
    sentinel.addEventListener('click', loadOlder);
    messages.prepend(sentinel);
  }
  setTopSentinel(state.hasMore ? 'more' : 'start');
}

function setTopSentinel(mode) {
  const sentinel = $('top-sentinel');
  if (!sentinel) return;
  sentinel.textContent =
    mode === 'loading'
      ? 'Loading older messages…'
      : mode === 'more'
        ? 'Load older messages'
        : 'Beginning of this session';
  sentinel.className = `top-sentinel${mode === 'start' ? ' start' : ''}`;
}

/** Page forward — only needed after a jump has detached the view from the tail. */
async function loadNewer() {
  // Only relevant while detached: at the live tail, SSE already appends.
  if (state.selectionPending || state.atLive || state.loadingNewer || !state.hasMoreNewer) return;
  if (!state.activeJid || !state.newest) return;
  const selection = sessionSelectionGeneration;
  const jid = state.activeJid;
  const newest = state.newest;
  state.loadingNewer = true;
  try {
    const { events, hasMoreNewer } = await api(
      withLifeGeneration(
        `/api/sessions/${encodeURIComponent(jid)}/events?after=${newest}&limit=${PAGE_SIZE}`,
        jid,
      ),
    );
    if (selection !== sessionSelectionGeneration || state.activeJid !== jid) return;
    const messages = $('messages');
    const frag = document.createDocumentFragment();
    for (const event of events) frag.append(buildEventNode(event));
    messages.append(frag);
    if (events.length > 0) state.newest = events[events.length - 1].id;
    state.hasMoreNewer = Boolean(hasMoreNewer);
    if (!state.hasMoreNewer) {
      // Caught up with the tail: resume live appends.
      state.atLive = true;
      state.cursor = Math.max(state.cursor, state.newest);
      setJumpLive(false);
    }
  } finally {
    if (selection === sessionSelectionGeneration && state.activeJid === jid) {
      state.loadingNewer = false;
    }
  }
}

// Scrolling near either end pages history in, Discord-style (120Hz ProMotion optimized).
let appScrollRaf = 0;
$('messages').addEventListener(
  'scroll',
  () => {
    if (appScrollRaf) return;
    appScrollRaf = requestAnimationFrame(() => {
      appScrollRaf = 0;
      const m = $('messages');
      if (shouldLoadOlderHistory(m)) loadOlder();
      if (!state.atLive && m.scrollHeight - m.scrollTop - m.clientHeight < 300) loadNewer();
      // Layout shifts are guarded while the mobile keyboard opens; later unguarded
      // scrolls still release the lock for keyboard/scrollbar navigation.
      if (shouldReleaseComposerBottomLock()) releaseComposerBottomLock();
      if (state.atLive) setJumpLive(!isNearBottom());
    });
  },
  { passive: true },
);

// Compared with the button itself, not a cached last value: transcript updates
// (settleTranscriptUpdate, jumpToLatest) toggle it directly, and a stale cache
// left the pill up after the reader was back at the newest message.
function setJumpLive(show) {
  const visible = Boolean(show);
  const button = $('jump-live');
  if (button.classList.contains('visible') !== visible) button.classList.toggle('visible', visible);
}

async function reopenActiveTail() {
  const jid = state.activeJid;
  if (state.selectionPending || !jid) return false;
  if (state.mode !== 'life') {
    return state.previewingDeleted
      ? openDeletedSession(jid, $('session-name').textContent || jid)
      : openStandardSession(jid);
  }

  cancelDrawerDrag();
  const navigation = ++lifeNavigationGeneration;
  try {
    const selected = await selectSession(jid, {
      name: state.lifeSession?.name || 'Life',
      life: true,
      navigation,
    });
    if (navigation !== lifeNavigationGeneration) return false;
    return selected;
  } catch {
    if (navigation !== lifeNavigationGeneration) return false;
    return restoreStandardAfterLifeFailure(navigation);
  }
}

$('jump-live').addEventListener('click', () => {
  promptTurnScroll.clear();
  if (!state.atLive && state.activeJid) {
    void reopenActiveTail();
    return;
  }
  jumpToLatest($('messages'), $('jump-live'));
});

// ── search ───────────────────────────────────────────────────────────────

let searchTimer;

function openSearch() {
  if (state.selectionPending) return;
  $('search-panel').hidden = false;
  $('search-input').focus();
}

function closeSearch() {
  searchOwnershipGeneration += 1;
  $('search-panel').hidden = true;
  $('search-input').value = '';
  $('search-results').textContent = '';
  clearTimeout(searchTimer);
}

$('btn-search-close').addEventListener('click', closeSearch);

$('search-input').addEventListener('input', () => {
  searchOwnershipGeneration += 1;
  clearTimeout(searchTimer);
  // Debounced: every keystroke would otherwise scan the session's rows.
  searchTimer = setTimeout(runSearch, 250);
});

async function runSearch() {
  if (state.selectionPending) return;
  const q = $('search-input').value.trim();
  const results = $('search-results');
  if (!state.activeJid || q.length < 2) {
    results.textContent = '';
    return;
  }
  const search = ++searchOwnershipGeneration;
  const selection = sessionSelectionGeneration;
  const jid = state.activeJid;

  const { hits } = await api(
    withLifeGeneration(
      `/api/sessions/${encodeURIComponent(jid)}/search?q=${encodeURIComponent(q)}`,
      jid,
    ),
  );
  if (
    search !== searchOwnershipGeneration ||
    selection !== sessionSelectionGeneration ||
    state.activeJid !== jid
  )
    return;

  results.textContent = '';
  if (hits.length === 0) {
    results.append(el('div', 'search-empty', `No matches for "${q}"`));
    return;
  }

  for (const hit of hits) {
    const row = el('div', 'search-hit');
    const meta = el('div', 'hit-meta');
    meta.append(el('span', 'hit-who', hitLabel(hit)));
    meta.append(el('span', null, timeLabel(hit.createdAt)));
    row.append(meta);

    const text = el('div', 'hit-text');
    highlight(text, hit.snippet, q);
    row.append(text);

    row.addEventListener('click', () => jumpTo(hit.id));
    results.append(row);
  }
}

function hitLabel(hit) {
  if (hit.kind === 'message') return hit.role === 'user' ? 'You' : 'pi';
  return hit.role || hit.kind;
}

/** Mark occurrences of `q` without ever assigning HTML from stored content. */
function highlight(container, text, q) {
  const lower = text.toLowerCase();
  const needle = (q ?? '').toLowerCase();
  // An empty needle makes indexOf return the search position forever, so the
  // loop below would never advance — an infinite loop that freezes the tab.
  if (!needle) {
    container.append(document.createTextNode(text));
    return;
  }
  let i = 0;
  while (true) {
    const at = lower.indexOf(needle, i);
    if (at === -1) break;
    if (at > i) container.append(document.createTextNode(text.slice(i, at)));
    container.append(el('mark', null, text.slice(at, at + needle.length)));
    i = at + needle.length;
  }
  container.append(document.createTextNode(text.slice(i)));
}

/** Load a window centred on an event, scroll to it and flash it. */
async function jumpTo(id, { block = 'center' } = {}) {
  if (state.selectionPending || !state.activeJid) return;
  const selection = sessionSelectionGeneration;
  const jid = state.activeJid;

  const { events, hasMore, hasMoreNewer, busy } = await api(
    withLifeGeneration(
      `/api/sessions/${encodeURIComponent(jid)}/events?around=${id}&limit=${PAGE_SIZE}`,
      jid,
    ),
  );
  if (selection !== sessionSelectionGeneration || state.activeJid !== jid) return;

  const messages = $('messages');
  messages.textContent = '';
  const nodes = new Map();
  for (const event of events) {
    const node = buildEventNode(event);
    nodes.set(event.id, node);
    messages.append(node);
  }

  state.oldest = events.length > 0 ? events[0].id : 0;
  state.newest = events.length > 0 ? events[events.length - 1].id : 0;
  state.hasMore = Boolean(hasMore);
  state.hasMoreNewer = Boolean(hasMoreNewer);
  // Detached from the tail unless the window happens to reach it.
  state.atLive = !state.hasMoreNewer;
  setJumpLive(!state.atLive);
  setBusy(busy);
  renderTopSentinel();

  const target = nodes.get(id);
  if (target) {
    // At the top edge, rounded up as the pinned prompt places a row: a
    // fraction below would leave a sliver of the pin over it.
    if (block === 'start') {
      messages.scrollTop += Math.ceil(
        target.getBoundingClientRect().top - messages.getBoundingClientRect().top,
      );
    } else target.scrollIntoView({ block });
    target.classList.add('jump-target');
    setTimeout(() => target.classList.remove('jump-target'), 2200);
  }
  closeSearch();
}

// ── header shortcuts: model / new / stop ─────────────────────────────────

/** Enqueue one of the piscord commands and let its result land in the transcript. */
async function runQuickCommand(command, args = {}, explicitJid = null) {
  const jid = typeof explicitJid === 'string' && explicitJid ? explicitJid : state.activeJid;
  if (!jid || (!explicitJid && (state.selectionPending || state.previewingDeleted))) return false;
  const lifeGeneration = jid === LIFE_JID ? state.lifeSession?.generation : undefined;
  try {
    await api(`/api/sessions/${encodeURIComponent(jid)}/commands`, {
      method: 'POST',
      body: JSON.stringify({ command, args, ...(command.endsWith('-usage') ? { source: 'toolbar' } : {}), ...(lifeGeneration ? { lifeGeneration } : {}) }),
    });
    return true;
  } catch (err) {
    if (state.mode === 'life' && jid === LIFE_JID) await enterLifeMode();
    alert(err.message);
    return false;
  }
}

function newPiSession() {
  runQuickCommand('pi new');
}

function canReplaceLife() {
  return (
    !state.selectionPending &&
    state.mode === 'life' &&
    state.activeJid === LIFE_JID &&
    !$('btn-life-new-session').disabled
  );
}

async function newLifeSession() {
  await replaceLifeSession();
}

/**
 * ⋯ → Delete session in Life: the same rotation as New Life, after which the
 * old conversation, now an ordinary session, goes to Recently deleted like
 * any deleted session (restorable) instead of staying in Sessions.
 */
async function deleteLifeSession() {
  if (!canReplaceLife()) return;
  if (!confirm('Move this Life conversation to Recently deleted? Life starts over empty.')) return;
  await replaceLifeSession({ trash: true });
}

async function replaceLifeSession({ trash = false } = {}) {
  if (!canReplaceLife()) return;

  const navigation = lifeNavigationGeneration;
  const generation = state.lifeSession?.generation;
  const newestReadEvent = state.newest;
  const button = $('btn-life-new-session');
  button.disabled = true;

  try {
    const result = await archiveLifeWithoutWaiting(generation, navigation);
    if (!result) return;
    if (navigation !== lifeNavigationGeneration || state.mode !== 'life') return;
    if (
      result?.life?.jid !== LIFE_JID ||
      result.life.kind !== 'life' ||
      !result.life.generation ||
      !result?.archived?.jid ||
      result.archived.jid === LIFE_JID ||
      result.archived.kind !== 'standard'
    ) {
      throw new Error('New Life endpoint returned invalid session identities');
    }

    markSeen(result.archived.jid, newestReadEvent);
    let trashError = null;
    if (trash) {
      await api(`/api/sessions/${encodeURIComponent(result.archived.jid)}`, {
        method: 'DELETE',
      }).catch((err) => (trashError = err));
    }
    state.lifeSession = result.life;
    const selected = await selectSession(LIFE_JID, {
      name: result.life.name,
      life: true,
      navigation,
    });
    if (!selected || navigation !== lifeNavigationGeneration) return;
    // The archived conversation appears in Sessions (or the trash) immediately;
    // the regular poll remains a fallback if this refresh happens to fail offline.
    await loadSessions().catch(() => false);
    if (trash) void refreshTrashCount({ navigation });
    // Life has started over either way; the old conversation is not lost.
    if (trashError) alert(`The old Life conversation stayed in Sessions: ${trashError.message}`);
  } catch (err) {
    if (navigation !== lifeNavigationGeneration) return;
    // The archive may have committed even when its response was lost. Always
    // re-enter through the canonical endpoint so the UI cannot keep showing an
    // old transcript while web:life now belongs to the empty replacement.
    await enterLifeMode();
    alert(err.message);
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

const LIFE_BUSY_ERROR = 'Life session still has active or queued work';
const LIFE_ARCHIVE_WAIT_MS = 20_000;

/**
 * New Life is not held up by a running Life turn: stop it (Pi keeps what it
 * already wrote, and the worker then releases the Life parent at once), and
 * archive as soon as the worker lets go. The stopped conversation moves to the
 * Sessions list like any other New Life.
 */
async function archiveLifeWithoutWaiting(generation, navigation) {
  const deadline = Date.now() + LIFE_ARCHIVE_WAIT_MS;
  let stopped = false;
  for (;;) {
    try {
      return await api('/api/life-session/new', {
        method: 'POST',
        body: JSON.stringify({ generation }),
      });
    } catch (err) {
      if (err.message !== LIFE_BUSY_ERROR || Date.now() > deadline) throw err;
    }
    if (navigation !== lifeNavigationGeneration || state.mode !== 'life') return null;
    if (!stopped) {
      stopped = true;
      $('btn-life-new-session').setAttribute('aria-busy', 'true');
      await api(`/api/sessions/${encodeURIComponent(LIFE_JID)}/commands`, {
        method: 'POST',
        body: JSON.stringify({ command: 'pi stop', args: {}, lifeGeneration: generation }),
      }).catch(() => undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
}

$('btn-stop').addEventListener('click', () => runQuickCommand('pi stop'));
$('btn-life-new-session').addEventListener('click', () => void newLifeSession());

$('btn-status').addEventListener('click', () => runQuickCommand('pi status'));
// The usage button reports the agent the session actually runs on: an agy model
// draws on Antigravity's Gemini quota, not the ChatGPT/Codex rate limit, so
// showing GPT usage there would answer a question the user did not ask.
function usageCommandForSession(targetJid = state.activeJid) {
  const session = state.sessions.find((item) => item.jid === targetJid);
  const model = String(session?.model || '').trim().toLowerCase();
  // Route by execution provider, not the word "Claude": AGY-hosted Claude
  // consumes Antigravity quota rather than the host Claude Code subscription.
  const provider = model.includes('/') ? model.split('/')[0] : session?.provider;
  if (provider === 'agy') return 'agy-usage';
  if (provider === 'claude-code') return 'claude-usage';
  return 'gpt-usage';
}

function syncUsageButton() {
  const command = usageCommandForSession();
  const button = $('btn-gpt-usage');
  button.title = `/${command}`;
  const label = command === 'claude-usage' ? 'Claude' : command === 'agy-usage' ? 'agy' : 'GPT';
  button.setAttribute('aria-label', `Show ${label} usage`);
}

$('btn-gpt-usage').addEventListener('click', () => runQuickCommand(usageCommandForSession()));

// ── overflow menu ────────────────────────────────────────────────────────
//
// Search / new session / delete live behind a ⋯ button instead of sitting in the
// topbar, which was crowding the session title. Each row names the slash
// command it runs, so the menu also teaches the typed form.

function isMenuOpen() {
  return !$('more-menu').hidden;
}

// A user message that is one known slash command (`/claude-usage`, `/pi model x`)
// is a command echo, not a prompt. `/until <goal>` hands pi a goal, so it counts
// as a prompt.
function isCommandEchoText(text) {
  const line = String(text || '').trim();
  if (!line.startsWith('/') || line.includes('\n')) return false;
  const raw = line.slice(1);
  return state.commands.some(
    (command) =>
      command.name !== 'until goal' && (raw === command.name || raw.startsWith(`${command.name} `)),
  );
}
createPromptPin({
  scroller: $('messages'),
  isCommand: isCommandEchoText,
  // A long press on a prompt that is not loaded: its page, prompt at the top.
  jumpToEvent: (id) => jumpTo(id, { block: 'start' }),
  // The turn being read began before the oldest loaded page: find its prompt.
  getEarlier: () => {
    if (!state.activeJid || state.selectionPending || !state.hasMore || !state.oldest) return null;
    const jid = state.activeJid;
    const oldest = state.oldest;
    return {
      key: `${jid}:${sessionSelectionGeneration}:${state.lifeSession?.generation || ''}:${oldest}`,
      load: async () => {
        let before = oldest;
        for (let page = 0; page < 5 && before; page++) {
          const { events = [], hasMore } = await api(
            withLifeGeneration(
              `/api/sessions/${encodeURIComponent(jid)}/events?before=${before}&limit=200`,
              jid,
            ),
          );
          const prompt = events.findLast(
            (event) => event.kind === 'message' && event.role === 'user' && !isCommandEchoText(event.content),
          );
          if (prompt) return { prompt: prompt.content || '', id: prompt.id };
          if (!hasMore || !events.length) break;
          before = Math.min(...events.map((event) => event.id));
        }
        return { prompt: '', id: 0 };
      },
    };
  },
});
const btwWorkspace = createBtwWorkspace({
  api,
  getSession: () => state.activeJid && !state.selectionPending ? {
    jid: state.activeJid,
    key: `${state.activeJid}:${sessionSelectionGeneration}:${state.lifeSession?.generation || ''}`,
    readOnly: state.previewingDeleted || state.mode === 'life',
  } : null,
  isAvailable: () => isBtwSession(),
  notify: (message) => showToast(message),
  buildMessage: (message) => buildEventNode({
    kind: 'message', role: message.role, content: message.content,
    createdAt: message.createdAt || new Date().toISOString(), files: [],
  }),
  // The side answer streams through the same renderer as the main reply.
  streamRich: (target, text, { complete = false, follow } = {}) =>
    updateStreamingRich(target, text, {
      complete,
      beforeAppend: follow?.before,
      afterAppend: follow?.after,
    }),
  canReuseRich: canReuseStreamingRich,
});
let subagentsTargetJid = null;
const subagentsView = createSubagentsView({
  api,
  buildEventNode,
  getParent: () => {
    const jid = subagentsTargetJid || (state.activeJid && !state.selectionPending ? state.activeJid : null);
    return jid
      ? {
          key: `${jid}:${sessionSelectionGeneration}:${state.lifeSession?.generation || ''}`,
          url: withLifeGeneration(`/api/sessions/${encodeURIComponent(jid)}/subagents`, jid),
        }
      : null;
  },
});
onMenuItem('mi-subagents', () => {
  subagentsTargetJid = null;
  subagentsView.open();
});
let commandsRunningTargetJid = null;
const commandsRunningView = createCommandsRunningView({
  api,
  getParent: () => {
    const jid = commandsRunningTargetJid || (state.activeJid && !state.selectionPending ? state.activeJid : null);
    return jid
      ? {
          key: `${jid}:${sessionSelectionGeneration}:${state.lifeSession?.generation || ''}`,
          url: withLifeGeneration(`/api/sessions/${encodeURIComponent(jid)}/commands-running`, jid),
        }
      : null;
  },
});
// Komorebi voice input. Panes register while the Dashboard is being built, so
// the target resolves through a reference set once it exists.
let dashboardForVoice = null;
const voiceIme = createVoiceIme({
  resolveTarget: () => (dashboardForVoice?.active && dashboardForVoice.composerTextarea()) || $('input'),
});
const sessionDashboard = createSessionDashboard({
  app: $('app'),
  voiceIme,
  drawer: $('drawer'),
  sessionList: $('session-list'),
  main: document.querySelector('.main'),
  api,
  getSessions: () => sessionsForDisplay(),
  getThinkingDefault: () => state.thinkingDefaults.standard,
  getCommands: () => state.commands,
  getModels: () => state.models,
  getSessionBadge: (session) => sessionBadge(session),
  usageCommandForSession: (jid) => usageCommandForSession(jid),
  isAgyCommandSession: (jid) => isAgyCommandSession(jid),
  isBtwSession: (jid) => isBtwSession(jid),
  isCommandEchoText,
  buildEventNode,
  streamRich: updateStreamingRich,
  canReuseRich: canReuseStreamingRich,
  trySendCommand,
  runQuickCommand: (command, args, jid) => runQuickCommand(command, args, jid),
  onOpenModelSheet: (jid) => void openModelSheet(jid),
  onOpenThinkingSheet: (jid) => openThinkingSheet(jid),
  onOpenMediaSheet: (jid) => void openMediaSheet(jid),
  onOpenSubagents: (jid) => {
    subagentsTargetJid = jid;
    subagentsView.open();
  },
  onOpenCommandsRunning: (jid) => {
    if (isAgyCommandSession(jid)) {
      commandsRunningTargetJid = jid;
      commandsRunningView.open();
    }
  },
  onDeleteSession: (session) => void deleteSession(session),
  onReloadSessions: () => loadSessions(),
  createHotKeywords,
  createPromptPin,
  prepareImageUpload,
  readCompressionPreference,
  IMAGE_COMPRESSION_KEY,
  sendJsonWithUploadProgress,
  showUploadProgress,
  hideUploadProgress,
  quotePreview,
  copyText,
  openLightbox: (url, urls, target) => openLightbox(url, urls, target),
  onSelectSingleSession: (jid) => {
    void openStandardSession(jid);
  },
  // A pane read in the Dashboard clears its row's dot now, not at the next poll.
  onMarkSeen: (jid, replyId) => {
    if (markSeen(jid, replyId)) scheduleSessionsRender();
  },
  isUnread: (jid, replyId) => isUnread({ jid, lastReplyId: replyId }),
  onApplySessionTitle: (jid, name) => applyImmediateSessionTitle(jid, name),
  showToast: (msg) => showToast(msg),
  isAutoScrollEnabled: () => autoScrollEnabled,
  attachmentLimitProblem: (attachments, options) =>
    attachmentLimitProblem(attachments, uploadLimits, options),
});
dashboardForVoice = sessionDashboard;
// The drawer's host readings, also in the Dashboard header wherever it has room.
systemMetricsMonitor.addView(mountMetricsStrip(document.getElementById('dashboard-host-metrics')));

// Settings → Dashboard: per browser, on unless turned off.
let dashboardEnabled = readDashboardPreference();
function renderDashboardSetting() {
  sessionDashboard.setEnabled(dashboardEnabled);
  const toggle = $('btn-dashboard-enabled');
  toggle.setAttribute('aria-checked', String(dashboardEnabled));
  toggle.setAttribute('aria-label', `Dashboard，${dashboardEnabled ? '開啟' : '關閉'}`);
  toggle.querySelector('.settings-toggle').dataset.state = dashboardEnabled ? 'on' : 'off';
}
$('btn-dashboard-enabled').addEventListener('click', () => {
  dashboardEnabled = !dashboardEnabled;
  saveDashboardPreference(dashboardEnabled);
  renderDashboardSetting();
});
renderDashboardSetting();
// The same long-press selection in every Dashboard pane: on touch the panes'
// transcripts are user-select:none like the chat's, so without it a pane's
// text could not be selected and quoted at all.
const clearChatSelection = clearCustomSelection;
const clearPaneSelection = bindCustomSelection($('dashboard-grid'), $('custom-selection-overlay'), {
  scope: '.dashboard-pane-messages',
  onSelection: (text, rect, scroller) => {
    customSelectionActive = true;
    showSelectionActions(text, rect, scroller.closest('.dashboard-pane')?.dataset.jid || null);
  },
  onClear: () => {
    customSelectionActive = false;
    hideSelectionActions();
  },
});
clearCustomSelection = () => {
  clearChatSelection();
  clearPaneSelection();
};
// Dashboard panes re-render their transcripts too: re-home a player embedded
// in one, as for the chat above.
new MutationObserver(() => streamPlayer.relocate()).observe($('dashboard-view'), {
  childList: true,
  subtree: true,
});
function isAgyCommandSession(targetJid = state.activeJid) {
  if (!targetJid) return false;
  if (targetJid === state.activeJid && (state.mode === 'life' || state.selectionPending || state.previewingDeleted)) return false;
  const session = state.sessions.find((item) => item.jid === targetJid);
  if (!session) return false;
  const model = String(session.model || '').trim().toLowerCase();
  if (model) return model.startsWith('agy/') || model.startsWith('claude-code/');
  return session.provider === 'agy' || session.provider === 'claude-code' || String(session.runningModel || '').toLowerCase().startsWith('agy/') || String(session.runningModel || '').toLowerCase().startsWith('claude-code/');
}
// BTW is pi-btw in the persistent Pi RPC session, Claude Code's own /btw for
// a Claude Code session, or agy's own /btw for an AGY session (the worker
// picks by the model). Life, a pending selection and a trashed preview have none.
function isBtwSession(targetJid = state.activeJid) {
  if (!targetJid) return false;
  return !(targetJid === state.activeJid && (state.mode === 'life' || state.selectionPending || state.previewingDeleted));
}
function syncBtwAvailability() {
  const available = isBtwSession();
  $('mi-btw').hidden = !available;
  btwWorkspace.refresh();
  if (!available && btwWorkspace.isSide()) btwWorkspace.close();
}
onMenuItem('mi-commands-running', () => {
  if (isAgyCommandSession()) {
    commandsRunningTargetJid = null;
    commandsRunningView.open();
  }
});

function openMoreMenu() {
  syncBtwAvailability();
  $('mi-commands-running').hidden = !isAgyCommandSession();
  // Follow the header buttons' own visibility; CSS shows these only on phones.
  $('mi-status').hidden = $('btn-status').hidden;
  $('mi-usage').hidden = $('btn-gpt-usage').hidden;
  $('mi-usage-cmd').textContent = `/${usageCommandForSession()}`;
  const life = state.mode === 'life';
  $('more-menu').hidden = false;
  $('menu-scrim').hidden = false;
  $('btn-more').setAttribute('aria-expanded', 'true');
  // Life keeps transcript browsing and may rotate to a fresh Pi context, but
  // never exposes channel-list, clear, model, thinking, or cwd controls. Its
  // Delete session trashes the current conversation and starts Life over.
  // A trashed session is frozen: only Search still makes sense.
  $('mi-sessions').hidden = life;
  $('mi-new-chat').hidden = life;
  $('mi-new-chat').disabled = state.previewingDeleted;
  $('mi-delete').disabled = life
    ? !canReplaceLife()
    : Boolean(deletingSessionJid) || state.selectionPending || state.previewingDeleted;
}

function closeMoreMenu() {
  $('more-menu').hidden = true;
  $('menu-scrim').hidden = true;
  $('btn-more').setAttribute('aria-expanded', 'false');
}

bindThemeToggle($('btn-theme'));

$('btn-more').addEventListener('click', () => {
  if (isMenuOpen()) closeMoreMenu();
  else openMoreMenu();
});
$('menu-scrim').addEventListener('click', closeMoreMenu);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (isMenuOpen()) closeMoreMenu();
  if (!$('media-sheet').hidden) closeMediaSheet();
});

/** Wire a menu row: always dismiss first, so the action never runs under an open menu. */
function onMenuItem(id, action) {
  $(id).addEventListener('click', () => {
    closeMoreMenu();
    action();
  });
}

// ── media gallery ──
//
// Everything visual the session produced, on one screen. It lives behind ⋯
// rather than the topbar because it is a browse action, not something reached
// mid-conversation, and the transcript only ever holds the pages scrolled in.

function closeMediaSheet() {
  ++mediaOwnershipGeneration;
  $('media-sheet').hidden = true;
}

async function openMediaSheet(explicitJid = null) {
  const jid = typeof explicitJid === 'string' && explicitJid ? explicitJid : state.activeJid;
  if (!jid || (!explicitJid && state.selectionPending)) return;
  const ownership = ++mediaOwnershipGeneration;

  const grid = $('media-grid');
  const note = $('media-note');
  grid.textContent = '';
  note.textContent = 'Loading…';
  $('media-sheet').hidden = false;

  let items = [];
  try {
    ({ items } = await api(
      withLifeGeneration(`/api/sessions/${encodeURIComponent(jid)}/media`, jid),
    ));
  } catch {
    if (
      ownership === mediaOwnershipGeneration &&
      (explicitJid || state.activeJid === jid) &&
      !$('media-sheet').hidden
    ) {
      note.textContent = 'Could not load media for this session.';
    }
    return;
  }

  if (
    ownership !== mediaOwnershipGeneration ||
    (!explicitJid && state.activeJid !== jid) ||
    $('media-sheet').hidden
  ) {
    return;
  }

  if (items.length === 0) {
    note.textContent = 'No images or videos in this session yet.';
    return;
  }

  // Oldest first, like the transcript and the album opened from a chat tap.
  const album = items
    .filter((i) => i.type === 'image' || i.type === 'video')
    .map((i) => i.url)
    .reverse();
  note.textContent = `${items.length} ${items.length === 1 ? 'item' : 'items'}`;

  // Video and audio share one oldest-first playlist in the stream player.
  const playlist = items.filter((i) => i.type === 'video' || i.type === 'audio').reverse();
  const frag = document.createDocumentFragment();
  for (const item of items) {
    frag.append(buildMediaTile(item, album, playlist));
  }
  grid.append(frag);
}

function buildMediaTile(item, album, playlist) {
  const tile = el('button', 'media-tile');
  tile.type = 'button';
  tile.title = item.name;
  tile.setAttribute('aria-label', `${item.type}: ${item.name}`);

  if (item.type === 'image') {
    const img = document.createElement('img');
    img.src = item.url;
    img.alt = item.name;
    img.loading = 'lazy';
    // A file purged from disk should leave a readable tile, not a broken icon.
    img.addEventListener('error', () => {
      img.remove();
      tile.prepend(el('span', 'media-fallback', item.name));
    });
    tile.append(img);
  } else if (item.type === 'video') {
    const video = document.createElement('video');
    video.src = item.url;
    // metadata only: a grid of fully buffered videos would be a lot of traffic
    // for something the user has not opened yet.
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    tile.append(video);
    tile.append(el('span', 'media-badge', 'VIDEO'));
  } else {
    tile.append(el('span', 'media-fallback', item.name));
    tile.append(el('span', 'media-badge', 'AUDIO'));
  }

  if (item.type !== 'image') {
    tile.dataset.streamUrl = item.url;
    tile.dataset.streamType = item.type;
  }
  tile.addEventListener('click', () => {
    if (item.type === 'image') {
      closeMediaSheet();
      openLightbox(item.url, album);
    } else {
      streamPlayer.play(item, playlist);
      // A video needs the screen; music can keep playing while browsing.
      if (item.type === 'video') closeMediaSheet();
    }
  });

  return tile;
}

$('btn-media-close').addEventListener('click', closeMediaSheet);
$('media-sheet').addEventListener('click', (e) => {
  if (e.target === $('media-sheet')) closeMediaSheet();
});

onMenuItem('mi-btw', () => { if (isBtwSession()) { cameraComposer.close(); btwWorkspace.open(); } });
onMenuItem('mi-status', () => runQuickCommand('pi status'));
onMenuItem('mi-usage', () => runQuickCommand(usageCommandForSession()));
onMenuItem('mi-sessions', openDrawer);
onMenuItem('mi-media', () => openMediaSheet());
onMenuItem('mi-search', () => openSearch());
onMenuItem('mi-new-chat', newPiSession);
onMenuItem('mi-delete', deleteActiveSession);

// ── model sheet ──

let modelSheetTargetJid = null;

function currentModelRef(targetJid = modelSheetTargetJid || state.activeJid) {
  const session = state.sessions.find((s) => s.jid === targetJid);
  return session ? session.model : '';
}

async function openModelSheet(explicitJid = null) {
  const targetJid = typeof explicitJid === 'string' && explicitJid ? explicitJid : state.activeJid;
  if (!targetJid || (!explicitJid && (state.selectionPending || state.previewingDeleted))) return;
  modelSheetTargetJid = targetJid;
  closeThinkingSheet();
  $('model-sheet').hidden = false;
  syncSheetHeight();
  $('model-search').value = '';
  const list = $('model-list');
  list.textContent = '';
  $('model-note').textContent = 'Loading…';

  const { models } = await api('/api/models').catch(() => ({ models: [] }));
  state.models = models;

  if (models.length === 0) {
    $('model-note').textContent =
      'No models published yet — the worker refreshes this list every 10 minutes.';
    return;
  }

  renderModelList('');

  // Only auto-focus with a real keyboard: on touch this would throw up the
  // on-screen keyboard and cover the list the user came here to read.
  if (!isTouch()) $('model-search').focus();
}

/** Filter across ref, display name and provider so any of them can be typed. */
function modelMatches(model, query) {
  if (!query) return true;
  const haystack = `${model.ref} ${model.name ?? ''} ${model.provider ?? ''}`.toLowerCase();
  return query.split(/\s+/).every((term) => haystack.includes(term));
}

function renderModelList(query) {
  const list = $('model-list');
  list.textContent = '';

  const targetJid = modelSheetTargetJid || state.activeJid;
  const current = currentModelRef(targetJid);
  const q = query.trim().toLowerCase();
  const matches = state.models.filter((m) => modelMatches(m, q));

  // No model of its own: Settings' default for ordinary sessions, else Pi's.
  const fallback = effectiveStandardDefault() || state.modelDefaults.piDefault;
  $('model-note').textContent = q
    ? `${matches.length} of ${state.models.length} models`
    : current
      ? `This session uses ${current}.`
      : fallback
        ? `This session follows the default, ${fallback}.`
        : 'This session follows the gateway default.';

  // "Gateway default" is an action, not a model, so it is hidden once the user
  // is filtering for something specific.
  if (!q) {
    const reset = el('button', `model-item${current ? '' : ' current'}`);
    reset.type = 'button';
    reset.append(el('span', 'm-ref', 'Gateway default'));
    reset.append(el('span', 'm-tag', 'reset'));
    reset.addEventListener('click', async () => {
      closeModelSheet();
      await runQuickCommand('pi reset-model', {}, targetJid);
      setTimeout(loadSessions, 900);
    });
    list.append(reset);
  }

  if (matches.length === 0) {
    list.append(el('div', 'search-empty', `No model matches "${query.trim()}"`));
    return;
  }

  // A long unfiltered list would build 345 rows every keystroke; cap it and say
  // so, rather than silently truncating.
  const shown = matches.slice(0, 120);
  for (const model of shown) {
    const item = el('button', `model-item${model.ref === current ? ' current' : ''}`);
    item.type = 'button';

    const ref = el('span', 'm-ref');
    highlight(ref, model.ref, q);
    item.append(ref);

    if (model.provider) {
      const badge = providerBadgeFor(model.provider, model.ref);
      item.append(badge);
    }
    if (model.reasoning) item.append(el('span', 'm-tag', 'reasoning'));

    item.addEventListener('click', async () => {
      closeModelSheet();
      await runQuickCommand('pi model', { model: model.ref }, targetJid);
      // `pi model` round-trips through the worker's control queue, so the new
      // override lands some unpredictable moment later. Poll briefly until the
      // badge actually reflects the pick rather than guessing a single delay.
      awaitOverride(targetJid, model.ref);
    });
    list.append(item);
  }

  if (matches.length > shown.length) {
    list.append(
      el('div', 'search-empty', `+${matches.length - shown.length} more — keep typing to narrow`),
    );
  }
}

/**
 * Reload sessions until the chosen model shows up as the session's override,
 * so the badge tracks the pick. Bounded, and stops early once it matches; if
 * the command failed the badge simply stays as it was.
 */
async function awaitOverride(jid, ref, attempts = 6) {
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, 400));
    await loadSessions();
    const session = state.sessions.find((s) => s.jid === jid);
    if (session && session.model === ref) {
      // Switching to or away from an agy model changes which quota the usage
      // button should report, so re-sync it the moment the override lands.
      syncUsageButton();
      return;
    }
  }
}

/**
 * The Anthropic API (billed per token), apart from the Claude Code
 * subscription's OPUS/SONNET/HAIKU: same family names with an "API:" prefix.
 * Mirrors providerBadge() on the server.
 */
function anthropicBadge(modelRef = '') {
  const id = modelRef.toLowerCase();
  const family = ['opus', 'sonnet', 'haiku', 'fable'].find((name) => id.includes(name)) || 'claude';
  return { label: `API:${family.toUpperCase()}`, kind: 'claude' };
}

/**
 * A session's badge. The server sends it, but an Anthropic API session is
 * labelled here too, so the label does not wait on a web image rebuild.
 */
function sessionBadge(session) {
  if (session?.provider === 'anthropic') return anthropicBadge(session.runningModel || '');
  // A web tier older than the 'agy' kind files agy under the grey 'other'.
  if (session?.provider === 'agy' && session.badge) return { ...session.badge, kind: 'agy' };
  return session?.badge || null;
}

/** Same labels the session badges use, so the two views agree. */
function providerBadgeFor(provider, modelRef = '') {
  // The Codex GPT-5.6 line has three variants (Terra/Sol/Luna); show which one
  // rather than a flat "GPT", mirroring providerBadge() on the server.
  if (provider === 'openai-codex') {
    const id = modelRef.toLowerCase();
    if (id.includes('astra')) return el('span', 'provider-badge astra', 'ASTRA');
    if (id.includes('terra')) return el('span', 'provider-badge terra', 'TERRA');
    if (id.includes('sol')) return el('span', 'provider-badge sol', 'SOL');
    if (id.includes('luna')) return el('span', 'provider-badge luna', 'LUNA');
  }
  if (provider === 'claude-code') {
    const id = modelRef.toLowerCase();
    if (id.includes('opus')) return el('span', 'provider-badge claude', 'OPUS');
    if (id.includes('sonnet')) return el('span', 'provider-badge claude', 'SONNET');
    if (id.includes('haiku')) return el('span', 'provider-badge claude', 'HAIKU');
    if (id.includes('fable')) return el('span', 'provider-badge claude', 'FABLE');
    return el('span', 'provider-badge claude', 'CLAUDE');
  }
  if (provider === 'anthropic') {
    const { label, kind } = anthropicBadge(modelRef);
    return el('span', `provider-badge ${kind}`, label);
  }
  const map = {
    nvim: ['NV', 'nv'],
    'openai-codex': ['GPT', 'gpt'],
    'local-llama': ['LOCAL', 'local'],
    'ollama-gemma': ['LOCAL', 'local'],
    'ollama-lfm2': ['LOCAL', 'local'],
    ds4: ['LOCAL', 'local'],
    gemini: ['GEM', 'gem'],
    agy: ['AGY', 'agy'],
    modelcorp: ['KIMI', 'kimi'],
    'claude-code': ['CLAUDE', 'claude'],
    xai: ['XAI', 'xai'],
    openrouter: ['OR', 'or'],
    sakana: ['SAK', 'sak'],
  };
  const [label, kind] = map[provider] ?? [provider.slice(0, 5).toUpperCase(), 'other'];
  return el('span', `provider-badge ${kind}`, label);
}

function closeModelSheet() {
  modelSheetTargetJid = null;
  $('model-sheet').hidden = true;
}

let modelFilterTimer;
$('model-search').addEventListener('input', () => {
  clearTimeout(modelFilterTimer);
  // Debounced: rebuilding the list on every keystroke over 345 models is
  // needless work on a phone.
  modelFilterTimer = setTimeout(() => renderModelList($('model-search').value), 120);
});

$('model-search').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    if ($('model-search').value) {
      $('model-search').value = '';
      renderModelList('');
    } else {
      closeModelSheet();
    }
  }
});

$('btn-model').addEventListener('click', () => openModelSheet());
$('btn-model-close').addEventListener('click', closeModelSheet);
$('model-sheet').addEventListener('click', (e) => {
  if (e.target === $('model-sheet')) closeModelSheet();
});

// ── thinking level sheet ─────────────────────────────────────────────────

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const THINKING_DESCRIPTIONS = {
  off: 'No extended thinking',
  minimal: 'Fastest, for simple requests',
  low: 'Light reasoning',
  medium: 'Balanced speed and depth',
  high: 'Deep reasoning for harder work',
  xhigh: 'Extended high reasoning',
  max: 'Maximum model-supported effort',
};

function setLifeTag(tag) {
  state.lifeTag = tag;
  if (!$('life-tags').children.length) renderLifeTags();
  for (const button of $('life-tags').children) {
    button.setAttribute('aria-pressed', String(button.dataset.label === tag?.label));
  }
  // Called during boot, before the module-level `input` binding exists.
  $('input').placeholder = tag?.placeholder || DEFAULT_INPUT_PLACEHOLDER;
}

function renderLifeTags() {
  const wrap = $('life-tags');
  wrap.replaceChildren();
  for (const tag of LIFE_TAGS) {
    const button = el('button', 'life-tag', tag.label);
    button.type = 'button';
    button.dataset.label = tag.label;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      setLifeTag(state.lifeTag?.label === tag.label ? null : tag);
      $('input').focus();
    });
    wrap.append(button);
  }
}

let thinkingSheetTargetJid = null;

function currentThinkingLevel(targetJid = thinkingSheetTargetJid || state.activeJid) {
  // A session with no level of its own runs with its mode's default (Settings);
  // Life's built-in one is low.
  if (targetJid === LIFE_JID) {
    return state.lifeSession?.thinking || state.thinkingDefaults.life || 'low';
  }
  const session = state.sessions.find((s) => s.jid === targetJid);
  return session?.thinking || state.thinkingDefaults.standard || '';
}

// ── default thinking per mode (Settings) ─────────────────────────────────

const thinkingDefaultSelects = {
  life: $('thinking-default-life'),
  standard: $('thinking-default-standard'),
};

for (const select of Object.values(thinkingDefaultSelects)) {
  for (const level of THINKING_LEVELS) select.append(new Option(level, level));
}

function setThinkingDefaults(defaults) {
  state.thinkingDefaults = { life: defaults.life || '', standard: defaults.standard || '' };
  for (const [mode, select] of Object.entries(thinkingDefaultSelects)) {
    const level = state.thinkingDefaults[mode] || (mode === 'life' ? 'low' : '');
    // With no PI_THINKING (or before the worker publishes it) ordinary
    // sessions follow Pi's own default: shown as an extra first option.
    let runtime = select.querySelector('option[value=""]');
    if (!level && !runtime) {
      runtime = new Option('Pi 預設', '');
      select.prepend(runtime);
    } else if (level && runtime) {
      runtime.remove();
    }
    select.value = level;
  }
  renderThinkingButton();
}

for (const [mode, select] of Object.entries(thinkingDefaultSelects)) {
  select.addEventListener('change', async () => {
    const level = select.value;
    if (!level) return;
    try {
      const { defaults } = await api('/api/thinking-defaults', {
        method: 'POST',
        body: JSON.stringify({ mode, level }),
      });
      setThinkingDefaults(defaults);
      sessionDashboard.syncSessions();
    } catch (err) {
      setThinkingDefaults(state.thinkingDefaults);
      alert(err.message);
    }
  });
}

// ── default model per mode (Settings) ────────────────────────────────────

const modelDefaultSelects = {
  life: $('model-default-life'),
  standard: $('model-default-standard'),
};
let modelDefaultsRendered = '';

/** Life runs on Pi only: agy and Claude Code models hand the turn to another CLI. */
function isPiModelRef(ref) {
  return !/^(agy|claude-code)\//i.test(String(ref || '').trim());
}

/**
 * The model an ordinary session with no model of its own runs on, as the
 * worker decides: Settings' default while the catalog offers it (an empty
 * catalog cannot tell), else '' = Pi's default.
 */
function effectiveStandardDefault() {
  const { standard } = state.modelDefaults;
  const offered = state.models.length === 0 || state.models.some((m) => m.ref === standard);
  return standard && offered ? standard : '';
}

function modelLabel(ref) {
  return state.models.find((m) => m.ref === ref)?.name || ref;
}

function setModelDefaults(defaults) {
  state.modelDefaults = {
    life: defaults.life || '',
    standard: defaults.standard || '',
    piDefault: defaults.piDefault || '',
  };
  renderModelDefaults();
}

/**
 * Both selects from the published catalog: Pi's default first, then the models
 * by provider. Rebuilt only when something changed, so polling never resets a
 * picker the user has open.
 */
function renderModelDefaults({ force = false } = {}) {
  const key = JSON.stringify([state.modelDefaults, state.models.map((m) => [m.ref, m.name])]);
  if (!force && key === modelDefaultsRendered) return;
  modelDefaultsRendered = key;
  const { piDefault } = state.modelDefaults;
  for (const [mode, select] of Object.entries(modelDefaultSelects)) {
    const chosen = state.modelDefaults[mode];
    const models = state.models.filter((m) => mode !== 'life' || isPiModelRef(m.ref));
    select.textContent = '';
    select.append(new Option(piDefault ? `Pi 預設：${modelLabel(piDefault)}` : 'Pi 預設', ''));
    // A model the catalog no longer offers stays visible, so the row never
    // reads as Pi's default while the worker quietly falls back to it.
    if (chosen && !models.some((m) => m.ref === chosen)) {
      select.append(new Option(`${chosen}（目前不能用，先用 Pi 預設）`, chosen));
    }
    const groups = new Map();
    for (const model of models) {
      if (!groups.has(model.provider)) {
        const group = document.createElement('optgroup');
        group.label = model.provider;
        groups.set(model.provider, group);
      }
      groups.get(model.provider).append(new Option(model.name || model.ref, model.ref));
    }
    select.append(...groups.values());
    select.value = chosen;
  }
}

/** Settings shows the catalog as the worker last published it. */
async function refreshModelDefaults() {
  const { models } = await api('/api/models').catch(() => ({ models: null }));
  if (models) state.models = models;
  renderModelDefaults();
}

for (const [mode, select] of Object.entries(modelDefaultSelects)) {
  select.addEventListener('change', async () => {
    try {
      const { defaults } = await api('/api/model-defaults', {
        method: 'POST',
        body: JSON.stringify({ mode, model: select.value }),
      });
      setModelDefaults(defaults);
      // Sessions following the default show its badge from the next listing.
      await loadSessions();
      sessionDashboard.syncSessions();
    } catch (err) {
      renderModelDefaults({ force: true });
      alert(err.message);
    }
  });
}

function renderThinkingButton() {
  const button = $('btn-thinking');
  const current = currentThinkingLevel(state.activeJid);
  button.dataset.level = current || 'default';
  const label = current || 'runtime default';
  button.title = `Thinking: ${label}`;
  button.setAttribute('aria-label', `Choose thinking level. Current: ${label}`);
}

function openThinkingSheet(explicitJid = null) {
  const targetJid = typeof explicitJid === 'string' && explicitJid ? explicitJid : state.activeJid;
  if (!targetJid || (!explicitJid && (state.selectionPending || state.previewingDeleted))) return;
  thinkingSheetTargetJid = targetJid;
  closeModelSheet();
  $('thinking-sheet').hidden = false;
  syncSheetHeight();
  renderThinkingList(targetJid);
}

function currentSessionModelInfo(targetJid = thinkingSheetTargetJid || state.activeJid) {
  const session = state.sessions.find((s) => s.jid === targetJid);
  if (!session) return undefined;
  const ref = (session.model || session.runningModel || '').trim().toLowerCase();
  if (!ref) return undefined;
  return (
    state.models.find((m) => String(m.ref || '').toLowerCase() === ref) ||
    state.models.find((m) => String(m.id || '').toLowerCase() === ref) ||
    state.models.find((m) => `${m.provider || ''}/${m.id || ''}`.toLowerCase() === ref) ||
    state.models.find((m) => m.id && ref.endsWith(`/${String(m.id).toLowerCase()}`))
  );
}

function supportedThinkingLevelsForCurrentSession(targetJid = thinkingSheetTargetJid || state.activeJid) {
  const model = currentSessionModelInfo(targetJid);
  if (!model) return undefined;
  if (Array.isArray(model.supportedThinkingLevels) && model.supportedThinkingLevels.length > 0) {
    return model.supportedThinkingLevels;
  }
  if (!model.reasoning) {
    return ['off'];
  }
  const levels = ['off', 'minimal', 'low', 'medium', 'high'];
  if (model.supportsXhigh) levels.push('xhigh');
  return levels;
}

function renderThinkingList(targetJid = thinkingSheetTargetJid || state.activeJid) {
  const list = $('thinking-list');
  const current = currentThinkingLevel(targetJid);
  const supported = supportedThinkingLevelsForCurrentSession(targetJid);
  const currentModel = currentSessionModelInfo(targetJid);
  const modelName = currentModel?.name || currentModel?.id;
  list.textContent = '';
  const unsupportedCurrent = current && supported && !supported.includes(current);
  $('thinking-note').textContent = unsupportedCurrent
    ? `Configured effort ${current} is unavailable for this model. Choose a supported level.`
    : current
      ? `This session uses ${current}.`
      : 'This session follows the pi runtime default.';

  for (const level of THINKING_LEVELS) {
    const isSupported = !supported || supported.includes(level);
    const isCurrent = isSupported && level === current;
    const item = el(
      'button',
      `thinking-item${isCurrent ? ' current' : ''}${!isSupported ? ' blocked' : ''}`,
    );
    item.type = 'button';
    item.dataset.level = level;

    if (!isSupported) {
      item.disabled = true;
      item.setAttribute('aria-disabled', 'true');
      item.title = modelName
        ? `${level} is not supported by ${modelName}`
        : `${level} is not supported by this model`;
    }

    const copy = el('span', 'thinking-copy');
    copy.append(el('span', 'thinking-name', level));
    const desc = isSupported
      ? THINKING_DESCRIPTIONS[level]
      : (modelName ? `Not supported by ${modelName}` : 'Not supported by this model');
    copy.append(el('span', `thinking-description${!isSupported ? ' blocked-desc' : ''}`, desc));
    item.append(copy);

    if (!isSupported) {
      const badge = el('span', 'thinking-item-pill blocked', 'Unavailable');
      item.append(badge);
    }

    if (isSupported) {
      item.addEventListener('click', async () => {
        const jid = targetJid || state.activeJid;
        closeThinkingSheet();
        const sent =
          jid && jid !== state.activeJid
            ? await runQuickCommand('pi thinking', { level }, jid)
            : await runQuickCommand('pi thinking', { level });
        if (!sent) return;
        if (jid === LIFE_JID && state.activeJid === jid && state.lifeSession) {
          state.lifeSession.thinking = level;
          renderThinkingButton();
          return;
        }
        await awaitThinkingOverride(jid, level);
      });
    }
    list.append(item);
  }
}

async function awaitThinkingOverride(jid, level, attempts = 6) {
  for (let i = 0; i < attempts; i++) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    await loadSessions();
    const session = state.sessions.find((s) => s.jid === jid);
    if (session?.thinking === level) return;
  }
}

function closeThinkingSheet() {
  thinkingSheetTargetJid = null;
  $('thinking-sheet').hidden = true;
}

$('btn-thinking').addEventListener('click', () => openThinkingSheet());
$('btn-thinking-close').addEventListener('click', closeThinkingSheet);
$('thinking-sheet').addEventListener('click', (e) => {
  if (e.target === $('thinking-sheet')) closeThinkingSheet();
});

// ── rename ───────────────────────────────────────────────────────────────

function startListRename(session) {
  if (state.selectionPending) return;
  state.renamingJid = session.jid;
  state.renameDraft = session.name;
  renderSessions(true);
  const input = $('session-list').querySelector('.session-name-edit');
  if (input) {
    input.focus();
    input.select();
  }
}

async function commitListRename(jid, save) {
  if (state.renamingJid !== jid) return;
  const selection = sessionSelectionGeneration;
  if (state.selectionPending) {
    state.renamingJid = null;
    state.renameDraft = '';
    renderSessions(true);
    return;
  }

  const session = state.sessions.find((s) => s.jid === jid);
  const name = state.renameDraft.trim();
  state.renamingJid = null;
  state.renameDraft = '';

  if (!save || !name || name === session?.name) {
    renderSessions();
    return;
  }

  // Optimistic so Enter feels instant; loadSessions below replaces it with the
  // server's canonical (length-limited) value or rolls it back after an error.
  if (session) session.name = name;
  if (state.activeJid === jid && !state.previewingDeleted) $('session-name').textContent = name;
  renderSessions();

  try {
    await api(`/api/sessions/${encodeURIComponent(jid)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
    await loadSessions();
  } catch (err) {
    alert(err.message);
    await loadSessions().catch(() => {});
  }

  const saved = state.sessions.find((s) => s.jid === jid);
  if (
    !state.selectionPending &&
    selection === sessionSelectionGeneration &&
    saved &&
    state.activeJid === jid &&
    !state.previewingDeleted
  ) {
    $('session-name').textContent = saved.name;
  }
}

function startRename() {
  if (
    state.selectionPending ||
    !state.activeJid ||
    state.previewingDeleted ||
    state.mode === 'life'
  )
    return;
  const label = $('session-name');
  const input = $('session-name-input');
  input.value = label.textContent;
  label.hidden = true;
  input.hidden = false;
  input.focus();
  input.select();
}

async function commitRename(save) {
  const label = $('session-name');
  const input = $('session-name-input');
  if (input.hidden) return;

  const jid = state.activeJid;
  const name = input.value.trim();
  input.hidden = true;
  label.hidden = false;

  // Empty or unchanged: silently keep what was there rather than erroring.
  if (!save || !name || name === label.textContent) return;

  label.textContent = name;
  try {
    await api(`/api/sessions/${encodeURIComponent(jid)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
    await loadSessions();
  } catch (err) {
    alert(err.message);
    await loadSessions();
    const session = state.sessions.find((s) => s.jid === jid);
    if (!state.selectionPending && session && state.activeJid === jid) {
      label.textContent = session.name;
    }
  }
}

$('session-name').addEventListener('click', startRename);
$('session-name').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    startRename();
  }
});
$('session-name-input').addEventListener('keydown', (e) => {
  // Same IME rule as the composer: Enter/Escape belong to the input method
  // while a composition is in flight, not to the rename.
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    commitRename(true);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    commitRename(false);
  }
});
$('session-name-input').addEventListener('blur', () => commitRename(true));

$('btn-new-session').addEventListener('click', createSession);
$('btn-life-back').addEventListener('click', openSessionsFromLife);

async function deleteActiveSession() {
  if (state.mode === 'life') return deleteLifeSession();
  if (state.selectionPending || !state.activeJid || state.previewingDeleted) return;
  // Event metadata, not the 5s list cache, proves the active destination. Use
  // the rendered confirmed name so notification-opened sessions remain deletable.
  await deleteSession({
    jid: state.activeJid,
    name: $('session-name').textContent.trim() || state.activeJid,
    kind: 'standard',
  });
}

// ── streaming ────────────────────────────────────────────────────────────

function closeStream() {
  if (state.source) {
    state.source.close();
    state.source = null;
  }
}

function openStream(selection = sessionSelectionGeneration, jid = state.activeJid) {
  closeStream();
  if (
    state.selectionPending ||
    !jid ||
    selection !== sessionSelectionGeneration ||
    state.activeJid !== jid
  )
    return;

  const url = withLifeGeneration(
    `/api/sessions/${encodeURIComponent(jid)}/stream?after=${state.cursor}`,
    jid,
  );
  const source = new EventSource(url);
  state.source = source;
  const ownsStream = () =>
    state.source === source && selection === sessionSelectionGeneration && state.activeJid === jid;

  source.addEventListener('generation', (e) => {
    if (!ownsStream() || jid !== LIFE_JID || state.mode !== 'life') return;
    const nextGeneration = JSON.parse(e.data)?.generation;
    if (nextGeneration && nextGeneration !== state.lifeSession?.generation) {
      void enterLifeMode();
    }
  });

  source.addEventListener('event', (e) => {
    if (!ownsStream()) return;
    const event = JSON.parse(e.data);
    if (event.id <= state.cursor) return;
    if (!state.atLive) {
      state.cursor = Math.max(state.cursor, event.id);
      state.hasMoreNewer = true;
      setJumpLive(true);
      return;
    }
    appendEvent(event, true);
    if (
      event.kind !== 'thinking' &&
      event.kind !== 'narration' &&
      event.kind !== 'tool' &&
      event.kind !== 'tool_result' &&
      event.role !== 'user'
    ) {
      markSeen(jid, event.id);
      const open = state.sessions.find((s) => s.jid === jid);
      if (open) open.lastReplyId = Math.max(open.lastReplyId ?? 0, event.id);
    }
  });

  source.addEventListener('busy', (e) => {
    if (ownsStream()) setBusy(JSON.parse(e.data).busy);
  });

  source.addEventListener('partial', (e) => {
    if (!ownsStream()) return;
    const data = JSON.parse(e.data);
    const live = data && state.atLive ? data : null;
    renderPartial(live?.content ?? '', live?.thinking ?? '');
  });

  // EventSource reconnects on its own, but it would replay from the ORIGINAL
  // `after` value in the URL and duplicate everything, so reopen with the
  // current cursor instead.
  source.addEventListener('error', () => {
    if (!ownsStream()) return;
    closeStream();
    setTimeout(() => {
      if (selection === sessionSelectionGeneration && state.activeJid === jid && !state.source)
        openStream(selection, jid);
    }, 2000);
  });
}

/**
 * Live clock on the tool call that is still running.
 *
 * Until it finishes, a tool row is a dead line of text: the reader cannot tell
 * a slow command from a wedged one, which is what made a stuck agy call look
 * like the whole session had died. agy's own stall notice only arrives after
 * two minutes; this starts counting immediately, and covers pi's tools too.
 */
let toolElapsedTimer = null;

function syncRunningTool() {
  const messages = $('messages');
  const running = runningToolNode(messages, $('app').classList.contains('agent-busy'));

  for (const badge of messages.querySelectorAll('.event-elapsed')) {
    if (badge.closest('.event') !== running) badge.remove();
  }
  if (!running) return;

  const startedAt = Number(running.dataset.startedAt);
  if (!Number.isFinite(startedAt)) return;
  const summary = running.querySelector('summary');
  if (!summary) return;

  let badge = summary.querySelector('.event-elapsed');
  if (!badge) {
    badge = el('span', 'event-elapsed');
    // Before the peek, so a long command line cannot push the clock off screen.
    summary.insertBefore(badge, summary.querySelector('.peek'));
  }
  badge.textContent = formatElapsed(Date.now() - startedAt);
}

function setToolElapsedTicking(on) {
  if (on && !toolElapsedTimer) {
    toolElapsedTimer = setInterval(syncRunningTool, 1000);
  } else if (!on && toolElapsedTimer) {
    clearInterval(toolElapsedTimer);
    toolElapsedTimer = null;
  }
  syncRunningTool();
}

const mainTypingLabel = bindTypingLabel($('typing'), $('messages'));

function setBusy(busy) {
  // Hiding the working indicator enlarges the transcript viewport. Replenish
  // the owned prompt reservation before native scroll clamping can paint.
  promptTurnScroll.preserveLayout(() => {
    $('app').classList.toggle('agent-busy', busy);
    $('typing').hidden = !busy;
  });
  if (busy) mainTypingLabel.sync();
  setToolElapsedTicking(busy);
  // Stop only exists while there is something to stop — it would be dead
  // weight in an already crowded header otherwise.
  $('btn-stop').hidden = !busy;
  const session = state.sessions.find((s) => s.jid === state.activeJid);
  if (session && session.busy !== busy) {
    session.busy = busy;
    renderSessions();
  }
}

// ── rendering ────────────────────────────────────────────────────────────

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function timeLabel(iso) {
  // SQLite hands back "YYYY-MM-DD HH:MM:SS" in UTC with no zone marker; without
  // the Z, Safari parses it as local time and every stamp is hours off.
  const date = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** Message bodies get full markdown + LaTeX; see markdown.js. */
function renderText(container, raw, options) {
  renderRich(container, raw, options);
}

const STREAM_VIDEO_RE = /\.(mp4|webm|mov|m4v)$/;
const STREAM_AUDIO_RE = /\.(wav|mp3|ogg|oga|opus|m4a|aac|flac)$/;

function markStreamable(node, url, type) {
  node.dataset.streamUrl = url;
  node.dataset.streamType = type;
  const now = streamPlayer.current();
  if (now?.url === url) {
    node.classList.add('stream-current');
    node.dataset.streamPlaying = String(now.playing);
  }
}

/** A tappable track row; playback happens in the stream player dock. */
function createAttachedAudioTrack(url) {
  const track = createAudioTrack(url, document);
  track.addEventListener('click', () => playFromTranscript(url, 'audio', track));
  markStreamable(track, url, 'audio');
  return track;
}

/**
 * Play a transcript video/audio with every streamable item currently in its
 * transcript (the chat or the Dashboard pane it was tapped in, in reading
 * order) as its playlist.
 */
function playFromTranscript(url, type, anchor = null) {
  const transcript = anchor?.closest(STREAM_ROOTS) ?? $('messages');
  const list = [...transcript.querySelectorAll('[data-stream-url]')].map((node) => ({
    url: node.dataset.streamUrl,
    type: node.dataset.streamType,
  }));
  streamPlayer.play({ url, type }, list, { anchor });
}

// Inline reply media (Markdown/LobeHub) renders poster buttons with stream data
// attributes; they are rendered outside app.js, so play them by delegation —
// from the document, since Dashboard panes render the same markup.
document.addEventListener('click', (event) => {
  const open = event.target.closest?.('.stream-open');
  const card = open?.closest('[data-stream-url]');
  if (!card?.closest(STREAM_ROOTS)) return;
  event.preventDefault();
  playFromTranscript(card.dataset.streamUrl, card.dataset.streamType, card);
});

// A tap on a reply's table opens it full screen (DESIGN.md "Tables"); from the
// document, since Dashboard panes render the same markup. Links in it still
// open, and selecting its text (a mouse drag or the quote selection) is no tap.
document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0) return;
  const table = event.target.closest?.('.table-wrap table');
  if (!table?.closest(STREAM_ROOTS) || event.target.closest('a, button, input, summary')) return;
  if (customSelectionActive || !(document.getSelection()?.isCollapsed ?? true)) return;
  event.preventDefault();
  openTableViewer(table);
});

// A bare tap on the chat's transcript shows it full screen; another brings the
// header and composer back (DESIGN.md "Full-screen reading"). Registered after
// the link, code, table and media taps, so whatever they claim stays theirs.
// Touch only: a mouse click there selects or deselects. A tap that puts the
// keyboard away is not one either.
const sessionFullscreen = createSessionFullscreen({
  app: $('app'),
  scroller: $('messages'),
  // At its newest message (and not holding a just-sent prompt at the top),
  // the transcript stays at its newest message. The tap that enters full
  // screen has already released a held prompt; a turn that merely still
  // exists must not stop the newest line riding down (iPhone 2026-10-31).
  followsTail: () => isNearBottom() && !promptTurnScroll.holding,
  onChange: (active) => {
    voiceFloat?.update();
    if (!active) releaseVoiceFloatRoom();
  },
});
// Full screen puts the composer away: the voice draft floats over the
// transcript instead, a finger on it brings the composer back, and what is
// said there sends itself once it has landed (DESIGN.md "Voice input: the
// draft in full-screen reading").
// The room the draft has at the transcript's foot. The card comes and goes
// with every sentence said, so the room it took is kept for the whole stay in
// full screen: the transcript moves up once, not up and down with each
// sentence (it did, 52-83px each way, once sends had no wait). Leaving full
// screen, the room goes only once the composer is back over it.
let voiceFloatRoom = 0;
let voiceFloatRoomTimer = 0;
function releaseVoiceFloatRoom() {
  voiceFloatRoom = 0;
  clearTimeout(voiceFloatRoomTimer);
  voiceFloatRoomTimer = setTimeout(() => {
    if (!sessionFullscreen.active) document.querySelector('.main').style.removeProperty('--voice-float-room');
  }, 300);
}
const voiceFloat = createVoiceFloat({
  host: document.querySelector('.main'),
  input: $('input'),
  voiceIme,
  isFullscreen: () => sessionFullscreen.active,
  autoSend: () => readVoiceSettings().autoSend,
  onPoke: () => sessionFullscreen.exit(),
  send: () => $('composer').requestSubmit(),
  // The transcript's last line stays readable above it: room at the foot, and
  // a transcript at its newest message stays there.
  onHeight: (height) => {
    if (!sessionFullscreen.active || height + 8 <= voiceFloatRoom) return;
    clearTimeout(voiceFloatRoomTimer);
    const tail = isNearBottom() && !promptTurnScroll.holding;
    voiceFloatRoom = height + 8;
    document.querySelector('.main').style.setProperty('--voice-float-room', `${voiceFloatRoom}px`);
    if (tail) $('messages').scrollTop = $('messages').scrollHeight;
  },
});
const TRANSCRIPT_TAP_OWNERS =
  'a, button, input, textarea, select, summary, label, img, video, audio, iframe, [role="button"], [contenteditable], [data-stream-url]';
let transcriptTap = null;
$('messages').addEventListener(
  'pointerdown',
  (event) => {
    transcriptTap = {
      touch: event.pointerType === 'touch',
      editing:
        document.documentElement.classList.contains('keyboard-shell') ||
        Boolean(document.activeElement?.matches?.('input, textarea, select, [contenteditable="true"]')),
    };
  },
  { passive: true },
);
document.addEventListener('click', (event) => {
  const tap = transcriptTap;
  transcriptTap = null;
  if (event.defaultPrevented || event.button !== 0 || !tap?.touch || tap.editing) return;
  if (!event.target.closest?.('#messages') || event.target.closest(TRANSCRIPT_TAP_OWNERS)) return;
  if (customSelectionActive || !(document.getSelection()?.isCollapsed ?? true)) return;
  sessionFullscreen.toggle();
});
// Escape leaves full screen unless it is closing something on top first.
document.addEventListener(
  'keydown',
  (event) => {
    if (event.key !== 'Escape' || !sessionFullscreen.active) return;
    const layer =
      '#lightbox:not([hidden]), #mermaid-modal:not([hidden]), dialog[open], .sheet:not([hidden]), .menu-pop:not([hidden]), .drawer.open';
    if (!document.querySelector(layer)) sessionFullscreen.exit();
  },
  { capture: true },
);

streamPlayer.onChange((now) => {
  for (const node of document.querySelectorAll('[data-stream-url]')) {
    const current = now?.url === node.dataset.streamUrl;
    node.classList.toggle('stream-current', current);
    if (current) node.dataset.streamPlaying = String(now.playing);
    else delete node.dataset.streamPlaying;
  }
  $('app').classList.toggle('has-stream-player', Boolean(now));
});

function renderFiles(container, files, content = '') {
  if (!files || files.length === 0) return;
  const unreferenced = content ? files.filter((url) => !content.includes(url)) : files;
  if (unreferenced.length === 0) return;
  const wrap = el('div', 'msg-files');

  for (const url of unreferenced) {
    const lower = url.toLowerCase();
    if (/\.(png|jpe?g|gif|webp|bmp|svg)$/.test(lower)) {
      const img = el('img');
      img.src = url;
      img.loading = 'lazy';
      img.alt = 'attachment';
      // Opens the in-app viewer rather than a new tab, so paging between the
      // images in a transcript is a swipe instead of a back-and-forth.
      img.addEventListener('click', () => openLightbox(url));
      wrap.append(img);
    } else if (STREAM_VIDEO_RE.test(lower)) {
      const card = createVideoAttachment(url, document, globalThis, (u) =>
        playFromTranscript(u, 'video', card),
      );
      markStreamable(card, url, 'video');
      wrap.append(card);
    } else if (STREAM_AUDIO_RE.test(lower)) {
      wrap.append(createAttachedAudioTrack(url));
    } else {
      const rawName = decodeURIComponent(url.split('/').pop() || 'file');
      const displayName = rawName.replace(/^[0-9a-f]{8}-/, '');
      const link = el('a', 'file-link', displayName);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener';
      wrap.append(link);
    }
  }

  container.append(wrap);
}

const promptTurnScroll = createPromptTurnScroll({
  scroller: $('messages'),
  getOwner: () => `${sessionSelectionGeneration}:${state.activeJid}`,
  // While the keyboard is up the shell is pinned to the shorter visual viewport
  // (viewport-shell.js); whatever it is short of its resting height is what
  // the transcript still grows by as the keyboard goes down, including the
  // eased leave. iOS 26 can leave visualViewport short after the keyboard has
  // gone (WebKit 301857), so the shell, not the viewport, is the measure.
  keyboardCover: () => {
    const root = document.documentElement;
    if (!root.classList.contains('keyboard-shell')) return 0;
    const rest = Math.max(window.innerHeight || 0, root.clientHeight || 0);
    return Math.max(0, Math.ceil(rest - $('app').getBoundingClientRect().height));
  },
});

$('messages').addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0) return;
  const summary = event.target.closest('summary');
  const details = summary?.parentElement;
  if (!details?.matches('details.event') || details.parentElement !== $('messages')) return;
  if (event.target.closest('a, button, input, textarea, select')) return;
  // A native disclosure changes height before ResizeObserver can replenish
  // the prompt's bottom reservation. Toggle and remeasure synchronously so
  // closing Thinking cannot paint a clamped, older-history scroll position.
  // Keyboard-generated summary clicks use this same path.
  event.preventDefault();
  promptTurnScroll.preserveLayout(() => { details.open = !details.open; });
  if (state.atLive) setJumpLive(!isNearBottom());
});

const EVENT_LABELS = {
  thinking: ['Thinking', '💭'],
  tool: ['Tool', '🔧'],
  tool_result: ['Result', '📤'],
  system: ['pi', 'ⓘ'],
  error: ['Error', '⚠️'],
};

/** Rows rendered as assistant reply text: final replies and tool-loop narration. */
function isAnswerLike(event) {
  return (event.kind === 'message' && event.role !== 'user') || event.kind === 'narration';
}

function appendEvent(event, live) {
  state.cursor = Math.max(state.cursor, event.id);
  const messages = $('messages');
  const followLatest = shouldFollowTranscriptTail();
  // Narration (assistant text before a tool call) streamed in the answer lane;
  // finalize it in that same node rather than as a thinking card.
  const answerLike = isAnswerLike(event);
  const liveRich = live && (answerLike || event.kind === 'thinking');
  const partial = liveRich
    ? document.getElementById(event.kind === 'thinking' ? 'partial-thinking' : 'partial-msg')
    : null;
  const partialBody = partial?.querySelector(
    event.kind === 'thinking' ? '.event-body' : '.msg-text',
  );
  const reuseRich = canReuseStreamingRich(partialBody, event.content) ? partialBody : null;
  const insert = () => {
    let node;
    if (reuseRich) {
      // Keep the entire row connected: reparenting even the same React body
      // restarts browser CSS animations whose completed fill is still applied.
      node = partial;
      node.removeAttribute('id');
      node.classList.remove('partial');
      growInto(reuseRich, event.content, true);
      if (event.kind === 'thinking') {
        const summary = node.querySelector('summary');
        summary.querySelector('.label').textContent = `💭 ${event.role || 'Thinking'}`;
        const peek = event.content
          .replace(/```\w*\n?/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        summary.append(el('span', 'peek', peek));
      } else {
        if (event.kind === 'narration') node.classList.add('msg-narration');
        renderFiles(node.querySelector('.msg-body'), event.files, event.content);
      }
    } else {
      node = buildEventNode(event, { liveRich, live });
    }
    node.dataset.eventId = String(event.id);
    // Finalize in the preview's existing slot, not at the transcript tail.
    // Thinking can finish while its answer is already visible underneath it.
    if (live && !liveRich) node.classList.add('pop-in');
    if (partial && node !== partial) {
      if (event.kind === 'thinking') node.open = partial.open;
      partial.replaceWith(node);
    } else if (!partial && live && event.kind === 'thinking') {
      // A short reasoning preview may fall between SSE polls. Its saved row
      // still belongs before the current answer, never above previous turns.
      messages.insertBefore(node, document.getElementById('partial-msg'));
    } else if (!partial) {
      messages.append(node);
    }
    // The result arrives as the next event, so the clock has to move off the row
    // it was on now rather than up to a second later.
    syncRunningTool();
  };
  // Removing the streaming caret and publishing attachments can also clamp a
  // reader-released prompt. Preserve its offset through the entire handoff.
  if (live) promptTurnScroll.preserveLayout(insert);
  else insert();
  // Keep the tail lock synchronous. A smooth scroll can still be in flight when
  // the next stream chunk arrives, making the viewport look "away" from the
  // bottom and incorrectly disabling follow mode.
  if (live) {
    promptTurnScroll.update();
    settleTranscriptUpdate(messages, $('jump-live'), followLatest, 'auto', canFollowTranscriptNow());
  }
}

/** Append only ready rich blocks; evaluate scroll intent when async work ends. */
function growInto(target, text, complete = false) {
  void updateStreamingRich(target, text, {
    complete,
    beforeAppend: shouldFollowTranscriptTail,
    afterAppend: (followLatest) => {
      promptTurnScroll.update();
      if (state.atLive) settleTranscriptUpdate($('messages'), $('jump-live'), followLatest, 'auto', canFollowTranscriptNow());
    },
  });
}

function removeFinishedPartial(node) {
  if (!node) return false;
  node.remove();
  return true;
}

function renderPartialThinking(thinking) {
  const host = $('messages');
  let node = document.getElementById('partial-thinking');

  if (!thinking) {
    return removeFinishedPartial(node);
  }

  if (!node) {
    // Matches the shape of a finished thinking row, so the swap at
    // thinking_end is not a visible jump.
    node = el('details', 'event thinking partial');
    node.id = 'partial-thinking';
    const summary = el('summary');
    summary.append(el('span', 'event-chevron', '›'));
    summary.append(el('span', 'label', '💭 Thinking…'));
    node.append(summary);
    const bodyWrap = el('div', 'event-body-wrap');
    bodyWrap.append(el('div', 'event-body'));
    node.append(bodyWrap);
    // SSE can expose answer text before the reasoning lane is sampled.
    host.insertBefore(node, document.getElementById('partial-msg'));
  }

  growInto(node.querySelector('.event-body'), thinking);
  return false;
}

function renderPartial(text, thinking = '') {
  const host = $('messages');
  const followLatest = shouldFollowTranscriptTail();
  const removedThinking = renderPartialThinking(thinking);
  let node = document.getElementById('partial-msg');
  let removedAnswer = false;

  if (!text) {
    removedAnswer = removeFinishedPartial(node);
  } else {
    if (!node) {
      node = el('div', 'msg partial');
      node.id = 'partial-msg';
      const body = el('div', 'msg-body');
      body.append(el('div', 'msg-text'));
      node.append(body);
      host.append(node);
    }

    // Reply delivery (parseOutboxMarkers/embedOutboxMediaUrls) collapses runs
    // of blank lines. Use the same source during preview, not only at EOF.
    // Thinking is not passed through that delivery normalization.
    growInto(node.querySelector('.msg-text'), text.replace(/\n{3,}/g, '\n\n'));
  }

  if (state.atLive) {
    const settle = () => {
      promptTurnScroll.update();
      settleTranscriptUpdate(host, $('jump-live'), followLatest, 'auto', canFollowTranscriptNow());
    };
    // Safari can report pre-layout geometry immediately after removing a tall
    // partial, so re-clamp only after that removal has been laid out.
    if (removedThinking || removedAnswer) requestAnimationFrame(settle);
    else settle();
  }
}

/** Build one event for live append or paged history (which never replays). */
function buildEventNode(event, { liveRich = false, reuseRich = null, live = undefined } = {}) {
  // A tool's own step log (browser_intent: "click 'API'", "verifying"…), shown
  // under its call while it runs. Not an `.event`: the running-tool clock reads
  // the last .event.tool/.event.tool_result row as "finished".
  if (event.kind === 'tool_result' && event.role === 'tool-progress') {
    // research's rows are the sites it is reading: one moving line (research-sites.js).
    const sites = buildResearchSites(event, { live });
    if (sites) return sites;
    return el('div', 'tool-progress', event.content || '');
  }
  const isAgyBackgroundCommand = event.kind === 'system' && (event.role === 'agy-command' || event.role === 'claude-command');
  let backgroundCommand = null;
  if (isAgyBackgroundCommand) {
    try {
      backgroundCommand = JSON.parse(event.content);
      event = { ...event, content: `${backgroundCommand.command}\n${backgroundCommand.state} · ${backgroundCommand.agent}` };
    } catch { /* Render malformed historic text without interpreting it. */ }
  }
  if (event.kind === 'message' || event.kind === 'narration') {
    const isUser = event.kind === 'message' && event.role === 'user';
    const row = el(
      'div',
      `msg${isUser ? ' msg-user' : ''}${event.kind === 'narration' ? ' msg-narration' : ''}`,
    );

    if (isUser) {
      row.dataset.prompt = event.content || '';
      const avatar = el('div', 'avatar', 'U');
      row.append(avatar);

      const body = el('div', 'msg-body');
      const head = el('div', 'msg-head');
      head.append(el('span', 'msg-author', 'You'));
      head.append(el('span', 'msg-time', timeLabel(event.createdAt)));
      body.append(head);

      const textNode = el('div', 'msg-text');
      renderText(textNode, event.content);
      body.append(textNode);
      renderFiles(body, event.files, event.content);

      row.append(body);
      return row;
    } else {
      const body = el('div', 'msg-body');
      const textNode = reuseRich || el('div', 'msg-text');
      if (liveRich) growInto(textNode, event.content, true);
      else renderLobehubStatic(textNode, event.content);
      body.append(textNode);
      renderFiles(body, event.files, event.content);

      row.append(body);
      return row;
    }
  }
  {
    const [label, icon] = EVENT_LABELS[event.kind] ?? ['Event', '•'];
    const details = el('details', `event ${event.kind}`);
    // The typing line reads these to tell "replied, waiting on background
    // commands" from working (isWaitingOnBackgroundCommands).
    if (typeof backgroundCommand?.id === 'string') {
      details.dataset.commandId = backgroundCommand.id;
      details.dataset.commandState = String(backgroundCommand.state);
    }
    // When the call started, for the running-tool clock. SQLite hands back UTC
    // with no zone marker; without the Z Safari reads it as local time and the
    // clock starts hours out.
    if (event.kind === 'tool' && event.createdAt) {
      const iso = event.createdAt.includes('T')
        ? event.createdAt
        : `${event.createdAt.replace(' ', 'T')}Z`;
      const startedAt = Date.parse(iso);
      if (Number.isFinite(startedAt)) details.dataset.startedAt = String(startedAt);
    }
    // /claude-usage, /gpt-usage, /agy-usage: read back into a card (null keeps the text).
    const usage = event.kind === 'system' ? parseUsageReport(event.role, event.content) : null;
    if (usage) details.classList.add('usage');
    // Keep ordinary notices/errors open, but recurring AGY commands folded.
    const openByDefault = event.kind === 'error' || (event.kind === 'system' && !isAgyBackgroundCommand);
    details.open = openByDefault;

    const summary = el('summary');
    summary.append(el('span', 'event-chevron', '›'));
    // Background commands are self-evident from the command line itself; a
    // "background command" label on every row was just noise.
    summary.append(
      isAgyBackgroundCommand
        ? el('span', 'label label-command', '$')
        : el('span', 'label', `${icon} ${usage?.title ?? (event.role || label)}`),
    );
    // A peek would just repeat the body verbatim when it is already expanded.
    if (!openByDefault) {
      // Keep the command visually separate from its state on the one-line peek.
      const peekSource = isAgyBackgroundCommand ? event.content.replace('\n', ' · ') : event.content;
      const peek = peekSource
        .replace(/```\w*\n?/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
      summary.append(el('span', 'peek', peek));
    }
    details.append(summary);

    const bodyWrap = el('div', 'event-body-wrap');
    const bodyNode = reuseRich || el('div', 'event-body');
    if (liveRich) growInto(bodyNode, event.content, true);
    else if (event.kind === 'thinking') renderLobehubStatic(bodyNode, event.content);
    else if (usage) bodyNode.append(renderUsageReport(usage));
    // A tool call is its arguments (`$ <command>`, a path, a query): no TeX.
    else renderText(bodyNode, event.content, { math: event.kind !== 'tool' });
    bodyWrap.append(bodyNode);
    details.append(bodyWrap);
    return details;
  }
}

function isNearBottom() {
  return isTranscriptNearBottom($('messages'));
}

function canFollowTranscriptNow() {
  return autoScrollEnabled && !promptTurnScroll.navigating;
}

function shouldFollowTranscriptTail() {
  return shouldAutoScrollTranscript($('messages'), canFollowTranscriptNow(), composerBottomLocked);
}

function scrollToBottom(instant) {
  const messages = $('messages');
  messages.scrollTo({ top: messages.scrollHeight, behavior: instant ? 'auto' : 'smooth' });
}

// ── composer ─────────────────────────────────────────────────────────────

const input = $('input');
voiceIme.register(input, { frame: $('composer'), before: $('btn-send'), onRender: () => autoGrow() });
// 🔑 login details for the next message: memory only, sealed by the server.
const composerSecrets = createComposerSecrets({
  button: $('btn-secret'),
  panel: $('secret-panel'),
  nameInput: $('secret-name'),
  userInput: $('secret-username'),
  passInput: $('secret-password'),
  cancelButton: $('secret-cancel'),
  onChange: () => renderAttachments(),
  onOpen: () => hideAutocomplete(),
});
// Left on last time: the next tap anywhere starts listening again.
voiceIme.resume();

// Settings → 語音輸入: per-browser, applied to the running dictation at once.
{
  const fields = {
    url: $('voice-url'),
    refineBackend: $('voice-refine-backend'),
    refineUrl: $('voice-refine-url'),
    refineModel: $('voice-refine-model'),
    refineKey: $('voice-refine-key'),
  };
  const saved = readVoiceSettings();
  let tidy = saved.tidy;
  let callAudio = saved.callAudio;
  let autoSend = saved.autoSend;
  const tidyToggle = $('btn-voice-tidy');
  const callAudioToggle = $('btn-voice-call-audio');
  const autoSendToggle = $('btn-voice-auto-send');

  const populateRefineBackends = (serverBackends = null) => {
    const selected = fields.refineBackend.value || saved.refineBackend || DEFAULT_VOICE_SETTINGS.refineBackend;
    const options = refineBackendOptions(serverBackends);
    const known = new Set(options.map((opt) => opt.value));
    if (selected && !known.has(selected)) {
      options.unshift({ value: selected, label: selected, group: 'host' });
    }
    const hostGroup = document.createElement('optgroup');
    hostGroup.label = 'Komorebi 主機模型';
    const extGroup = document.createElement('optgroup');
    extGroup.label = '外部 API';
    for (const opt of options) {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      (opt.group === 'external' ? extGroup : hostGroup).append(el);
    }
    fields.refineBackend.replaceChildren(hostGroup, extGroup);
    fields.refineBackend.value = selected;
  };
  populateRefineBackends();
  for (const [key, field] of Object.entries(fields)) {
    if (key !== 'refineBackend') field.value = saved[key];
  }
  fields.refineBackend.value = saved.refineBackend;

  let lastModelsUrl = '';
  const refreshRefineBackends = async () => {
    const modelsUrl = komorebiModelsUrl(fields.url.value.trim() || fields.url.placeholder);
    if (!modelsUrl || modelsUrl === lastModelsUrl) return;
    lastModelsUrl = modelsUrl;
    try {
      const res = await fetch(modelsUrl, { mode: 'cors' });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.refine_backends)) populateRefineBackends(data.refine_backends);
    } catch {
      // Offline or unreachable: keep the fallback choices.
    }
  };
  void refreshRefineBackends();
  $('btn-settings')?.addEventListener('click', () => {
    lastModelsUrl = '';
    void refreshRefineBackends();
  });

  const renderCallAudio = () => {
    callAudioToggle.setAttribute('aria-checked', String(callAudio));
    callAudioToggle.setAttribute('aria-label', `通話模式收音，${callAudio ? '開啟' : '關閉'}`);
    callAudioToggle.querySelector('.settings-toggle').dataset.state = callAudio ? 'on' : 'off';
  };
  const renderAutoSend = () => {
    autoSendToggle.setAttribute('aria-checked', String(autoSend));
    autoSendToggle.setAttribute('aria-label', `全螢幕自動送出，${autoSend ? '開啟' : '關閉'}`);
    autoSendToggle.querySelector('.settings-toggle').dataset.state = autoSend ? 'on' : 'off';
  };
  const renderTidy = () => {
    tidyToggle.setAttribute('aria-checked', String(tidy));
    tidyToggle.setAttribute('aria-label', `整理草稿，${tidy ? '開啟' : '關閉'}`);
    tidyToggle.querySelector('.settings-toggle').dataset.state = tidy ? 'on' : 'off';
    // The clean-up model & API only matter while the clean-up is on.
    for (const key of ['refineBackend', 'refineUrl', 'refineModel', 'refineKey']) {
      fields[key].disabled = !tidy;
      fields[key].closest('.settings-field').classList.toggle('is-off', !tidy);
    }
  };
  // The default server shows as the placeholder, not as a value to edit.
  if (fields.url.value === fields.url.placeholder) fields.url.value = '';
  const showRefineFields = () => {
    const backend = fields.refineBackend.value;
    const isOpenAI = backend === 'openai';
    const isAnthropic = backend === 'anthropic';
    const external = isOpenAI || isAnthropic;
    $('voice-refine-url-row').hidden = !external;
    $('voice-refine-model-row').hidden = !external;
    $('voice-refine-key-row').hidden = !external;
    if (isAnthropic) {
      fields.refineUrl.placeholder = '留空：https://api.anthropic.com';
      fields.refineModel.placeholder = '例如 claude-haiku-4-5';
      fields.refineKey.placeholder = '必填（Anthropic API key）';
    } else {
      fields.refineUrl.placeholder = 'https://api.openai.com/v1';
      fields.refineModel.placeholder = '例如 gpt-4.1-mini';
      fields.refineKey.placeholder = '不需要就留空';
    }
  };
  showRefineFields();
  const save = () => {
    const next = Object.fromEntries(
      Object.entries(fields).map(([key, f]) => [key, f.value.trim()]),
    );
    if (!next.url) delete next.url;
    saveVoiceSettings({ ...next, tidy, callAudio, autoSend });
    voiceIme.reconfigure();
  };
  fields.refineBackend.addEventListener('change', () => {
    showRefineFields();
    save();
  });
  fields.url.addEventListener('change', () => {
    lastModelsUrl = '';
    void refreshRefineBackends();
    save();
  });
  for (const key of ['refineUrl', 'refineModel', 'refineKey']) {
    fields[key].addEventListener('change', save);
  }
  // On or off applies from the next sentence (the SDK's setRefine).
  tidyToggle.addEventListener('click', () => {
    tidy = !tidy;
    renderTidy();
    save();
  });
  // Reopens the microphone with or without the browser's processing.
  callAudioToggle.addEventListener('click', () => {
    callAudio = !callAudio;
    renderCallAudio();
    save();
  });
  // In full-screen reading, a draft voice has added to sends itself after a pause.
  autoSendToggle.addEventListener('click', () => {
    autoSend = !autoSend;
    renderAutoSend();
    save();
    voiceFloat.update();
  });
  renderTidy();
  renderCallAudio();
  renderAutoSend();
}
const COMPOSER_LAYOUT_GUARD_MS = 600;
const COMPOSER_VIEWPORT_SETTLE_MS = 180;
let composerBottomLocked = false;
let composerBottomFrame = 0;
let composerBottomGuardUntil = 0;
let composerSendIntent = false;
let composerSendIntentCleanupTimer = 0;
let composerSendLockActive = false;
let composerSendSettleTimer = 0;

function keepComposerBottomVisible() {
  if (!autoScrollEnabled || !composerBottomLocked) return;
  composerBottomGuardUntil = performance.now() + COMPOSER_LAYOUT_GUARD_MS;
  if (composerBottomFrame) cancelAnimationFrame(composerBottomFrame);
  composerBottomFrame = requestAnimationFrame(() => {
    composerBottomFrame = 0;
    if (autoScrollEnabled && composerBottomLocked) scrollToBottom(true);
  });
}

function captureComposerBottomLock() {
  composerBottomLocked = shouldFollowTranscriptTail();
  keepComposerBottomVisible();
}

function shouldReleaseComposerBottomLock() {
  return (
    composerBottomLocked &&
    !composerBottomFrame &&
    performance.now() >= composerBottomGuardUntil &&
    !isNearBottom()
  );
}

function releaseComposerBottomLock() {
  composerBottomLocked = false;
  composerBottomGuardUntil = 0;
  composerSendIntent = false;
  composerSendLockActive = false;
  if (composerBottomFrame) cancelAnimationFrame(composerBottomFrame);
  composerBottomFrame = 0;
  if (composerSendIntentCleanupTimer) clearTimeout(composerSendIntentCleanupTimer);
  composerSendIntentCleanupTimer = 0;
  if (composerSendSettleTimer) clearTimeout(composerSendSettleTimer);
  composerSendSettleTimer = 0;
}

function captureComposerSendIntent() {
  if (composerSendIntentCleanupTimer) clearTimeout(composerSendIntentCleanupTimer);
  composerSendIntentCleanupTimer = 0;
  composerSendIntent = shouldFollowTranscriptTail();
}

function scheduleComposerSendIntentCleanup() {
  if (composerSendIntentCleanupTimer) clearTimeout(composerSendIntentCleanupTimer);
  composerSendIntentCleanupTimer = setTimeout(() => {
    composerSendIntentCleanupTimer = 0;
    if (!composerSendIntent) return;
    composerSendIntent = false;
    if (document.activeElement !== input) releaseComposerBottomLock();
  }, 0);
}

function cancelMouseSendIntentOnLeave(event) {
  if (event.pointerType === 'mouse' && event.buttons !== 0) cancelComposerSendIntent();
}

function cancelComposerSendIntent() {
  composerSendIntent = false;
  if (composerSendIntentCleanupTimer) clearTimeout(composerSendIntentCleanupTimer);
  composerSendIntentCleanupTimer = 0;
  if (document.activeElement !== input) releaseComposerBottomLock();
}

function consumeComposerSendIntent() {
  const followLatest = autoScrollEnabled && (composerSendIntent || shouldFollowTranscriptTail());
  composerSendIntent = false;
  if (composerSendIntentCleanupTimer) clearTimeout(composerSendIntentCleanupTimer);
  composerSendIntentCleanupTimer = 0;
  return followLatest;
}

function abandonComposerSend() {
  if (document.activeElement !== input) releaseComposerBottomLock();
}

function scheduleComposerSendSettlement() {
  if (!composerSendLockActive || document.activeElement === input) return;
  if (composerSendSettleTimer) clearTimeout(composerSendSettleTimer);
  composerSendSettleTimer = setTimeout(() => {
    composerSendSettleTimer = 0;
    requestAnimationFrame(() => {
      if (!autoScrollEnabled || !composerSendLockActive || document.activeElement === input) return;
      // Clamp once and release. Further keyboard/rotation settling re-runs
      // syncViewportSizes via bindViewportShell, not a display:none remount
      // or an innerHeight recovery loop.
      scrollToBottom(true);
      releaseComposerBottomLock();
    });
  }, COMPOSER_VIEWPORT_SETTLE_MS);
}

function holdComposerBottomForSend(followLatest) {
  if (!autoScrollEnabled || !followLatest) return;
  composerBottomLocked = true;
  composerSendLockActive = true;
  keepComposerBottomVisible();
  scheduleComposerSendSettlement();
}

function handleComposerBlur() {
  // Tapping Send blurs the textarea before the submit event. Keep the original
  // tail intent alive until submit consumes it and the keyboard settles.
  if (!composerSendIntent) releaseComposerBottomLock();
}

// Release immediately for explicit reader gestures. The guarded scroll handler
// above covers keyboard/scrollbar movement without mistaking keyboard layout
// animation for user intent.
$('messages').addEventListener('pointerdown', releaseComposerBottomLock, { passive: true });
$('messages').addEventListener('touchmove', releaseComposerBottomLock, { passive: true });
$('messages').addEventListener('wheel', releaseComposerBottomLock, { passive: true });
for (const type of ['pointerdown', 'touchmove', 'wheel', 'keydown']) {
  $('messages').addEventListener(type, () => promptTurnScroll.release(), { passive: true });
}

$('btn-send').addEventListener('pointerdown', captureComposerSendIntent);
$('btn-send').addEventListener('pointerup', scheduleComposerSendIntentCleanup);
$('btn-send').addEventListener('pointerleave', cancelMouseSendIntentOnLeave);
$('btn-send').addEventListener('pointercancel', cancelComposerSendIntent);
input.addEventListener('focus', () => promptTurnScroll.release());
input.addEventListener('focus', captureComposerBottomLock);
input.addEventListener('blur', handleComposerBlur);

const uploadProgress = {
  container: $('upload-progress'),
  bar: $('upload-progress-bar'),
  percent: $('upload-progress-percent'),
};

const imageCompressionCheckbox = $('compress-images');
imageCompressionCheckbox.checked = readCompressionPreference();
imageCompressionCheckbox.addEventListener('change', () => {
  try {
    localStorage.setItem(IMAGE_COMPRESSION_KEY, String(imageCompressionCheckbox.checked));
  } catch {
    // The current page preference still works with storage blocked.
  }
});

function setUploading(uploading) {
  state.uploading = uploading;
  $('btn-send').disabled = uploading;
  $('btn-attach').disabled = uploading;
  imageCompressionCheckbox.disabled = uploading;
  cameraComposer.setBusy(uploading);
  renderAttachments();
  if (!uploading) hideUploadProgress(uploadProgress);
}

function autoGrow() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, window.innerHeight * 0.4)}px`;
}

input.addEventListener('input', () => {
  autoGrow();
  updateAutocomplete();
  // Growing the composer reduces transcript space just like opening the mobile
  // keyboard; preserve the tail only when focus began at the bottom.
  keepComposerBottomVisible();
});

// Safari fires the composition-committing Enter's keydown *after*
// compositionend, with isComposing already false, so that check alone still
// sends the half-typed line. Remember when composing ended and ignore an Enter
// that lands in the same tick-ish window; a human follow-up keypress is far
// slower than this.
let compositionEndedAt = 0;
let composing = false;
input.addEventListener('compositionstart', () => {
  compositionEndedAt = 0;
  composing = true;
});
input.addEventListener('compositionend', () => {
  compositionEndedAt = Date.now();
  composing = false;
});

/**
 * Send tapped mid-composition (注音 not yet converted): the box shows the
 * marked text, but iOS commits it only as focus leaves, which can land after
 * submit has read and cleared the box. Commit first, then read the box.
 */
function commitComposition() {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      input.removeEventListener('compositionend', done);
      composing = false;
      resolve();
    };
    const timer = setTimeout(done, 300);
    input.addEventListener('compositionend', done);
    input.blur();
  });
}

input.addEventListener('keydown', (e) => {
  // An IME (Chinese, Japanese, …) uses Enter to commit the composition; that
  // keydown must not send the message or pick an autocomplete row. `isComposing`
  // is the standard signal, keyCode 229 the fallback browsers that omit it use.
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && Date.now() - compositionEndedAt < 100) return;

  if (state.ac.open) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      state.ac.index = (state.ac.index + delta + state.ac.items.length) % state.ac.items.length;
      renderAutocomplete();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applyAutocomplete(state.ac.items[state.ac.index]);
      return;
    }
    if (e.key === 'Escape') {
      hideAutocomplete();
      return;
    }
  }

  // Enter sends on a physical keyboard; on touch the on-screen Return should
  // insert a newline, so only intercept when a modifier-free Enter arrives from
  // a device that has one.
  if (e.key === 'Enter' && !e.shiftKey && !isTouch()) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});

function isTouch() {
  return window.matchMedia('(hover: none) and (pointer: coarse)').matches;
}

$('btn-attach').addEventListener('click', () => $('file-input').click());

const MIME_EXT_MAP = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/ogg': 'ogv',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
};

function formatPasteToast(files) {
  const hasImg = files.some((f) => f.type.startsWith('image/'));
  const hasAud = files.some((f) => f.type.startsWith('audio/'));
  const hasVid = files.some((f) => f.type.startsWith('video/'));

  if (files.length === 1) {
    if (hasImg) return '已貼上圖片附件';
    if (hasAud) return '已貼上音訊附件';
    if (hasVid) return '已貼上影片附件';
    return `已貼上附件 (${files[0].name})`;
  }
  return `已貼上 ${files.length} 個附件檔案`;
}

$('btn-paste')?.addEventListener('click', async () => {
  try {
    // One read (clipboard-paste.js): iOS asks again for every read.
    const clip = await readClipboard();
    if (clip?.media.length) {
      const mediaFiles = clip.media.map(({ blob, type }, i) => {
        const ext = MIME_EXT_MAP[type] || type.split('/')[1]?.split('+')[0] || 'bin';
        return new File([blob], `pasted-${Date.now()}-${i}.${ext}`, { type });
      });
      addFiles(mediaFiles);
      showToast(formatPasteToast(mediaFiles));
      return;
    }

    if (clip) {
      const text = clip.text;
      if (text) {
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? input.value.length;
        const before = input.value.slice(0, start);
        const after = input.value.slice(end);
        input.value = before + text + after;
        input.selectionStart = input.selectionEnd = start + text.length;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        autoGrow();
        showToast('已貼上文字');
      } else {
        showToast('剪貼簿中沒有文字或多媒體內容');
      }
    } else {
      showToast('此瀏覽器不支援讀取剪貼簿');
    }
  } catch (err) {
    showToast('無法存取剪貼簿（請確認瀏覽器授權）');
  }
});

// Pasting files (screenshot, audio, video, documents) drops them in with previews.
$('input').addEventListener('paste', (e) => {
  const items = [...(e.clipboardData?.items ?? [])];
  const files = items
    .filter((it) => it.kind === 'file')
    .map((it) => it.getAsFile())
    .filter(Boolean);
  if (files.length === 0) return;
  // Don't paste the binary file as garbage text into the textarea as well.
  e.preventDefault();
  addFiles(files);
  showToast(formatPasteToast(files));
});

// Files dragged in from Finder: a Dashboard pane takes its own (file-drop.js);
// anywhere else in a single-session view they attach to the composer, and a
// drop with nowhere to go is swallowed instead of Chrome opening the file.
guardDocumentFileDrops(document, {
  accepts: () => !!state.activeJid && state.activeJid !== LIFE_JID && !document.querySelector('.app.dashboard-active'),
  onFiles: (files) => {
    addFiles(files);
    showToast(files.length === 1 ? `已加入附件 (${files[0].name})` : `已加入 ${files.length} 個附件`);
  },
});

$('file-input').addEventListener('change', (e) => {
  addFiles(e.target.files);
  e.target.value = '';
});

/**
 * Add files (from the picker or a paste) to the pending list.
 *
 * A pasted item arrives as a Blob with no filename, so one is synthesised;
 * without it the server has nothing to name the upload and pi cannot @-attach
 * it. Object URLs back the thumbnails and are revoked when the chip is removed
 * or the message sends, so previewing images does not leak memory.
 */
function addFiles(fileList, { camera = false } = {}) {
  let added = 0;
  for (const file of fileList) {
    if (!file) continue;
    const type = file.type || '';
    const isImage = type.startsWith('image/');
    const isAudio = type.startsWith('audio/');
    const isVideo = type.startsWith('video/');
    const ext = MIME_EXT_MAP[type] || type.split('/')[1]?.split('+')[0] || 'bin';
    const name = file.name || `pasted-${Date.now()}-${added}.${ext}`;
    state.attachments.push({
      name,
      file,
      isImage,
      isAudio,
      isVideo,
      isCamera: camera,
      url: isImage ? URL.createObjectURL(file) : null,
    });
    added += 1;
  }
  if (added > 0) renderAttachments();
}

/** Swaps an attachment's file (an annotated copy) while keeping its place. */
function replaceAttachment(i, file) {
  const old = state.attachments[i];
  if (!old || state.uploading) return;
  const ext = MIME_EXT_MAP[file.type] || file.type.split('/')[1]?.split('+')[0] || 'bin';
  state.attachments[i] = {
    ...old,
    name: file.name || `annotated-${Date.now()}.${ext}`,
    file,
    url: URL.createObjectURL(file),
  };
  if (old.url) URL.revokeObjectURL(old.url);
  renderAttachments();
}

function removeAttachment(i) {
  if (state.uploading) return;
  const [gone] = state.attachments.splice(i, 1);
  if (gone?.url) URL.revokeObjectURL(gone.url);
  renderAttachments();
}

function renderAttachments() {
  const wrap = $('attachments');
  wrap.textContent = '';
  wrap.hidden = state.attachments.length === 0 && composerSecrets.items.length === 0;
  $('image-compression-options').hidden = !state.attachments.some((a) => a.isImage);

  state.attachments.forEach((attachment, i) => {
    const isImg = attachment.isImage;
    const isAud = attachment.isAudio;
    const isVid = attachment.isVideo;
    const chip = el(
      'div',
      `chip${isImg ? ' chip-image' : isAud ? ' chip-audio' : isVid ? ' chip-video' : ''}`,
    );

    if (isImg) {
      // Small square preview, matching what was asked for.
      const thumb = el('img', 'chip-thumb');
      thumb.src = attachment.url;
      thumb.alt = attachment.name;
      const preview = el('button', 'chip-preview');
      preview.type = 'button';
      preview.disabled = state.uploading;
      preview.setAttribute('aria-label', `Preview ${attachment.name}`);
      preview.addEventListener('click', () => openLightbox(attachment.url, [attachment.url]));
      preview.append(thumb);
      chip.append(preview);
    } else {
      const icon = isAud ? '🎵 ' : isVid ? '🎬 ' : '📎 ';
      chip.append(el('span', 'chip-name', `${icon}${attachment.name}`));
    }

    const remove = el('button', 'chip-remove', '×');
    remove.type = 'button';
    remove.disabled = state.uploading;
    remove.setAttribute('aria-label', `Remove ${attachment.name}`);
    remove.addEventListener('click', () => removeAttachment(i));
    chip.append(remove);
    wrap.append(chip);
  });
  composerSecrets.items.forEach((secret, i) => {
    const chip = el('div', 'chip chip-secret');
    chip.append(el('span', 'chip-name', `🔑 ${secret.name}`));
    const remove = el('button', 'chip-remove', '×');
    remove.type = 'button';
    remove.disabled = state.uploading;
    remove.setAttribute('aria-label', `移除登入資料 ${secret.name}`);
    remove.addEventListener('click', () => composerSecrets.remove(i));
    chip.append(remove);
    wrap.append(chip);
  });
  cameraComposer.setCount(state.attachments.filter(a => a.isCamera).length, state.attachments.length);
}

/** Per-file and per-request upload limits; replaced from /api/me at boot. */
let uploadLimits = DEFAULT_UPLOAD_LIMITS;

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

createHotKeywords({ container: $('hot-keywords'), input, select: $('hot-keywords-days') });

const cameraComposer = createCameraComposer({
  send: $('btn-send'), anchor: $('messages'),
  canOpen: () => Boolean(state.activeJid && !state.selectionPending && !state.uploading && !input.disabled && !btwWorkspace.isSide()),
  onCapture: file => addFiles([file], { camera: true }),
});
// Tapping the message box means typing: the keyboard would come up over the
// live camera, so put the camera away (animated, like ✕). Only a real tap does
// this — the app focusing the box itself (after a send, a quote) does not.
// On touch, the tap's touchend focuses the box itself (a focus() inside a
// touch handler is what makes iOS raise the keyboard) and only then collapses
// the camera. Left to iOS, the first tap was lost while the camera was open —
// typing needed a second tap. Nothing moves on pointerdown, so the finger
// stays on the box. A mouse or pen tap falls through to the focus listener.
let inputTappedAt = -Infinity;
input.addEventListener('pointerdown', () => { inputTappedAt = performance.now(); });
input.addEventListener('touchend', (event) => {
  if (!cameraComposer.active || document.activeElement === input || event.touches.length) return;
  event.preventDefault();
  input.focus({ preventScroll: true });
  cameraComposer.dismiss();
}, { passive: false });
input.addEventListener('focus', () => {
  if (cameraComposer.active && performance.now() - inputTappedAt < 1500) cameraComposer.dismiss();
});

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const followAfterSend = consumeComposerSendIntent();
  if (composing) await commitComposition();
  if (state.uploading || state.selectionPending) {
    abandonComposerSend();
    return;
  }
  if (!state.activeJid) {
    abandonComposerSend();
    alert('Create or pick a session first.');
    return;
  }
  // Voice input: the last sentence and its clean-up land before the box is read.
  const voiced = await voiceIme.take(input);
  if (voiced != null) {
    input.value = voiced;
    autoGrow();
  }
  // Navigation may change while FileReader converts attachments. The send
  // belongs to the transcript visible when submit started, never whichever
  // session happens to be active after that asynchronous work finishes.
  const destinationJid = state.activeJid;
  const destinationLifeGeneration =
    destinationJid === LIFE_JID ? state.lifeSession?.generation : undefined;
  const destinationSelection = sessionSelectionGeneration;

  const lifeTag = destinationJid === LIFE_JID && state.mode === 'life' ? state.lifeTag : null;
  const cameraWasOpen = cameraComposer.active;
  const rawDraft = input.value;
  let draft = rawDraft.trim();
  if (!draft && state.attachments.some(a => a.isCamera)) {
    draft = '請幫我辨識並說明這些照片裡的內容。如果需要更多資訊，可以使用以圖搜尋或上網查證，並附上來源；無法確定的部分請明確說明，不要猜測。';
  }
  const quote = state.pendingQuote;
  if (!draft && !quote && state.attachments.length === 0 && composerSecrets.items.length === 0) {
    abandonComposerSend();
    return;
  }
  // Refuse an oversized file here, while it is still in the composer: once
  // the send starts the attachments are detached, and a server rejection
  // after a long upload would leave nothing to retry with.
  const limitProblem = attachmentLimitProblem(state.attachments, uploadLimits, {
    compressImages: imageCompressionCheckbox.checked,
  });
  if (limitProblem) {
    abandonComposerSend();
    alert(limitProblem);
    return;
  }
  const text = lifeTag ? `【${lifeTag.label}】${draft}` : draft;
  if (lifeTag) setLifeTag(null);

  // A slash line is a command, not a prompt. A quoted selection always makes
  // the turn a normal prompt, even when the reply itself begins with a slash.
  if (!quote && text.startsWith('/') && state.attachments.length === 0 && composerSecrets.items.length === 0) {
    holdComposerBottomForSend(followAfterSend);
    // A validated command belongs to this destination immediately. Detach the
    // shared textarea before awaiting its request so navigation cannot carry
    // the command into a second conversation.
    input.value = '';
    autoGrow();
    hideAutocomplete();
    const sent = await trySendCommand(text, destinationJid, destinationLifeGeneration);
    if (sent) return;
    if (
      destinationSelection !== sessionSelectionGeneration ||
      state.activeJid !== destinationJid ||
      input.value !== ''
    ) {
      return;
    }
    // Unknown slash lines retain the existing behavior of falling through as
    // ordinary text, but only while the original draft still owns the composer.
    input.value = text;
  }

  // Detach the submitted draft synchronously. FileReader can yield for a long
  // time on phone-sized media; later pastes and a newer destination must own a
  // separate attachment array and composer state.
  const submittedAttachments = state.attachments;
  const submittedSecrets = composerSecrets.take();
  const compressImages = imageCompressionCheckbox.checked;
  // Before the composer shrinks (draft, quote, chips, camera all go): the
  // transcript holds the reader's place from here until the prompt arrives.
  releaseComposerBottomLock();
  const promptTicket = promptTurnScroll.begin();
  // Camera photos remain visible until acknowledged; later attachments are
  // separate objects and cannot be removed by this batch's completion.
  state.attachments = state.attachments.filter(a => a.isCamera);
  input.value = '';
  state.pendingQuote = '';
  renderQuotePreview();
  hideSelectionActions(true);
  renderAttachments();
  autoGrow();
  hideAutocomplete();

  const hasAttachments = submittedAttachments.length > 0;
  if (hasAttachments) {
    setUploading(true);
    showUploadProgress(uploadProgress, 0);
  }
  // Dismiss immediately on a valid send; retained photos outlive the preview
  // and are cleared only after acknowledgement, so failures remain retryable.
  if (cameraWasOpen) cameraComposer.dismiss();
  // The shrunk composer grew the transcript: re-hold the reader's place now,
  // in this task, so a clamped frame never paints.
  promptTurnScroll.update();
  input.blur();

  try {
    const attachments = [];
    for (const attachment of submittedAttachments) {
      const prepared = await prepareImageUpload(attachment.file, compressImages);
      if (prepared.warning) showToast(`${prepared.warning}：${attachment.name}`);
      attachments.push({
        name: prepared.resized ? prepared.file.name : attachment.name,
        dataBase64: await fileToBase64(prepared.file),
      });
    }

    const path = `/api/sessions/${encodeURIComponent(destinationJid)}/messages`;
    const payload = {
      text,
      quote,
      attachments,
      ...(submittedSecrets.length ? { secrets: submittedSecrets } : {}),
      ...(destinationLifeGeneration ? { lifeGeneration: destinationLifeGeneration } : {}),
    };
    const result = hasAttachments
      ? await sendJsonWithUploadProgress(path, payload, {
          onProgress: (percent) => showUploadProgress(uploadProgress, percent),
        })
      : await api(path, { method: 'POST', body: JSON.stringify(payload) });
    state.attachments = state.attachments.filter(a => !submittedAttachments.includes(a));
    renderAttachments();
    applyImmediateSessionTitle(destinationJid, result?.sessionTitle);
    promptTurnScroll.acknowledge(promptTicket, result?.eventId);
  } catch (err) {
    promptTurnScroll.cancel(promptTicket);
    // Unsent login details go back to the composer they came from, never to
    // another conversation's.
    if (destinationSelection === sessionSelectionGeneration && state.activeJid === destinationJid) {
      composerSecrets.restore(submittedSecrets);
    }
    if (submittedAttachments.some(a => a.isCamera) && destinationSelection === sessionSelectionGeneration && state.activeJid === destinationJid) {
      if (!input.value) { input.value = rawDraft; autoGrow(); voiceIme.sync(input); }
      if (!state.pendingQuote) { state.pendingQuote = quote; renderQuotePreview(); }
    }
    if (err.status === 401) showLogin();
    if (destinationJid === LIFE_JID && state.mode === 'life' && state.activeJid === LIFE_JID) {
      await enterLifeMode();
    }
    alert(submittedAttachments.some(a => a.isCamera)
      ? `${err.message}\n照片已保留；若連線中斷，請先確認對話是否已收到，避免重複送出。`
      : err.message);
  } finally {
    for (const attachment of submittedAttachments) {
      if (attachment.url && !state.attachments.includes(attachment)) URL.revokeObjectURL(attachment.url);
    }
    if (hasAttachments) setUploading(false);
  }
});

// ⏩ Continue (iPhone, 2026-11-25: 「Add continue icon button, and it will send
// continue message to session agent」). One tap sends "continue" to the open
// session, as if typed and sent; the box, its caret and any keyboard stay as
// they are. CSS shows it only while the composer has nothing else to send.
const CONTINUE_TEXT = 'continue';
let continueSending = false;
$('btn-continue').addEventListener('pointerdown', (e) => e.preventDefault());
$('btn-continue').addEventListener('click', () => void sendContinue());

async function sendContinue() {
  const jid = state.activeJid;
  if (
    continueSending ||
    !jid ||
    jid === LIFE_JID ||
    state.mode === 'life' ||
    state.uploading ||
    state.selectionPending ||
    state.previewingDeleted ||
    input.disabled ||
    btwWorkspace.isSide()
  ) {
    return;
  }
  continueSending = true;
  $('btn-continue').disabled = true;
  releaseComposerBottomLock();
  const promptTicket = promptTurnScroll.begin();
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(jid)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: CONTINUE_TEXT, quote: '', attachments: [] }),
    });
    applyImmediateSessionTitle(jid, result?.sessionTitle);
    promptTurnScroll.acknowledge(promptTicket, result?.eventId);
  } catch (err) {
    promptTurnScroll.cancel(promptTicket);
    if (err.status === 401) showLogin();
    alert(err.message);
  } finally {
    continueSending = false;
    $('btn-continue').disabled = false;
  }
}

/** Parse "/pi model gpt-5" into a command + its single argument. */
async function trySendCommand(
  line,
  destinationJid = state.activeJid,
  destinationLifeGeneration = destinationJid === LIFE_JID
    ? state.lifeSession?.generation
    : undefined,
) {
  const raw = line.slice(1).trim();
  const match = state.commands
    .filter((c) => raw === c.name || raw.startsWith(`${c.name} `))
    // Longest name first so "pi reset-model" wins over a hypothetical "pi reset".
    .sort((a, b) => b.name.length - a.name.length)[0];

  if (!match) {
    alert(`Unknown command: /${raw.split(' ')[0]}`);
    return false;
  }

  const rest = raw.slice(match.name.length).trim();
  const args = {};
  if (match.arg) {
    if (!rest && match.arg.required) {
      alert(`/${match.name} needs a ${match.arg.name}.`);
      return false;
    }
    if (rest) args[match.arg.name] = rest;
  }

  await api(`/api/sessions/${encodeURIComponent(destinationJid)}/commands`, {
    method: 'POST',
    body: JSON.stringify({
      command: match.name,
      args,
      ...(match.name === 'gpt-usage' ? { source: 'composer' } : {}),
      ...(destinationLifeGeneration ? { lifeGeneration: destinationLifeGeneration } : {}),
    }),
  }).catch(async (err) => {
    if (destinationJid === LIFE_JID && state.mode === 'life' && state.activeJid === LIFE_JID) {
      await enterLifeMode();
    }
    alert(err.message);
  });

  return true;
}

// ── slash autocomplete ───────────────────────────────────────────────────

function updateAutocomplete() {
  const value = input.value;
  if (!value.startsWith('/')) return hideAutocomplete();

  const raw = value.slice(1);
  const command = state.commands
    .filter((c) => raw.startsWith(`${c.name} `))
    .sort((a, b) => b.name.length - a.name.length)[0];

  // Once a complete command with an argument is typed, switch to suggesting
  // values for that argument instead of more command names.
  if (command && command.arg) {
    const partial = raw.slice(command.name.length).trim().toLowerCase();
    let options = [];
    if (command.arg.kind === 'model') {
      options = state.models
        .map((m) => m.ref)
        .filter((ref) => ref.toLowerCase().includes(partial))
        .slice(0, 40);
    } else if (command.arg.kind === 'thinking') {
      options = THINKING_LEVELS.filter((level) => level.startsWith(partial));
    }

    if (options.length > 0) {
      state.ac = {
        open: true,
        mode: 'arg',
        command,
        items: options.map((value2) => ({ name: value2, description: '' })),
        index: 0,
      };
      return renderAutocomplete();
    }
    return hideAutocomplete();
  }

  const query = raw.toLowerCase();
  const items = state.commands.filter((c) => c.name.toLowerCase().includes(query));
  if (items.length === 0) return hideAutocomplete();

  state.ac = { open: true, mode: 'command', items, index: 0 };
  renderAutocomplete();
}

/**
 * Tap vs scroll.
 *
 * Selection used to fire on `pointerdown`, which meant dragging the list to
 * scroll it immediately picked whatever item the finger landed on. Selection
 * now happens on pointerUP, and only if the pointer barely moved — so a drag
 * scrolls and a tap selects.
 */
const TAP_SLOP_PX = 10;
// Movement is the real scroll-vs-tap discriminator; this only rejects a finger
// left resting on the list. Kept generous so a slow, deliberate tap still works.
const TAP_MAX_MS = 1500;
let acPointer = null;

function bindAutocompleteTaps(box) {
  box.addEventListener(
    'pointerdown',
    (e) => {
      const row = e.target.closest('.ac-item');
      acPointer = row ? { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId } : null;
    },
    { passive: true },
  );

  const cancel = () => {
    acPointer = null;
  };
  box.addEventListener('pointercancel', cancel, { passive: true });
  box.addEventListener('pointerleave', cancel, { passive: true });

  box.addEventListener('pointerup', (e) => {
    const start = acPointer;
    acPointer = null;
    if (!start || e.pointerId !== start.id) return;

    const row = e.target.closest('.ac-item');
    if (!row) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_SLOP_PX) return; // a scroll
    if (Date.now() - start.t > TAP_MAX_MS) return; // a long press

    e.preventDefault();
    const index = Number(row.dataset.index);
    applyAutocomplete(state.ac.items[index]);
  });
}

function renderAutocomplete() {
  const box = $('autocomplete');
  box.textContent = '';
  box.hidden = false;
  syncAutocompleteHeight();

  // Listeners are delegated and bound once; rows are rebuilt on every keystroke.
  if (!box.dataset.bound) {
    bindAutocompleteTaps(box);
    box.dataset.bound = '1';
  }

  box.append(el('div', 'ac-head', state.ac.mode === 'arg' ? 'Values' : 'Commands'));

  state.ac.items.forEach((item, i) => {
    const row = el('div', `ac-item${i === state.ac.index ? ' sel' : ''}`);
    row.dataset.index = String(i);
    const name = el('div', 'ac-name');
    name.append(document.createTextNode(state.ac.mode === 'arg' ? item.name : `/${item.name}`));
    if (state.ac.mode === 'command' && item.arg) {
      name.append(el('span', 'arg', ` [${item.arg.name}]`));
    }
    row.append(name);
    if (item.description) row.append(el('div', 'ac-desc', item.description));
    box.append(row);
  });

  // Arrow-key navigation must not walk the selection out of view.
  const selected = box.querySelector('.ac-item.sel');
  if (selected) selected.scrollIntoView({ block: 'nearest' });
}

function applyAutocomplete(item) {
  if (!item) return;

  if (state.ac.mode === 'arg') {
    input.value = `/${state.ac.command.name} ${item.name}`;
    hideAutocomplete();
  } else {
    // Leave the cursor after a trailing space when the command takes an
    // argument, so the value list opens immediately.
    input.value = `/${item.name}${item.arg ? ' ' : ''}`;
    if (item.arg) updateAutocomplete();
    else hideAutocomplete();
  }
  voiceIme.sync(input);

  input.focus();
  autoGrow();
}

function hideAutocomplete() {
  state.ac = { open: false, items: [], index: 0, mode: null };
  $('autocomplete').hidden = true;
}

// ── image lightbox ───────────────────────────────────────────────────────

const lb = {
  urls: [],
  index: 0,
  // A Dashboard pane that opened the viewer: annotations attach to its
  // composer ({ canAttach(), attach(file, sourceUrl) }) instead of the chat's.
  target: null,
  drag: null,
  scale: 1,
  x: 0,
  y: 0,
  startScale: 1,
  startX: 0,
  startY: 0,
  pinchDist: 0,
  pinchCenter: { x: 0, y: 0 },
  isPinching: false,
  isPanning: false,
  panStartX: 0,
  panStartY: 0,
  lastTap: 0,
  lastTapX: 0,
  lastTapY: 0,
  lastTouchAt: 0,
  committed: 1,
  fitW: 0,
  fitH: 0,
  stageCx: 0,
  stageCy: 0,
  pinchMax: 4,
  lastPinchX: 0,
  lastPinchY: 0,
  panBounds: { x: 0, y: 0 },
  panVX: 0,
  panVY: 0,
  panT: 0,
  commitTimer: 0,
};

const LB_VIDEO_RE = /\.(mp4|webm|mov|m4v)$/i;

function isLightboxVideo(url) {
  return LB_VIDEO_RE.test(String(url || '').split(/[?#]/)[0]);
}

/** The element currently shown in the viewer: the video for a video item. */
function lbMedia() {
  const video = $('lb-video');
  return video && !video.hidden ? video : $('lb-img');
}

function releaseLightboxVideo() {
  const video = $('lb-video');
  if (!video) return;
  video.pause();
  video.removeAttribute('src');
  video.load();
  video.hidden = true;
}

/*
 * Zoom stays sharp at rest. A pinch or double-tap scales with a transform
 * (cheap, a little soft mid-gesture); once it settles, the zoom is baked into
 * the image's layout size so the browser re-rasterises it from the full
 * resolution bitmap. `lb.committed` is the part of `lb.scale` held by layout
 * and the transform carries only the remainder, so re-basing never moves the
 * picture. Layout never exceeds one image pixel per device pixel, which keeps
 * the rasterised layer no larger than the decoded image itself.
 */
function lbFitSize() {
  const img = $('lb-img');
  if (lb.committed === 1 && img) {
    lb.fitW = img.offsetWidth;
    lb.fitH = img.offsetHeight;
  }
  return { w: lb.fitW || 1, h: lb.fitH || 1 };
}

/** The zoom at which one image pixel lands on one device pixel. */
function lbNativeScale() {
  const { w } = lbFitSize();
  return ($('lb-img').naturalWidth || w) / (w * Math.max(1, window.devicePixelRatio || 1));
}

function lbMaxScale() {
  return Math.min(10, Math.max(4, lbNativeScale() * 2));
}

function setLightboxCommitted(target) {
  const img = $('lb-img');
  if (!img || lbMedia() !== img) return;
  const { w, h } = lbFitSize();
  lb.committed = target;
  if (target === 1) {
    img.classList.remove('zoomed');
    img.style.width = img.style.height = img.style.borderRadius = '';
  } else {
    img.classList.add('zoomed');
    img.style.width = `${w * target}px`;
    img.style.height = `${h * target}px`;
  }
  img.style.transition = 'none';
  img.style.transform = `translate3d(${lb.x}px, ${lb.y}px, 0) scale(${lb.scale / lb.committed})`;
  void img.offsetWidth; // flush, so a following transition starts from this frame
}

function scheduleLightboxCommit(delay = 0) {
  clearTimeout(lb.commitTimer);
  lb.commitTimer = setTimeout(() => {
    if (lb.isPinching || lb.isPanning || $('lightbox').hidden) return;
    const target = lb.scale > 1.01 ? Math.min(lb.scale, Math.max(1, lbNativeScale())) : 1;
    if (Math.abs(target - lb.committed) > 0.01) setLightboxCommitted(target);
  }, delay);
}

/** Pan limits at a zoom: the picture may not pull away from a screen edge. */
function lbPanBounds(scale = lb.scale) {
  const stage = $('lb-stage');
  const { w, h } = lbFitSize();
  return {
    x: Math.max(0, (w * scale - stage.clientWidth) / 2),
    y: Math.max(0, (h * scale - stage.clientHeight) / 2),
  };
}

function rubberBand(value, limit) {
  if (value > limit) return limit + (value - limit) / 3;
  if (value < -limit) return -limit + (value + limit) / 3;
  return value;
}

function clampLightboxPan() {
  const b = lbPanBounds();
  lb.x = Math.max(-b.x, Math.min(b.x, lb.x));
  lb.y = Math.max(-b.y, Math.min(b.y, lb.y));
}

/** Zoom to `scale`, keeping the image point under (clientX, clientY) in place. */
function zoomLightboxAt(scale, clientX, clientY, animate = true) {
  const rect = $('lb-stage').getBoundingClientRect();
  const dx = clientX - (rect.left + rect.width / 2);
  const dy = clientY - (rect.top + rect.height / 2);
  const k = scale / lb.scale;
  lb.x = dx - (dx - lb.x) * k;
  lb.y = dy - (dy - lb.y) * k;
  lb.scale = scale;
  clampLightboxPan();
  applyLightboxTransform(animate);
  scheduleLightboxCommit(animate ? 240 : 120);
}

/** Double-tap: zoom in to where the finger is (native detail, 2.5–4×), or back out. */
function toggleLightboxZoomAt(clientX, clientY) {
  if (lb.scale > 1.05) {
    resetLightboxTransform(true);
    return;
  }
  const target = Math.min(lbMaxScale(), Math.max(2.5, Math.min(4, lbNativeScale())));
  zoomLightboxAt(target, clientX, clientY);
}

function resetLightboxTransform(animate = false) {
  clearTimeout(lb.commitTimer);
  if (lb.committed !== 1) setLightboxCommitted(1);
  lb.scale = 1;
  lb.x = 0;
  lb.y = 0;
  lb.drag = null;
  lb.isPinching = false;
  lb.isPanning = false;
  const img = lbMedia();
  if (img) {
    if (animate) {
      img.style.transition = 'transform 0.2s cubic-bezier(0.2, 0, 0.2, 1)';
    } else {
      img.style.transition = 'none';
    }
    img.style.transform = 'translate3d(0px, 0px, 0) scale(1)';
  }
}

function applyLightboxTransform(animate = false) {
  const img = lbMedia();
  if (!img) return;
  img.style.transition = animate ? 'transform 0.22s cubic-bezier(0.16, 1, 0.3, 1)' : 'none';
  img.style.transform = `translate3d(${lb.x}px, ${lb.y}px, 0) scale(${lb.scale / lb.committed})`;
}

/** Every image and video currently in the transcript, in reading order. */
function collectTranscriptMedia() {
  const seen = new Set();
  const urls = [];
  for (const n of document.querySelectorAll(
    '#messages .msg-files img, #messages .msg-text img, #messages .msg-inline-media img, #messages .video-file video',
  )) {
    // Chat video posters carry a `#t=` start-time fragment; the album keys on the file.
    const src = n.getAttribute('src')?.replace(/#t=[\d.]+$/, '');
    if (src && !seen.has(src)) {
      seen.add(src);
      urls.push(src);
    }
  }
  return urls;
}

let lightboxAlbumGeneration = 0;

function canAnnotateImage() {
  if (lb.target) return lb.target.canAttach();
  return Boolean(state.activeJid && !state.previewingDeleted && !state.selectionPending &&
    !state.uploading && !input.disabled && !btwWorkspace.isSide());
}

/** Move the picture from `rect` (where drawing left it) to its viewer spot. */
function glideLightboxFrom(rect) {
  const img = $('lb-img');
  if (!rect?.width || !rect?.height) return;
  const now = img.getBoundingClientRect();
  if (!now.width) return;
  const k = rect.width / now.width;
  const dx = rect.left + rect.width / 2 - (now.left + now.width / 2);
  const dy = rect.top + rect.height / 2 - (now.top + now.height / 2);
  if (Math.abs(k - 1) < 0.005 && Math.hypot(dx, dy) < 0.5) return;
  img.style.transition = 'none';
  img.style.transform = `translate3d(${lb.x + dx}px, ${lb.y + dy}px, 0) scale(${(lb.scale / lb.committed) * k})`;
  void img.offsetWidth;
  applyLightboxTransform(true);
}

// The pencil draws on the viewer's own picture, in place (no second window):
// the canvas takes the photo's spot and zoom, and hands them back on Cancel.
const imageAnnotator = createImageAnnotator({
  host: $('lightbox'),
  media: () => $('lb-img'),
  fitSize: () => {
    const img = $('lb-img');
    return img.naturalWidth && lb.committed === 1
      ? { w: img.offsetWidth, h: img.offsetHeight }
      : null;
  },
  onClose: (view, rect) => {
    if ($('lightbox').hidden || lbMedia() !== $('lb-img')) return;
    if (lb.committed !== 1) setLightboxCommitted(1);
    if (view && view.scale > 1.01) {
      const { w } = lbFitSize();
      const k = view.fitW > 0 ? w / view.fitW : 1;
      lb.scale = Math.min(lbMaxScale(), view.scale);
      lb.x = view.x * k * (lb.scale / view.scale);
      lb.y = view.y * k * (lb.scale / view.scale);
      clampLightboxPan();
    } else {
      lb.scale = 1;
      lb.x = 0;
      lb.y = 0;
    }
    applyLightboxTransform(false);
    glideLightboxFrom(rect);
    if (lb.scale > 1.01) scheduleLightboxCommit(260);
  },
  onError: showToast,
  onConfirm: (file, destination) => {
    if (destination.target) {
      if (!destination.target.canAttach()) return false;
      destination.target.attach(file, destination.source);
      closeLightbox();
      return true;
    }
    if (!canAnnotateImage() || state.activeJid !== destination.jid ||
      sessionSelectionGeneration !== destination.selection) return false;
    // Annotating an image still waiting in the composer replaces it in place;
    // an image from the transcript is added as a new attachment.
    const index = state.attachments.findIndex((a) => a.url && a.url === destination.source);
    if (index >= 0) replaceAttachment(index, file);
    else addFiles([file]);
    closeLightbox();
    return true;
  },
});
$('lb-annotate').addEventListener('click', () => {
  const url = lb.urls[lb.index];
  if (!url || isLightboxVideo(url) || !canAnnotateImage()) return;
  // Drawing starts where the user was looking: same spot, same zoom. The
  // photo's layout goes back to its fit (the transform keeps the zoom), so the
  // canvas can be measured against it.
  const from = $('lb-img').getBoundingClientRect();
  clearTimeout(lb.commitTimer);
  lb.drag = null;
  lb.isPinching = false;
  lb.isPanning = false;
  const fitW = lbFitSize().w;
  if (lb.committed !== 1) setLightboxCommitted(1);
  void imageAnnotator.open(
    url,
    {
      jid: state.activeJid,
      selection: sessionSelectionGeneration,
      source: url,
      target: lb.target,
    },
    { view: { scale: lb.scale, x: lb.x, y: lb.y, fitW }, from },
  );
});

function openLightbox(url, urls, target = null) {
  const generation = ++lightboxAlbumGeneration;
  lb.target = target;
  lb.urls = urls && urls.length ? urls : collectTranscriptMedia();
  lb.index = Math.max(0, lb.urls.indexOf(url));
  $('lightbox').hidden = false;
  $('lightbox').classList.toggle('single', lb.urls.length < 2);
  setLightboxChrome(true);
  document.body.style.overflow = 'hidden';
  resetLightboxTransform(false);
  buildFilmstrip();
  showLightboxImage();
  // A tap in the transcript only sees the loaded page of images; widen it to
  // the whole session album (the ⋯ → Media list) once that arrives.
  if (!urls && state.activeJid) void widenLightboxToAlbum(url, state.activeJid, generation);
}

function sameMediaUrl(a, b) {
  try {
    const x = new URL(a, location.href);
    const y = new URL(b, location.href);
    return x.origin === y.origin && x.pathname === y.pathname && x.search === y.search;
  } catch {
    return a === b;
  }
}

async function widenLightboxToAlbum(url, jid, generation) {
  let items;
  try {
    ({ items } = await api(withLifeGeneration(`/api/sessions/${encodeURIComponent(jid)}/media`, jid)));
  } catch {
    return; // The transcript-only album keeps working.
  }
  if (generation !== lightboxAlbumGeneration || $('lightbox').hidden || state.activeJid !== jid) return;
  // The API lists newest first; the transcript reads oldest first.
  const album = items
    .filter((i) => i.type === 'image' || i.type === 'video')
    .map((i) => i.url)
    .reverse();
  // Follow whichever image is showing now, which may differ from the one tapped.
  const current = lb.urls[lb.index] ?? url;
  const index = album.findIndex((u) => sameMediaUrl(u, current));
  if (index < 0 || album.length <= lb.urls.length) return;
  lb.urls = album;
  lb.index = index;
  $('lightbox').classList.toggle('single', lb.urls.length < 2);
  buildFilmstrip();
  // Only the counter/strip/neighbours change; do not reload or re-animate the
  // image the user is already looking at (or zooming into).
  $('lb-count').textContent = `${lb.index + 1} / ${lb.urls.length}`;
  $('lb-prev').disabled = lb.index === 0;
  $('lb-next').disabled = lb.index === lb.urls.length - 1;
  syncFilmstrip();
}

/** Thumbnail strip: jumping to image 12 of 16 should not need 11 swipes. */
function buildFilmstrip() {
  const strip = $('lb-strip');
  strip.textContent = '';
  if (lb.urls.length < 2) return;

  lb.urls.forEach((url, i) => {
    const btn = el('button', 'lb-thumb');
    btn.type = 'button';
    btn.setAttribute('aria-label', `Image ${i + 1}`);
    btn.dataset.index = String(i);

    // Numbered placeholder card (0 bandwidth upfront)
    const num = el('span', 'lb-thumb-num', String(i + 1));
    btn.append(num);

    if (isLightboxVideo(url)) {
      // First frame as the thumbnail, plus a play mark so it reads as video.
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.addEventListener('loadeddata', () => video.classList.add('loaded'));
      btn.append(video, el('span', 'lb-thumb-play', '▶'));
      btn.setAttribute('aria-label', `Video ${i + 1}`);
    } else {
      const img = el('img');
      img.alt = '';
      img.onload = () => img.classList.add('loaded');
      btn.append(img);
    }

    btn.addEventListener('click', () => {
      const dir = i > lb.index ? 1 : -1;
      lb.index = i;
      showLightboxImage(dir);
    });
    strip.append(btn);
  });
}

function syncFilmstrip() {
  const strip = $('lb-strip');
  const total = lb.urls.length;
  const curr = lb.index;

  // Background window: current index and +/- 2 neighbors
  const start = Math.max(0, curr - 2);
  const end = Math.min(total - 1, curr + 2);

  [...strip.children].forEach((btn, i) => {
    const active = i === curr;
    btn.classList.toggle('active', active);
    if (active) btn.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });

    // Only load thumbnail image if within the active +/- 2 window
    if (i >= start && i <= end) {
      const thumb = btn.querySelector('img, video');
      const url = lb.urls[i];
      if (thumb && !thumb.getAttribute('src') && url) {
        thumb.src = thumb.tagName === 'VIDEO' ? `${url}#t=0.1` : url;
      }
    }
  });
}

function closeLightbox() {
  imageAnnotator.close();
  lb.target = null;
  lightboxAlbumGeneration++;
  releaseLightboxVideo();
  setLightboxChrome(true);
  $('lightbox').hidden = true;
  document.body.style.overflow = '';
  resetLightboxTransform(false);
}

/**
 * Show the current image. `direction` (+1/-1) slides the new one in from that
 * side, so paging reads as movement through a sequence instead of a hard cut.
 */
function showLightboxImage(direction = 0) {
  const url = lb.urls[lb.index];
  const isVideo = isLightboxVideo(url);
  $('lb-annotate').hidden = isVideo || !canAnnotateImage();
  // Leaving a video must stop it; landing on one swaps the visible element.
  releaseLightboxVideo();
  $('lb-img').hidden = isVideo;
  if (isVideo) {
    const video = $('lb-video');
    video.src = url;
    video.hidden = false;
  }
  const img = lbMedia();

  resetLightboxTransform(false);

  img.style.transition = 'none';
  img.style.transform = direction ? `translateX(${direction * 36}px)` : 'translateX(0)';
  img.style.opacity = direction ? '0' : '1';
  img.classList.remove('fit-up');
  if (!isVideo) img.src = url;
  $('lb-download').setAttribute('aria-label', isVideo ? 'Download video' : 'Download image');

  if (!isVideo) img.onload = () => {
    const stage = $('lb-stage').getBoundingClientRect();
    const small = img.naturalWidth < stage.width * 0.6 && img.naturalHeight < stage.height * 0.6;
    img.classList.toggle('fit-up', small);
  };

  requestAnimationFrame(() => {
    img.style.transition = 'transform 0.2s cubic-bezier(0.2, 0, 0.2, 1), opacity 0.2s ease';
    img.style.transform = 'translateX(0)';
    img.style.opacity = '1';
  });

  $('lb-count').textContent = `${lb.index + 1} / ${lb.urls.length}`;
  $('lb-open').href = url;
  $('lb-prev').disabled = lb.index === 0;
  $('lb-next').disabled = lb.index === lb.urls.length - 1;
  syncFilmstrip();

  // Background prefetch window: preload +/- 2 images (lb.index - 2, -1, +1, +2)
  for (const offset of [-2, -1, 1, 2]) {
    const targetIdx = lb.index + offset;
    if (targetIdx >= 0 && targetIdx < lb.urls.length && !isLightboxVideo(lb.urls[targetIdx])) {
      new Image().src = lb.urls[targetIdx];
    }
  }
}

function stepLightbox(delta) {
  const next = lb.index + delta;
  if (next < 0 || next >= lb.urls.length) return false;
  lb.index = next;
  showLightboxImage(delta);
  return true;
}

$('lb-close').addEventListener('click', closeLightbox);
$('lb-prev').addEventListener('click', () => stepLightbox(-1));
$('lb-next').addEventListener('click', () => stepLightbox(1));

$('lb-download')?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const url = lb.urls[lb.index];
  if (!url) return;

  try {
    const res = await fetch(url);
    const blob = await res.blob();
    const cleanUrl = url.split('#')[0].split('?')[0];
    const rawName = cleanUrl.split('/').pop() || 'image';
    const ext = blob.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    const filename = rawName.includes('.') ? rawName : `${rawName}.${ext}`;
    const file = new File([blob], filename, { type: blob.type || 'image/png' });

    // On iOS Safari / Android: Web Share API opens the native share sheet
    // ("儲存影像", "儲存到檔案", AirDrop, etc.) directly in place without navigating away!
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file],
          title: filename,
        });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return; // User simply closed the share sheet
      }
    }

    // Desktop browser fallback: trigger standard download to Downloads folder
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
    showToast(isLightboxVideo(url) ? '影片下載完成' : '圖片下載完成');
  } catch {
    const a = document.createElement('a');
    a.href = url;
    a.download = url.split('/').pop() || 'image.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
});

/*
 * The picture has the whole screen and the controls lie over it. A tap on the
 * picture fades them away and another brings them back, the way a photo app
 * does. Hidden, there is no ✕ to close with, so any tap brings them back
 * rather than closing. The tap waits out a double tap, which zooms instead.
 */
let lightboxChromeTimer = 0;
let lightboxPress = null;

function setLightboxChrome(visible) {
  clearTimeout(lightboxChromeTimer);
  lightboxChromeTimer = 0;
  $('lightbox').classList.toggle('chrome-hidden', !visible);
}

function cancelLightboxChromeTap() {
  clearTimeout(lightboxChromeTimer);
  lightboxChromeTimer = 0;
}

function toggleLightboxChromeSoon() {
  // A second click inside the wait is a double click: it zooms instead.
  if (lightboxChromeTimer) {
    cancelLightboxChromeTap();
    return;
  }
  lightboxChromeTimer = setTimeout(() => {
    lightboxChromeTimer = 0;
    if ($('lightbox').hidden || imageAnnotator.active) return;
    setLightboxChrome($('lightbox').classList.contains('chrome-hidden'));
  }, 300);
}

$('lightbox').addEventListener('mousedown', (e) => {
  lightboxPress = { x: e.clientX, y: e.clientY };
});

// Tapping the backdrop closes while the controls show; tapping the picture
// shows or hides them.
$('lightbox').addEventListener('click', (e) => {
  if (imageAnnotator.active) return;
  // A mouse drag that panned a zoomed picture is not a tap.
  const press = lightboxPress;
  lightboxPress = null;
  if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6) return;
  const hidden = $('lightbox').classList.contains('chrome-hidden');
  const backdrop = e.target === $('lightbox') || e.target === $('lb-stage');
  if (e.target === $('lb-img') || (hidden && (backdrop || e.target === $('lb-video')))) {
    toggleLightboxChromeSoon();
  } else if (backdrop) {
    closeLightbox();
  }
});

document.addEventListener('keydown', (e) => {
  if ($('lightbox').hidden || imageAnnotator.active) return;
  if (e.key === 'Escape') closeLightbox();
  else if (e.key === 'ArrowLeft') stepLightbox(-1);
  else if (e.key === 'ArrowRight') stepLightbox(1);
});

// ── Touch & Gesture Controller (Pinch-to-zoom, Pan, Double-tap, Swipe) ──

const lightboxEl = $('lightbox');
const SWIPE_PAGE_PX = 60;
const SWIPE_DISMISS_PX = 110;

lightboxEl.addEventListener(
  'touchstart',
  (e) => {
    // While drawing, the canvas owns every touch: no paging, no dismiss.
    if (imageAnnotator.active) return;
    if (e.target.closest('.lb-bar') || e.target.closest('.lb-nav') || e.target.closest('.lb-strip'))
      return;

    // A video keeps its native gestures: no zoom, and the bottom control band
    // (scrubber, play, fullscreen) must not start a page swipe.
    const video = $('lb-video');
    if (!video.hidden) {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      const box = video.getBoundingClientRect();
      const inControls =
        touch.clientX >= box.left && touch.clientX <= box.right &&
        touch.clientY >= box.bottom - 72 && touch.clientY <= box.bottom;
      if (inControls) return;
      lb.drag = { x: touch.clientX, y: touch.clientY, axis: null };
      video.style.transition = 'none';
      return;
    }

    // 1. Two-finger pinch gesture
    if (e.touches.length === 2) {
      if (e.cancelable) e.preventDefault();
      lb.isPinching = true;
      lb.isPanning = false;
      lb.drag = null;
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      lb.pinchDist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      lb.startScale = lb.scale;
      lb.startX = lb.x;
      lb.startY = lb.y;
      lb.pinchCenter = {
        x: (t1.clientX + t2.clientX) / 2,
        y: (t1.clientY + t2.clientY) / 2,
      };
      lb.lastPinchX = lb.pinchCenter.x;
      lb.lastPinchY = lb.pinchCenter.y;
      const rect = $('lb-stage').getBoundingClientRect();
      lb.stageCx = rect.left + rect.width / 2;
      lb.stageCy = rect.top + rect.height / 2;
      lb.pinchMax = lbMaxScale();
      clearTimeout(lb.commitTimer);
      lbMedia().style.transition = 'none';
      return;
    }

    // 2. Single finger touch
    if (e.touches.length === 1) {
      const touch = e.touches[0];
      const now = Date.now();
      lb.lastTouchAt = now;

      // Double-tap zoom toggle
      if (
        now - lb.lastTap < 300 &&
        Math.hypot(touch.clientX - (lb.lastTapX || 0), touch.clientY - (lb.lastTapY || 0)) < 40
      ) {
        if (e.cancelable) e.preventDefault();
        lb.lastTap = 0;
        lb.isPanning = false;
        lb.drag = null;
        // The first tap's show/hide is still waiting: this was a double tap.
        cancelLightboxChromeTap();
        toggleLightboxZoomAt(touch.clientX, touch.clientY);
        return;
      }
      lb.lastTap = now;
      lb.lastTapX = touch.clientX;
      lb.lastTapY = touch.clientY;

      if (lb.scale > 1.05) {
        lb.isPanning = true;
        lb.panStartX = touch.clientX - lb.x;
        lb.panStartY = touch.clientY - lb.y;
        lb.panBounds = lbPanBounds();
        lb.panVX = lb.panVY = 0;
        lb.panT = performance.now();
      } else {
        lb.drag = { x: touch.clientX, y: touch.clientY, axis: null };
      }
      lbMedia().style.transition = 'none';
    }
  },
  { passive: false },
);

lightboxEl.addEventListener(
  'touchmove',
  (e) => {
    if (imageAnnotator.active) return;
    if (e.target.closest('.lb-bar') || e.target.closest('.lb-nav') || e.target.closest('.lb-strip'))
      return;

    // 1. Two-finger pinch scaling
    if (lb.isPinching && e.touches.length === 2) {
      if (e.cancelable) e.preventDefault();
      const t1 = e.touches[0];
      const t2 = e.touches[1];
      const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
      const ratio = dist / (lb.pinchDist || 1);
      const scale = Math.min(lb.pinchMax * 1.5, Math.max(0.5, lb.startScale * ratio));
      const k = scale / lb.startScale;

      // The image point first pinched stays under the fingers' midpoint.
      const cx = (t1.clientX + t2.clientX) / 2;
      const cy = (t1.clientY + t2.clientY) / 2;
      lb.x = cx - lb.stageCx - (lb.pinchCenter.x - lb.stageCx - lb.startX) * k;
      lb.y = cy - lb.stageCy - (lb.pinchCenter.y - lb.stageCy - lb.startY) * k;
      lb.scale = scale;
      lb.lastPinchX = cx;
      lb.lastPinchY = cy;

      applyLightboxTransform(false);
      return;
    }

    // 2. Single finger panning when zoomed in
    if (lb.isPanning && e.touches.length === 1) {
      if (e.cancelable) e.preventDefault();
      const touch = e.touches[0];
      const now = performance.now();
      const x = rubberBand(touch.clientX - lb.panStartX, lb.panBounds.x);
      const y = rubberBand(touch.clientY - lb.panStartY, lb.panBounds.y);
      const dt = Math.max(0.5, now - lb.panT);
      lb.panVX = 0.65 * ((x - lb.x) / dt) + 0.35 * lb.panVX;
      lb.panVY = 0.65 * ((y - lb.y) / dt) + 0.35 * lb.panVY;
      lb.panT = now;
      lb.x = x;
      lb.y = y;
      applyLightboxTransform(false);
      return;
    }

    // 3. Single finger swipe when 1x
    if (lb.drag && e.touches.length === 1) {
      const touch = e.touches[0];
      const dx = touch.clientX - lb.drag.x;
      const dy = touch.clientY - lb.drag.y;

      if (!lb.drag.axis && Math.hypot(dx, dy) > 8) {
        lb.drag.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      }

      const img = lbMedia();
      if (lb.drag.axis === 'x') {
        const atEnd = (dx > 0 && lb.index === 0) || (dx < 0 && lb.index === lb.urls.length - 1);
        img.style.transform = `translate3d(${atEnd ? dx / 4 : dx}px, 0, 0)`;
      } else if (lb.drag.axis === 'y') {
        img.style.transform = `translate3d(0, ${dy}px, 0)`;
        img.style.opacity = String(Math.max(0.3, 1 - Math.abs(dy) / 400));
      }
    }
  },
  { passive: false },
);

function endLightboxTouch(e) {
  if (imageAnnotator.active) return;
  if (lb.isPinching) {
    lb.isPinching = false;
    if (lb.scale < 1.05) {
      resetLightboxTransform(true);
    } else if (lb.scale > lb.pinchMax) {
      zoomLightboxAt(lb.pinchMax, lb.lastPinchX, lb.lastPinchY);
    } else {
      clampLightboxPan();
      applyLightboxTransform(true);
      scheduleLightboxCommit(240);
    }
    return;
  }

  if (lb.isPanning) {
    lb.isPanning = false;
    if (lb.scale < 1.05) {
      resetLightboxTransform(true);
      return;
    }
    // A flick carries on a little, then settles inside the edges.
    if (performance.now() - lb.panT < 80) {
      lb.x += lb.panVX * 160;
      lb.y += lb.panVY * 160;
    }
    clampLightboxPan();
    applyLightboxTransform(true);
    scheduleLightboxCommit(240);
    return;
  }

  if (lb.drag) {
    const img = lbMedia();
    const drag = lb.drag;
    lb.drag = null;

    img.style.transition = 'transform 0.18s ease, opacity 0.18s ease';

    const touch = e.changedTouches?.[0];
    const dx = touch ? touch.clientX - drag.x : 0;
    const dy = touch ? touch.clientY - drag.y : 0;

    if (drag.axis === 'y' && Math.abs(dy) > SWIPE_DISMISS_PX) {
      img.style.transform = `translate3d(0, ${dy > 0 ? 120 : -120}%, 0)`;
      img.style.opacity = '0';
      lightboxEl.style.transition = 'opacity 0.18s ease';
      lightboxEl.style.opacity = '0';
      setTimeout(() => {
        lightboxEl.style.transition = '';
        lightboxEl.style.opacity = '';
        closeLightbox();
      }, 170);
      return;
    }

    if (drag.axis === 'x' && Math.abs(dx) > SWIPE_PAGE_PX) {
      if (stepLightbox(dx < 0 ? 1 : -1)) return;
    }

    img.style.transform = 'translate3d(0, 0, 0)';
    img.style.opacity = '1';
  }
}

lightboxEl.addEventListener('touchend', endLightboxTouch);
lightboxEl.addEventListener('touchcancel', () => {
  if (!imageAnnotator.active) resetLightboxTransform(true);
});

let mousePanning = false;
let mouseStartX = 0;
let mouseStartY = 0;

$('lb-stage')?.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || !$('lightbox') || $('lightbox').hidden) return;
  if (lb.scale > 1.05) {
    mousePanning = true;
    mouseStartX = e.clientX - lb.x;
    mouseStartY = e.clientY - lb.y;
    lb.panBounds = lbPanBounds();
    lbMedia().style.transition = 'none';
    e.preventDefault();
  }
});

window.addEventListener('mousemove', (e) => {
  if (!mousePanning) return;
  lb.x = rubberBand(e.clientX - mouseStartX, lb.panBounds.x);
  lb.y = rubberBand(e.clientY - mouseStartY, lb.panBounds.y);
  applyLightboxTransform(false);
});

window.addEventListener('mouseup', () => {
  if (!mousePanning) return;
  mousePanning = false;
  clampLightboxPan();
  applyLightboxTransform(true);
  scheduleLightboxCommit(300);
});

// Desktop: double-click zooms at the pointer; a trackpad pinch (ctrl+wheel)
// zooms continuously and a plain wheel pans while zoomed in.
$('lb-img')?.addEventListener('dblclick', (e) => {
  if (Date.now() - lb.lastTouchAt < 800) return; // already handled as a double-tap
  toggleLightboxZoomAt(e.clientX, e.clientY);
});

$('lb-stage')?.addEventListener(
  'wheel',
  (e) => {
    if ($('lightbox').hidden || lbMedia() !== $('lb-img')) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const scale = Math.min(lbMaxScale(), Math.max(1, lb.scale * Math.exp(-e.deltaY * 0.01)));
      if (scale <= 1.01) resetLightboxTransform(false);
      else zoomLightboxAt(scale, e.clientX, e.clientY, false);
    } else if (lb.scale > 1.05) {
      e.preventDefault();
      lb.x -= e.deltaX;
      lb.y -= e.deltaY;
      clampLightboxPan();
      applyLightboxTransform(false);
    }
  },
  { passive: false },
);

// Rotating the phone changes the fit size the zoom is measured against.
window.addEventListener('resize', () => {
  if (!$('lightbox').hidden && lb.scale !== 1) resetLightboxTransform(false);
});

// ── recently deleted ─────────────────────────────────────────────────────

let trashSessions = [];
let trashSelectionMode = false;
let trashSelectedJids = new Set();
let trashMutationPending = false;
let trashReturnFocus = null;
let trashReturnsToSettings = false;
let trashLoadGeneration = 0;

function showTrashCount(count) {
  const badge = $('trash-count');
  badge.textContent = String(count);
  badge.hidden = count === 0;
}

async function refreshTrashCount({ navigation = null } = {}) {
  const loadGeneration = ++trashLoadGeneration;
  try {
    const { sessions } = await api('/api/sessions/deleted');
    if (
      loadGeneration !== trashLoadGeneration ||
      (navigation !== null && navigation !== lifeNavigationGeneration)
    )
      return null;
    showTrashCount(sessions.length);
    return sessions;
  } catch {
    return [];
  }
}

function fmtDate(iso) {
  if (!iso) return '';
  // SQLite timestamps are UTC without a marker; see timeLabel().
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
}

function resetTrashSelection() {
  trashSelectionMode = false;
  trashSelectedJids = new Set();
}

function updateTrashControls() {
  const hasSessions = trashSessions.length > 0;
  const selectedCount = trashSelectedJids.size;
  const allSelected = hasSessions && selectedCount === trashSessions.length;
  const list = $('trash-list');
  const selectToggle = $('btn-trash-select');
  const bulkBar = $('trash-bulk-bar');

  selectToggle.hidden = !hasSessions;
  selectToggle.textContent = trashSelectionMode ? 'Cancel' : 'Select';
  selectToggle.disabled = trashMutationPending;
  bulkBar.hidden = !hasSessions;
  $('btn-trash-delete-all').hidden = trashSelectionMode;
  $('trash-selection-tools').hidden = !trashSelectionMode;
  $('trash-selected-count').textContent = `${selectedCount} selected`;
  $('btn-trash-select-all').textContent = allSelected ? 'Clear all' : 'Select all';
  $('btn-trash-select-all').disabled = trashMutationPending;
  $('btn-trash-delete-selected').disabled = selectedCount === 0 || trashMutationPending;
  $('btn-trash-delete-all').disabled = trashMutationPending;
  list.classList.toggle('selecting', trashSelectionMode);
  list.setAttribute('aria-busy', String(trashMutationPending));
  for (const control of list.querySelectorAll('button, input')) {
    control.disabled = trashMutationPending;
  }
}

function toggleTrashSelection(jid) {
  if (!trashSelectionMode || trashMutationPending) return;
  if (trashSelectedJids.has(jid)) trashSelectedJids.delete(jid);
  else trashSelectedJids.add(jid);
  renderTrashSessions();
}

function enterTrashSelection(jid = null) {
  if (trashMutationPending) return;
  if (!trashSelectionMode) {
    trashSelectionMode = true;
    trashSelectedJids = new Set();
  }
  if (jid) trashSelectedJids.add(jid);
  renderTrashSessions();
}

function renderTrashSessions() {
  const list = $('trash-list');
  list.textContent = '';
  list.setAttribute('role', 'list');

  if (trashSessions.length === 0) {
    $('trash-note').textContent = 'Nothing here. Deleted sessions appear for 30 days.';
    updateTrashControls();
    return;
  }
  if (!trashMutationPending) {
    $('trash-note').textContent =
      'Deleted sessions are kept for 30 days. Long-press a session to select several.';
  }

  for (const s of trashSessions) {
    const selected = trashSelectedJids.has(s.jid);
    const item = el(
      'div',
      `trash-item${trashSelectionMode ? ' selecting' : ''}${selected ? ' selected' : ''}`,
    );
    item.dataset.jid = s.jid;
    item.setAttribute('role', 'listitem');

    const main = el('div', 'trash-item-main');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'trash-select-input';
    checkbox.checked = selected;
    checkbox.hidden = !trashSelectionMode;
    checkbox.setAttribute('aria-label', `Select ${s.name}`);
    checkbox.addEventListener('click', (event) => event.stopPropagation());
    checkbox.addEventListener('change', () => toggleTrashSelection(s.jid));

    const copy = el('div', 'trash-item-copy');
    copy.append(el('div', 't-name', s.name));
    copy.append(el('div', 't-meta', `deleted ${fmtDate(s.deletedAt)} · ${s.events} messages`));
    main.append(checkbox, copy);
    main.addEventListener('click', () => toggleTrashSelection(s.jid));
    bindLongPress(main, () => enterTrashSelection(s.jid));
    item.append(main);

    if (!trashSelectionMode) {
      const actions = el('div', 'trash-actions');

      const preview = el('button', null, 'Preview');
      preview.addEventListener('click', () => {
        closeTrash();
        closeDrawer();
        void openDeletedSession(s.jid, s.name);
      });

      const restore = el('button', 'primary', 'Restore');
      restore.addEventListener('click', async () => {
        const navigation = beginStandardNavigation();
        await api(`/api/sessions/${encodeURIComponent(s.jid)}/restore`, { method: 'POST' });
        if (navigation !== lifeNavigationGeneration) return;
        await loadSessions();
        await refreshTrashCount({ navigation });
        if (navigation !== lifeNavigationGeneration) return;
        closeTrash();
        closeDrawer();
        await openStandardSession(s.jid, navigation);
      });

      const forever = el('button', 'danger', 'Delete forever');
      forever.addEventListener('click', () => {
        void purgeTrashSessions({
          jids: [s.jid],
          confirmation: `Permanently delete "${s.name}"? This also removes pi's session files and cannot be undone.`,
        });
      });

      actions.append(preview, restore, forever);
      item.append(actions);
    }
    list.append(item);
  }
  updateTrashControls();
}

async function purgeTrashSessions({ all = false, jids = [], confirmation = '' } = {}) {
  if (trashMutationPending) return;
  const targets = all ? trashSessions.map((session) => session.jid) : [...new Set(jids)];
  if (targets.length === 0) return;
  const targetSessions = targets.map((jid) => trashSessions.find((session) => session.jid === jid));
  if (
    targetSessions.some(
      (session) => !session?.storageToken || !session?.deletionToken || !session?.deletedAt,
    )
  ) {
    $('trash-note').textContent = 'Could not delete: refresh Recently Deleted and try again.';
    return;
  }
  const storageTokens = targetSessions.map((session) => session.storageToken);
  const deletionTokens = targetSessions.map((session) => session.deletionToken);
  const deletedAts = targetSessions.map((session) => session.deletedAt);

  const noun = targets.length === 1 ? 'session' : 'sessions';
  const prompt =
    confirmation ||
    (all
      ? `Permanently delete all ${targets.length} recently deleted ${noun}? This cannot be undone.`
      : `Permanently delete ${targets.length} selected ${noun}? This cannot be undone.`);
  if (!confirm(prompt)) return;

  const targetSet = new Set(targets);
  trashMutationPending = true;
  $('trash-note').textContent = 'Deleting permanently…';
  updateTrashControls();

  try {
    await api('/api/sessions/deleted/purge', {
      method: 'POST',
      // Delete all is intentionally the exact identity set rendered when the
      // user confirmed, never a server-wide wildcard that can catch a session
      // trashed concurrently on another device.
      body: JSON.stringify({ jids: targets, storageTokens, deletionTokens, deletedAts }),
    });
  } catch (error) {
    trashMutationPending = false;
    if (!$('trash-sheet').hidden) {
      renderTrashSessions();
      $('trash-note').textContent = `Could not delete: ${error.message}`;
      updateTrashControls();
    }
    return;
  }

  // POST success is the commit point. Invalidate every older trash GET before
  // applying its exact target set, so a delayed sheet load cannot resurrect a
  // row that the server already destroyed.
  trashLoadGeneration += 1;
  trashSessions = trashSessions.filter((session) => !targetSet.has(session.jid));
  showTrashCount(trashSessions.length);
  const purgedActivePreview =
    state.previewingDeleted && state.activeJid && targetSet.has(state.activeJid);
  resetTrashSelection();
  trashMutationPending = false;
  if (!$('trash-sheet').hidden) renderTrashSessions();

  // Reconcile races from other devices in the background. This is
  // authoritative when available, but strictly best-effort after commit.
  const reconciliationGeneration = ++trashLoadGeneration;
  void (async () => {
    try {
      const { sessions } = await api('/api/sessions/deleted');
      if (reconciliationGeneration !== trashLoadGeneration) return;
      trashSessions = sessions;
      showTrashCount(sessions.length);
      if (!$('trash-sheet').hidden) renderTrashSessions();
    } catch {
      // The known POST result above remains successful and visible.
    }
  })();

  if (purgedActivePreview) {
    closeTrash();
    const fallbackNavigation = beginStandardNavigation();
    await selectStandardCandidates(
      standardSelectionCandidates(standardFallbackJid()),
      fallbackNavigation,
    );
    // Refresh the drawer independently; even failure here cannot resurrect the
    // deleted preview or reinterpret the committed POST as a purge failure.
    void loadSessions().catch(() => {});
  }
}

function trashFocusableControls() {
  return [
    ...$('trash-sheet').querySelectorAll(
      'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
    ),
  ].filter((element) => !element.hidden && element.getClientRects().length > 0);
}

function enterTrashModal() {
  const sheet = $('trash-sheet');
  if (!sheet.hidden) return;
  trashReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  sheet.hidden = false;
  $('btn-trash-close').focus({ preventScroll: true });
}

async function openTrash() {
  if (state.selectionPending) return;
  const navigation = beginStandardNavigation();
  const loadGeneration = ++trashLoadGeneration;
  resetTrashSelection();
  if (!trashMutationPending) trashSessions = [];
  enterTrashModal();
  if (trashMutationPending) {
    renderTrashSessions();
    $('trash-note').textContent = 'Deleting permanently…';
  } else {
    $('trash-list').textContent = '';
    $('trash-note').textContent = 'Loading…';
    updateTrashControls();
  }

  try {
    const { sessions } = await api('/api/sessions/deleted');
    if (
      loadGeneration !== trashLoadGeneration ||
      navigation !== lifeNavigationGeneration ||
      $('trash-sheet').hidden
    )
      return;
    trashSessions = sessions;
    showTrashCount(sessions.length);
    renderTrashSessions();
  } catch (error) {
    if (loadGeneration !== trashLoadGeneration || $('trash-sheet').hidden) return;
    $('trash-note').textContent = `Could not load: ${error.message}`;
    updateTrashControls();
  }
}

function closeTrash({ explicitDismissal = false } = {}) {
  const sheet = $('trash-sheet');
  if (sheet.hidden) return;
  trashLoadGeneration += 1;
  sheet.hidden = true;
  resetTrashSelection();
  const returnFocus = trashReturnFocus;
  const openedFromSettings = trashReturnsToSettings;
  const restoreSettings = explicitDismissal && openedFromSettings;
  trashReturnFocus = null;
  trashReturnsToSettings = false;

  // Settings stays open underneath this page so Back reveals it without a
  // second, wrong-direction entrance animation. Destination navigation closes
  // both pages instead of leaving Settings over the selected session.
  if (openedFromSettings && !explicitDismissal && $('settings-dialog').open) closeSettings();

  const anotherModalOwnsFocus = [...document.querySelectorAll('dialog[open]')].some(
    (dialog) => dialog !== $('settings-dialog'),
  );
  if (restoreSettings && !anotherModalOwnsFocus) {
    if ($('settings-dialog').open) {
      $('btn-trash').focus({ preventScroll: true });
    } else {
      // Back from Recently deleted: Settings is already "underneath", so it
      // must not slide in again from the wrong side.
      void openSettings({ animate: false }).then(() =>
        $('btn-trash').focus({ preventScroll: true }),
      );
    }
  } else if (returnFocus?.isConnected && !returnFocus.disabled && !returnFocus.closest('[inert]')) {
    queueMicrotask(() => returnFocus.focus({ preventScroll: true }));
  }
}

$('btn-trash').addEventListener('click', () => {
  trashReturnsToSettings = $('settings-dialog').open;
  if (!trashReturnsToSettings) closeSettings();
  openTrash();
});
$('btn-trash-close').addEventListener('click', () => closeTrash({ explicitDismissal: true }));
$('btn-trash-select').addEventListener('click', () => {
  if (trashSelectionMode) {
    resetTrashSelection();
    renderTrashSessions();
  } else {
    enterTrashSelection();
  }
});
$('btn-trash-select-all').addEventListener('click', () => {
  if (trashMutationPending) return;
  trashSelectedJids =
    trashSelectedJids.size === trashSessions.length
      ? new Set()
      : new Set(trashSessions.map((session) => session.jid));
  renderTrashSessions();
});
$('btn-trash-delete-selected').addEventListener('click', () => {
  void purgeTrashSessions({ jids: [...trashSelectedJids] });
});
$('btn-trash-delete-all').addEventListener('click', () => {
  void purgeTrashSessions({ all: true });
});
$('trash-sheet').addEventListener('click', (e) => {
  if (e.target === $('trash-sheet')) closeTrash({ explicitDismissal: true });
});
$('trash-sheet').addEventListener('cancel', (e) => {
  e.preventDefault();
  closeTrash({ explicitDismissal: true });
});
$('trash-sheet').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeTrash({ explicitDismissal: true });
    return;
  }
  if (e.key !== 'Tab') return;
  const controls = trashFocusableControls();
  if (controls.length === 0) {
    e.preventDefault();
    $('btn-trash-close').focus({ preventScroll: true });
    return;
  }
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus({ preventScroll: true });
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
});

$('btn-restore-inline').addEventListener('click', async () => {
  if (!state.activeJid) return;
  const jid = state.activeJid;
  const navigation = beginStandardNavigation();
  await api(`/api/sessions/${encodeURIComponent(jid)}/restore`, { method: 'POST' });
  if (navigation !== lifeNavigationGeneration) return;
  await loadSessions();
  await refreshTrashCount({ navigation });
  if (navigation !== lifeNavigationGeneration) return;
  await openStandardSession(jid, navigation);
});

// ── keyboard-aware sizing ────────────────────────────────────────────────

/**
 * Cap the autocomplete to the space actually visible.
 *
 * Opening the on-screen keyboard changes only the VISUAL viewport; the layout
 * viewport (and therefore vh/dvh) stays at full screen height on iOS. Without
 * this the list is sized against a viewport taller than what you can see and
 * runs off the top of the screen instead of scrolling.
 */
/**
 * The height sheets, menus and the autocomplete may use. Only the on-screen
 * keyboard makes it less than the layout viewport, and the shell knows when
 * the keyboard is up (`keyboard-shell`, viewport-shell.js). With no keyboard
 * iOS can still report a visual viewport a few dozen px tall (iPhone turned
 * sideways, after Send): the Model and Thinking sheets were capped to it and
 * showed only their title at the bottom edge (iPhone screenshot 2026-11-28,
 * 「Thinking 也會看不見」).
 */
function visibleHeight() {
  const root = document.documentElement;
  const layout = Math.max(window.innerHeight || 0, root.clientHeight || 0);
  const vv = window.visualViewport;
  if (!vv || !root.classList.contains('keyboard-shell')) return layout;
  return Math.min(layout, vv.height);
}

/** Sheets are capped to the visible viewport, which the keyboard shrinks. */
function syncSheetHeight() {
  document.documentElement.style.setProperty('--sheet-max', `${Math.round(visibleHeight() * 0.86)}px`);
}

function syncAutocompleteHeight() {
  const available = visibleHeight();
  const composer = $('composer').getBoundingClientRect().height;
  // Leave room for the composer, the attachment chips and a little breathing space.
  const max = Math.max(140, Math.round(available - composer - 90));
  document.documentElement.style.setProperty('--ac-max', `${max}px`);
}

function syncViewportSizes() {
  syncAutocompleteHeight();
  syncSheetHeight();
  // iOS reports the keyboard through visualViewport after focus. Re-anchor on
  // each resize/scroll event while the composer owns a bottom lock. A send
  // lock is released only after these events have stopped, not on a fixed
  // keyboard-animation deadline.
  keepComposerBottomVisible();
  scheduleComposerSendSettlement();
  promptTurnScroll.viewportChanged();
}

// The shell is 100dvh at rest and pinned to the visual viewport while the
// keyboard is up; the composer/sheet policies re-run on every viewport change,
// including late WebKit settling after the last event.
bindViewportShell(window, document, syncViewportSizes);
syncViewportSizes();

// ── drawer ───────────────────────────────────────────────────────────────

const wideDrawer = window.matchMedia('(min-width: 768px) and (min-height: 500px), (min-width: 768px) and (pointer: fine)');

function openDrawer() {
  renderSessions();
  if (wideDrawer.matches) {
    setDrawerCollapsed($('app'), $('btn-menu'), false);
    return;
  }
  $('drawer').classList.add('open');
  $('scrim').hidden = false;
  $('btn-menu').setAttribute('aria-expanded', 'true');
}

function closeDrawer() {
  closeSessionRowMenu();
  $('drawer').classList.remove('open');
  $('scrim').hidden = true;
  if (!wideDrawer.matches) $('btn-menu').setAttribute('aria-expanded', 'false');
}

function hideDrawer() {
  if (wideDrawer.matches) {
    setDrawerCollapsed($('app'), $('btn-menu'), true);
    return;
  }
  closeDrawer();
}

$('btn-menu').setAttribute('aria-expanded', String(wideDrawer.matches));
$('btn-menu').addEventListener('click', openDrawer);
document.querySelector('.hash')?.addEventListener('click', openDrawer);
$('btn-hide-drawer').addEventListener('click', hideDrawer);
$('scrim').addEventListener('click', closeDrawer);

// ── Android back ─────────────────────────────────────────────────────────
//
// With Android gesture navigation the left-edge swipe is the system's Back, so
// the edge drag above rarely reaches the page and Back used to leave piweb.
// Back now stays in the app (public/android-back.js): it closes what is open on
// top, else toggles the sessions, and Life goes back to its sessions as its own
// back drag does. Modal <dialog>s are closed by Chrome itself before any
// history step. Narrow layouts only: above the breakpoint the drawer is a
// sidebar and Back keeps its usual meaning. iPhone is left alone (Safari's back
// swipe shows the previous page, not a gesture the page can take over).

/** Close the topmost layer Back should dismiss first; false when none is open. */
function closeLayerForBack() {
  // Over everything, other dialogs included.
  if (linkViewerOpen()) {
    closeLinkViewer();
    return true;
  }
  const dialog = document.querySelector('dialog[open]');
  if (dialog) {
    if (typeof dialog.requestClose === 'function') dialog.requestClose();
    return true;
  }
  const mermaid = document.getElementById('mermaid-modal');
  if (mermaid && !mermaid.hidden) {
    mermaid.querySelector('.mm-modal-close')?.click();
    return true;
  }
  if (imageAnnotator.active) {
    imageAnnotator.close(); // Back leaves drawing first, then the viewer
    return true;
  }
  if (!$('lightbox').hidden) {
    closeLightbox();
    return true;
  }
  if (isRowMenuOpen()) {
    closeSessionRowMenu();
    return true;
  }
  if (isMenuOpen()) {
    closeMoreMenu();
    return true;
  }
  if (!$('trash-sheet').hidden) {
    closeTrash({ explicitDismissal: true });
    return true;
  }
  const sheets = [
    ['model-sheet', closeModelSheet],
    ['thinking-sheet', closeThinkingSheet],
    ['media-sheet', closeMediaSheet],
  ];
  for (const [id, close] of sheets) {
    if (!$(id).hidden) {
      close();
      return true;
    }
  }
  return false;
}

function handleAndroidBack() {
  if (!$('login').hidden) return;
  // Armed on a phone, then rotated wide: no in-app step, so finish the Back.
  if (wideDrawer.matches) {
    history.back();
    return;
  }
  cancelEdgeGestures();
  if (closeLayerForBack()) return;
  if (state.mode === 'life') {
    openSessionsFromLife();
    return;
  }
  if ($('drawer').classList.contains('open')) closeDrawer();
  else openDrawer();
}

if (isAndroid()) {
  bindAndroidBack({
    shouldArm: () => !wideDrawer.matches && $('login').hidden,
    onBack: handleAndroidBack,
  });
}

// ── edge swipe ───────────────────────────────────────────────────────────
//
// In standard mode, dragging in from the left edge pulls the session drawer
// out and dragging left puts it back. In Life, the same rightward edge gesture
// pulls the current view with the finger and exits to Sessions after release.
// Both gestures are reversible mid-way.
//
// Deliberately narrow and touch-only: anywhere else on screen a
// horizontal drag belongs to a table, a code block or the image viewer.

const EDGE_ZONE_PX = 36;
const DRAWER_AXIS_LOCK_PX = 8;
const LIFE_BACK_DISTANCE_RATIO = 0.22;
let drawerDrag = null;

function drawerWidth() {
  return $('drawer').offsetWidth || 280;
}

function cancelDrawerDrag() {
  if (!drawerDrag) return;
  const life = drawerDrag.life;
  const wasOpen = drawerDrag.open;
  drawerDrag = null;
  if (life) {
    cancelLifePreview();
    return;
  }
  const drawer = $('drawer');
  const scrim = $('scrim');
  drawer.style.transition = '';
  drawer.style.transform = '';
  scrim.style.transition = '';
  scrim.style.opacity = '';
  drawer.classList.toggle('open', wasOpen);
  scrim.hidden = !wasOpen;
  $('btn-menu').setAttribute('aria-expanded', String(wasOpen));
}

// A live transcript selection owns horizontal drags. Its start handle routinely
// sits inside the left edge zone, so without this an edge swipe pulls the
// session drawer out from under the quote gesture the reader is making.
function isTranscriptSelectionActive() {
  return !$('custom-selection-overlay').hidden;
}

// A selection can be armed *after* an edge drag has already started, because the
// long press completes 300ms into the same touch. Drop the armed drag then.
function cancelEdgeGestures() {
  if (lifeDrag) cancelLifePreview();
  if (drawerDrag) cancelDrawerDrag();
}

function isDrawerGestureAllowed() {
  if (document.querySelector('dialog[open]')) return false;
  // Above 768px the drawer is a permanent sidebar; overlays own their gestures.
  if (window.matchMedia('(min-width: 768px)').matches || lifeTransitioning) {
    return false;
  }
  if (!$('login').hidden || isMenuOpen() || isRowMenuOpen() || isTranscriptSelectionActive()) {
    return false;
  }
  return (
    $('lightbox').hidden &&
    !document.querySelector('.sheet:not([hidden])')
  );
}

document.addEventListener(
  'touchstart',
  (e) => {
    if (drawerDrag) {
      if (e.touches.length !== 1) cancelDrawerDrag();
      return;
    }
    if (!isDrawerGestureAllowed() || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const life = state.mode === 'life';
    const open = !life && $('drawer').classList.contains('open');
    // Closed or Life: only the left edge starts it. An open drawer starts
    // anywhere, so it can be pushed back from wherever the thumb happens to be.
    if (!open && touch.clientX > EDGE_ZONE_PX) return;
    drawerDrag = {
      x: touch.clientX,
      y: touch.clientY,
      touchId: touch.identifier,
      open,
      life,
      axis: null,
      lastDistance: 0,
      lastDirection: 0,
    };
  },
  { passive: true },
);

// An edge drag claims its touch (preventDefault) once it turns sideways, so a
// table or the transcript does not move under it. That takes a non-passive
// touchmove listener, and a browser must run every such listener before it may
// scroll the touch: on the document it held the session list's scroll to the
// main thread, which a streaming reply keeps busy, so the list fell short of the
// display's 120Hz. The blocking listener therefore sits only on the views an
// edge drag can start in (the main view, the scrim); the drawer's is passive, so
// its list scrolls on the compositor. The drawer needs no claim: `touch-action:
// pan-y` (app.css) already keeps a sideways drag from scrolling it.
function onEdgeTouchMove(handler) {
  document.querySelector('.main').addEventListener('touchmove', handler, { passive: false });
  $('scrim').addEventListener('touchmove', handler, { passive: false });
  $('drawer').addEventListener('touchmove', handler, { passive: true });
}

/** preventDefault where it is allowed: never in the drawer's passive listener. */
function claimTouch(e) {
  if (e.cancelable && e.currentTarget !== $('drawer')) e.preventDefault();
}

onEdgeTouchMove((e) => {
  if (!drawerDrag) return;
  if (e.touches.length !== 1 || e.touches[0].identifier !== drawerDrag.touchId) {
    cancelDrawerDrag();
    return;
  }
  const touch = e.touches[0];
  const dx = touch.clientX - drawerDrag.x;
  const dy = touch.clientY - drawerDrag.y;

  if (!drawerDrag.axis && Math.hypot(dx, dy) > DRAWER_AXIS_LOCK_PX) {
    drawerDrag.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    // Vertical wins: it is a scroll, so bow out entirely.
    if (drawerDrag.axis === 'y') drawerDrag = null;
  }
  if (!drawerDrag || drawerDrag.axis !== 'x') return;

  // Only now claim the gesture, so a vertical scroll was never blocked.
  claimTouch(e);

  if (drawerDrag.life) {
    updateLifeBackDrag(touch.clientX);
    return;
  }

  const width = drawerWidth();
  const base = drawerDrag.open ? 0 : -width;
  const offset = Math.max(-width, Math.min(0, base + dx));
  // Remembered rather than re-read from getComputedStyle on release: the
  // computed value depends on a style flush having happened, so a fast burst
  // of events can report the stale CSS position and drop the gesture.
  drawerDrag.offset = offset;
  const drawer = $('drawer');
  drawer.style.transition = 'none';
  drawer.style.transform = `translateX(${offset}px)`;

  const scrim = $('scrim');
  scrim.hidden = false;
  scrim.style.transition = 'none';
  scrim.style.opacity = String((offset + width) / width);
});

function updateLifeBackDrag(clientX) {
  if (!drawerDrag?.life) return;
  const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
  const distance = Math.max(0, Math.min(viewportWidth, clientX - drawerDrag.x));
  const distanceDelta = distance - drawerDrag.lastDistance;
  if (distanceDelta !== 0) drawerDrag.lastDirection = Math.sign(distanceDelta);
  drawerDrag.lastDistance = distance;
  drawerDrag.distance = distance;
  showLifeUnderlay('sessions');
  setLifePageOffset(distance);
}

function endDrawerDrag(commit = true) {
  if (!drawerDrag) return;
  const wasOpen = drawerDrag.open;
  const life = drawerDrag.life;
  const axis = drawerDrag.axis;
  const offset = drawerDrag.offset;
  const distance = drawerDrag.distance ?? 0;
  const lastDirection = drawerDrag.lastDirection;
  drawerDrag = null;

  if (life) {
    if (axis !== 'x') {
      resetLifePreview();
      return;
    }
    const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
    const shouldExit =
      commit && lastDirection > 0 && distance >= viewportWidth * LIFE_BACK_DISTANCE_RATIO;
    void settleLifeBackDrag({ distance, velocity: 0.75 }, shouldExit, viewportWidth);
    return;
  }

  const drawer = $('drawer');
  const scrim = $('scrim');
  drawer.style.transition = '';
  scrim.style.transition = '';

  if (axis !== 'x') {
    drawer.style.transform = '';
    scrim.style.opacity = '';
    return;
  }

  const width = drawerWidth();
  // Past a third of the way decides it; otherwise it returns where it came from.
  const shouldOpen = wasOpen ? offset > -width / 3 : offset > -width * (2 / 3);

  drawer.style.transform = '';
  scrim.style.opacity = '';
  if (shouldOpen) openDrawer();
  else closeDrawer();
}

document.addEventListener(
  'touchend',
  (event) => {
    if (!drawerDrag) return;
    const changedTouch = Array.from(event.changedTouches).find(
      (touch) => touch.identifier === drawerDrag.touchId,
    );
    if (!changedTouch) {
      const gestureStillActive = Array.from(event.touches).some(
        (touch) => touch.identifier === drawerDrag.touchId,
      );
      if (gestureStillActive) return;
      cancelDrawerDrag();
      return;
    }
    if (drawerDrag.life && drawerDrag.axis === 'x') {
      updateLifeBackDrag(changedTouch.clientX);
    }
    endDrawerDrag(true);
  },
  { passive: true },
);
document.addEventListener('touchcancel', cancelDrawerDrag, { passive: true });

// ── right-edge Life swipe ─────────────────────────────────────────────────

const LIFE_EDGE_ZONE_PX = 56;
const LIFE_DISTANCE_RATIO = 0.22;
const LIFE_FLICK_MIN_DISTANCE_PX = 28;
const LIFE_FLICK_MIN_VELOCITY = 0.18;
const LIFE_VELOCITY_PROJECTION_MS = 180;
let lifeDrag = null;
let lifeTransitioning = false;
let lifeTransitionDirection = null;
let lifePreviewGeneration = 0;

function isLifeEntryAllowed() {
  if (state.mode === 'life' || lifeTransitioning || !$('login').hidden) {
    return false;
  }
  if ((!wideDrawer.matches && $('drawer').classList.contains('open')) || isMenuOpen()) {
    return false;
  }
  return (
    $('lightbox').hidden &&
    !document.querySelector('.sheet:not([hidden])')
  );
}

function isLifeGestureAllowed() {
  if (document.querySelector('dialog[open]')) return false;
  if (wideDrawer.matches || isTranscriptSelectionActive()) return false;
  return isLifeEntryAllowed();
}

function setLifeSettlementBlocking(blocked) {
  document.querySelector('.main').inert = blocked;
  $('drawer').inert = blocked;
  const edgeHint = $('life-edge-hint');
  const preview = $('life-swipe-preview');
  const cancel = $('life-swipe-cancel');
  const cancelOwnedFocus = document.activeElement === cancel;
  edgeHint.inert = blocked;
  preview.classList.toggle('settling', blocked);
  preview.setAttribute('aria-hidden', String(!blocked));
  cancel.hidden = !blocked;
  if (blocked) {
    cancel.setAttribute(
      'aria-label',
      lifeTransitionDirection === 'exit' ? 'Cancel Life exit' : 'Cancel Life entry',
    );
    cancel.focus({ preventScroll: true });
  } else if (cancelOwnedFocus) {
    queueMicrotask(() => {
      if (state.mode === 'life') {
        $('btn-life-back').focus({ preventScroll: true });
      } else if (getComputedStyle(edgeHint).display !== 'none') {
        edgeHint.focus({ preventScroll: true });
      }
    });
  }
}

function setLifePageOffset(offset, transition = 'none') {
  const main = document.querySelector('.main');
  main.style.transition = transition;
  main.style.transform = `translate3d(${offset}px, 0, 0)`;
}

function showLifeUnderlay(destination = 'life') {
  const preview = $('life-swipe-preview');
  const mark = preview.querySelector('.life-swipe-mark');
  preview.dataset.destination = destination;
  mark.querySelector('strong').textContent = destination === 'life' ? 'Life' : 'Sessions';
  mark.querySelector('span').textContent =
    destination === 'life' ? 'Default model' : 'Previous session';
  $('app').classList.add('life-page-dragging');
  preview.hidden = false;
  preview.style.transition = 'none';
  preview.style.transform = 'translate3d(0, 0, 0)';
  preview.style.opacity = '1';
}

function clearLifePageOffset() {
  $('app').classList.remove('life-page-dragging');
  const main = document.querySelector('.main');
  main.style.transition = '';
  main.style.transform = '';
}

function resetLifePreview(generation = lifePreviewGeneration) {
  if (generation !== lifePreviewGeneration) return;
  setLifeSettlementBlocking(false);
  clearLifePageOffset();
  const preview = $('life-swipe-preview');
  preview.style.transition = '';
  preview.style.transform = '';
  preview.style.opacity = '';
  preview.hidden = true;
  lifeTransitioning = false;
  lifeTransitionDirection = null;
}

function cancelLifePreview() {
  const preview = $('life-swipe-preview');
  if (!lifeDrag && !lifeTransitioning && preview.hidden) return;
  ++lifePreviewGeneration;
  lifeDrag = null;
  setLifeSettlementBlocking(false);
  clearLifePageOffset();
  preview.style.transition = '';
  preview.style.transform = '';
  preview.style.opacity = '';
  preview.hidden = true;
  lifeTransitioning = false;
  lifeTransitionDirection = null;
}

function animateLifePage({ offset, duration, generation, destination = 'life' }) {
  if (generation !== lifePreviewGeneration) return Promise.resolve();
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const animationMs = reducedMotion ? 0 : Math.max(0, Math.round(duration));
  showLifeUnderlay(destination);
  document.querySelector('.main').getBoundingClientRect();
  // Keep enough of the departing page visible throughout the travel. The old
  // front-loaded curve covered ~80% in the first 80ms and looked like a cut.
  const transition =
    animationMs === 0 ? 'none' : `transform ${animationMs}ms cubic-bezier(0.4, 0, 0.2, 1)`;
  setLifePageOffset(offset, transition);
  if (animationMs === 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, animationMs + 24));
}

async function handoffLifePage(generation) {
  if (generation !== lifePreviewGeneration) return;
  const preview = $('life-swipe-preview');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const duration = reducedMotion ? 0 : 180;
  // The fixed underlay remains above the freshly rendered destination while
  // the real page resets underneath it, then yields by opacity. Resetting and
  // hiding in one frame is the hard cut this handoff deliberately avoids.
  clearLifePageOffset();
  preview.getBoundingClientRect();
  preview.style.transition =
    duration === 0 ? 'none' : `opacity ${duration}ms cubic-bezier(0.4, 0, 0.2, 1)`;
  preview.style.opacity = '0';
  if (duration > 0) await new Promise((resolve) => setTimeout(resolve, duration + 24));
}

function lifeSettleDuration(distance, velocity, committing) {
  const speed = Math.max(committing ? 0.7 : 0.5, velocity);
  return Math.max(150, Math.min(320, distance / speed));
}

document.addEventListener(
  'touchstart',
  (e) => {
    if (!isLifeGestureAllowed() || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
    if (touch.clientX < viewportWidth - LIFE_EDGE_ZONE_PX) return;
    const now = performance.now();
    lifeDrag = {
      x: touch.clientX,
      y: touch.clientY,
      axis: null,
      forwardVerticalScroll: $('life-edge-hint').contains(e.target),
      initialScrollTop: $('messages').scrollTop,
      distance: 0,
      lastDistance: 0,
      startedAt: now,
      lastTime: now,
      lastDirection: 0,
      reversed: false,
      forwardDistanceSinceReverse: 0,
      velocity: 0,
    };
  },
  { passive: true },
);

onEdgeTouchMove((e) => {
  if (!lifeDrag || e.touches.length !== 1) return;
  const touch = e.touches[0];
  const dx = touch.clientX - lifeDrag.x;
  const dy = touch.clientY - lifeDrag.y;
  if (!lifeDrag.axis && Math.hypot(dx, dy) > DRAWER_AXIS_LOCK_PX) {
    lifeDrag.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (lifeDrag.axis === 'y' && !lifeDrag.forwardVerticalScroll) {
      lifeDrag = null;
      return;
    }
  }
  if (!lifeDrag) return;
  if (lifeDrag.axis === 'y') {
    // The fixed button is not a descendant of the transcript scroller, so
    // native touch panning cannot discover it. Forward only the locked
    // vertical gesture; horizontal motion continues through Life physics.
    claimTouch(e);
    $('messages').scrollTop = lifeDrag.initialScrollTop - dy;
    return;
  }
  if (lifeDrag.axis !== 'x') return;
  claimTouch(e);

  const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
  lifeDrag.distance = Math.max(0, Math.min(viewportWidth, -dx));
  const now = performance.now();
  const elapsed = now - lifeDrag.lastTime;
  if (elapsed > 0) {
    const distanceDelta = lifeDrag.distance - lifeDrag.lastDistance;
    const instantaneous = Math.max(-3, Math.min(3, distanceDelta / elapsed));
    lifeDrag.velocity = lifeDrag.velocity * 0.35 + instantaneous * 0.65;
    if (distanceDelta < 0) {
      lifeDrag.reversed = true;
      lifeDrag.forwardDistanceSinceReverse = 0;
    } else if (distanceDelta > 0) {
      lifeDrag.forwardDistanceSinceReverse += distanceDelta;
    }
    if (distanceDelta !== 0) lifeDrag.lastDirection = Math.sign(distanceDelta);
    lifeDrag.lastDistance = lifeDrag.distance;
    lifeDrag.lastTime = now;
  }
  showLifeUnderlay('life');
  setLifePageOffset(-lifeDrag.distance);
});

async function settleLifeDrag(drag, shouldEnter, viewportWidth) {
  const generation = ++lifePreviewGeneration;
  lifeTransitioning = true;
  lifeTransitionDirection = 'enter';
  setLifeSettlementBlocking(true);
  const remaining = shouldEnter ? viewportWidth - drag.distance : drag.distance;
  const duration = lifeSettleDuration(remaining, drag.velocity, shouldEnter);

  if (!shouldEnter) {
    await animateLifePage({ offset: 0, duration, generation });
    resetLifePreview(generation);
    return;
  }

  await animateLifePage({ offset: -viewportWidth, duration, generation });
  if (generation !== lifePreviewGeneration) return;
  // Do not let a fast endpoint mutate the still-visible source page. Navigation
  // starts only after travel has fully covered it with the fixed underlay.
  const entered = await enterLifeMode({ preserveSwipePreview: true });
  if (generation !== lifePreviewGeneration) return;
  if (!entered) {
    await animateLifePage({ offset: 0, duration: 220, generation });
    resetLifePreview(generation);
    return;
  }

  await handoffLifePage(generation);
  resetLifePreview(generation);
}

async function settleLifeBackDrag(drag, shouldExit, viewportWidth) {
  const generation = ++lifePreviewGeneration;
  lifeTransitioning = true;
  lifeTransitionDirection = 'exit';
  setLifeSettlementBlocking(true);
  const remaining = shouldExit ? viewportWidth - drag.distance : drag.distance;
  const duration = lifeSettleDuration(remaining, drag.velocity, shouldExit);

  if (!shouldExit) {
    await animateLifePage({
      offset: 0,
      duration,
      generation,
      destination: 'sessions',
    });
    resetLifePreview(generation);
    return;
  }

  await animateLifePage({
    offset: viewportWidth,
    duration,
    generation,
    destination: 'sessions',
  });
  if (generation !== lifePreviewGeneration) return;
  await exitLifeMode({ preserveSwipePreview: true });
  if (generation !== lifePreviewGeneration) return;
  await handoffLifePage(generation);
  resetLifePreview(generation);
}

async function cancelLifeExit() {
  if (!lifeTransitioning || lifeTransitionDirection !== 'exit') return;
  if (state.mode === 'life') {
    cancelLifePreview();
    return;
  }

  // Standard selection has already begun behind the underlay. Give this cancel
  // a newer visual generation and re-enter Life, which also increments the
  // navigation generation so the pending standard result cannot commit later.
  const generation = ++lifePreviewGeneration;
  const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
  const animateReturn = !wideDrawer.matches;
  lifeTransitionDirection = 'return';
  lifeTransitioning = true;
  if (animateReturn) {
    showLifeUnderlay('life');
    setLifePageOffset(viewportWidth);
    setLifeSettlementBlocking(true);
  } else {
    // The fixed underlay is CSS-hidden at the permanent-drawer breakpoint.
    // Reveal the current page and release inertness while Life re-entry owns
    // navigation; otherwise a delayed endpoint leaves a blank blocked screen.
    setLifeSettlementBlocking(false);
    clearLifePageOffset();
    const preview = $('life-swipe-preview');
    preview.style.transition = '';
    preview.style.opacity = '';
    preview.hidden = true;
  }

  const entered = await enterLifeMode({ preserveSwipePreview: true });
  if (generation !== lifePreviewGeneration) return;
  if (animateReturn) {
    showLifeUnderlay(entered ? 'life' : 'sessions');
    await handoffLifePage(generation);
  }
  resetLifePreview(generation);
}

function openSessionsFromLife() {
  if (state.mode !== 'life' || lifeTransitioning) return;
  if (wideDrawer.matches) {
    $('btn-life-back').disabled = true;
    void exitLifeMode().finally(() => {
      $('btn-life-back').disabled = false;
    });
    return;
  }
  const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
  showLifeUnderlay('sessions');
  setLifePageOffset(0);
  void settleLifeBackDrag({ distance: 0, velocity: 1.2 }, true, viewportWidth);
}

function openLifeFromEdgeHint() {
  if (!isLifeEntryAllowed()) return;
  if (wideDrawer.matches) {
    $('life-edge-hint').disabled = true;
    void enterLifeMode().finally(() => {
      $('life-edge-hint').disabled = false;
    });
    return;
  }
  const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
  showLifeUnderlay('life');
  setLifePageOffset(0);
  void settleLifeDrag({ distance: 0, velocity: 1.2 }, true, viewportWidth);
}

function endLifeDrag(commit = true) {
  if (!lifeDrag) return;
  const drag = lifeDrag;
  lifeDrag = null;
  if (drag.axis !== 'x') {
    resetLifePreview();
    return;
  }
  const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
  const releasedAt = performance.now();
  const releaseAge = releasedAt - drag.lastTime;
  const averageVelocity = drag.distance / Math.max(1, releasedAt - drag.startedAt);
  const renewedFlickAfterReverse =
    !drag.reversed || drag.forwardDistanceSinceReverse >= LIFE_FLICK_MIN_DISTANCE_PX;
  const velocity =
    releaseAge <= 90 && drag.lastDirection > 0 && renewedFlickAfterReverse
      ? drag.reversed
        ? Math.max(0, drag.velocity)
        : Math.max(0, drag.velocity, averageVelocity)
      : 0;
  const projectedDistance = drag.distance + velocity * LIFE_VELOCITY_PROJECTION_MS;
  const enoughDistance = drag.distance >= viewportWidth * LIFE_DISTANCE_RATIO;
  const enoughVelocity =
    drag.distance >= LIFE_FLICK_MIN_DISTANCE_PX &&
    velocity >= LIFE_FLICK_MIN_VELOCITY &&
    projectedDistance >= viewportWidth * LIFE_DISTANCE_RATIO;
  const shouldEnter = commit && drag.lastDirection > 0 && (enoughDistance || enoughVelocity);
  drag.velocity = velocity;
  void settleLifeDrag(drag, shouldEnter, viewportWidth);
}

document.addEventListener('touchend', () => endLifeDrag(true), { passive: true });
document.addEventListener('touchcancel', () => endLifeDrag(false), { passive: true });
$('life-edge-hint').addEventListener('click', openLifeFromEdgeHint);
$('life-swipe-cancel').addEventListener('click', () => {
  if (!lifeTransitioning) return;
  if (lifeTransitionDirection === 'exit') void cancelLifeExit();
  else void exitLifeMode();
});
wideDrawer.addEventListener('change', (event) => {
  // CSS hides the mobile preview above this breakpoint. Cancel first so its
  // inert input shield can never outlive the only visible Cancel control.
  if (!event.matches) return;
  if (lifeTransitioning) {
    if (lifeTransitionDirection === 'exit') void cancelLifeExit();
    else void exitLifeMode();
  } else if (lifeDrag) cancelLifePreview();
  if (drawerDrag) cancelDrawerDrag();
});

// ── boot ─────────────────────────────────────────────────────────────────

function consumeSessionTarget() {
  const url = new URL(location.href);
  const wanted = url.searchParams.get('session');
  if (!wanted) return null;
  url.searchParams.delete('session');
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  return wanted;
}

async function boot() {
  const navigation = lifeNavigationGeneration;
  // Notification routing is one-shot even if a newer user action supersedes
  // this boot while its initial API requests are still pending.
  const wanted = consumeSessionTarget();
  const [{ commands }, { models }] = await Promise.all([
    api('/api/commands'),
    api('/api/models').catch(() => ({ models: [] })),
  ]);
  state.commands = commands;
  state.models = models;

  await loadSessions();
  await refreshTrashCount();
  refreshNotifyState().catch(() => {});
  if (navigation !== lifeNavigationGeneration) return;

  // Notification navigation is one-shot. An explicit standard target wins over
  // a persisted Life presentation, while web:life always re-runs its endpoint.
  if (wanted === LIFE_JID) {
    await enterLifeMode();
    return;
  }
  if (wanted) {
    await openStandardSession(wanted);
    return;
  }
  if (storedMode() === 'life') {
    await enterLifeMode();
    return;
  }

  const target = standardFallbackJid();
  if (target) await openStandardSession(target);
  else {
    setPresentationMode('sessions');
    clearStandardSelection();
  }
}

// The SSE stream only carries the OPEN session, so every other session's busy
// and unread state would otherwise be frozen at page load.
setInterval(() => {
  if (document.visibilityState === 'visible' && !$('app').hidden) {
    loadSessions().catch(() => {});
  }
}, 5000);

// Safari suspends timers and drops the SSE socket in a backgrounded tab;
// re-open on return so a run that finished meanwhile is picked up.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.activeJid && !state.source) openStream();
});

(async () => {
  const me = await api('/api/me').catch(() => ({ authed: false }));
  uploadLimits = uploadLimitsFrom(me);
  composerSecrets.setAvailable(me.secrets === true);
  if (!me.authed) return showLogin();
  // Authenticated by Tailscale identity: there is no cookie to drop, so a
  // "Sign out" button would do nothing visible. Hide it and show who serve
  // says you are instead.
  if (me.via === 'tailscale') {
    $('btn-logout').hidden = true;
    $('settings-account-identity').textContent = `Signed in as ${me.login}`;
  } else {
    $('settings-account-identity').textContent = 'Signed in with access token';
  }
  showApp();
  try {
    await boot();
  } finally {
    bootPrefetch.clear();
  }
})();
