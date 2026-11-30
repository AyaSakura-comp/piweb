/**
 * Links opened inside the Home Screen app (「每次點開連接都不知道怎麼返回piweb」,
 * 2026-11-30). Installed on the Home Screen, piweb has no tabs and no back
 * button: a link handed to iOS opened over it with no plain way back. In the
 * Home Screen app a link to another site now opens in this viewer, over the
 * chat, and ✕ (or Escape, or Android's Back) goes back to where it was.
 *
 * The web tier says what the link is (`/api/link-view`, src/web/link-view.ts):
 * - `frame`: the site lets other pages show it, so it shows here as it is. It
 *   starts loading, hidden, at the tap, while the answer comes;
 * - `page`: it does not, but its page reads without its scripts (a news story,
 *   a blog post): that page as the server fetched it, nothing in it running.
 *   A link tapped in it opens here too (the server points its links at
 *   FOLLOW_PREFIX, read when the frame goes there), and ‹ goes back;
 * - `away`: neither (an app that needs its scripts, a login wall, a file): its
 *   title and 在瀏覽器開啟.
 * ↗ in the bar always opens the page in the browser. Sites whose links open
 * their own app (Google Maps, YouTube, Facebook…) still go to the app. In a
 * browser tab links open in a new tab as before: there the tab is the way back.
 */

const CLOSE_PATH = 'M18 6 6 18M6 6l12 12';
const BACK_PATH = 'M15 18l-6-6 6-6';
const AWAY_PATH = 'M14 4h6v6M20 4l-9 9M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5';
/** How long the server gets to say what a link is; then the site shows as it can. */
const ASK_TIMEOUT_MS = 10000;
const MAX_PAGES = 20;
/** Where a link in a page without scripts sends its frame (src/web/link-view.ts). */
const FOLLOW_PREFIX = 'about:blank#piweb-follow=';
/** A site shown as it is runs as itself, never as piweb, and cannot take the app's page away. */
const SITE_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
/** A page shown without its scripts runs none (no allow-scripts); piweb reads its taps. */
const STILL_SANDBOX = 'allow-same-origin allow-popups allow-popups-to-escape-sandbox';

/** Sites whose links open their own app on a phone: those still go there. */
const APP_SITES = [
  /(^|\.)facebook\.com$/,
  /(^|\.)fb\.(com|me|watch)$/,
  /(^|\.)instagram\.com$/,
  /(^|\.)threads\.(net|com)$/,
  /(^|\.)x\.com$/,
  /(^|\.)twitter\.com$/,
  /(^|\.)youtube\.com$/,
  /^youtu\.be$/,
  /(^|\.)line\.me$/,
  /(^|\.)spotify\.com$/,
  /^apps\.apple\.com$/,
  /^music\.apple\.com$/,
  /^maps\.apple\.com$/,
  /^maps\.google\.[a-z.]+$/,
  /^maps\.app\.goo\.gl$/,
  /^goo\.gl$/,
];

/** True for a link that opens its site's own app (Google Maps, YouTube, Facebook…). */
export function opensItsApp(url) {
  try {
    const target = new URL(url);
    const host = target.hostname.toLowerCase();
    if (/(^|\.)google\.[a-z.]+$/.test(host) && target.pathname.startsWith('/maps')) return true;
    // Google's reviews of a place (the map card's 評論): Google Maps.
    if (/^search\.google\.[a-z.]+$/.test(host) && target.pathname.startsWith('/local')) return true;
    return APP_SITES.some((site) => site.test(host));
  } catch {
    return false;
  }
}

/** True for an http(s) link to another site that does not open an app of its own. */
export function opensInViewer(url, origin) {
  try {
    const target = new URL(url, origin);
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return false;
    if (target.origin === origin) return false;
    return !opensItsApp(target.href);
  } catch {
    return false;
  }
}

/** The Home Screen app (or an installed desktop app): no tabs to go back to. */
export function isHomeScreenApp(win) {
  return Boolean(
    win.matchMedia?.('(display-mode: standalone)').matches || win.navigator?.standalone === true,
  );
}

async function askServer(url, signal) {
  const response = await fetch(`/api/link-view?url=${encodeURIComponent(url)}`, {
    credentials: 'same-origin',
    signal,
  });
  if (!response.ok) throw new Error(`link-view answered ${response.status}`);
  return (await response.json()).view;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function svgIcon(doc, d) {
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

let viewer = null;

export function linkViewerOpen() {
  return Boolean(viewer);
}

export function closeLinkViewer() {
  viewer?.close();
}

/**
 * Opens `url` in the viewer (or, with one open, goes there in it).
 * `ask(url, signal)` resolves to the server's view of the link.
 */
export function openLinkViewer(url, { doc = document, ask = askServer } = {}) {
  if (viewer) {
    viewer.go(url);
    return;
  }
  const win = doc.defaultView;
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const iconButton = (className, label, path) => {
    const button = el('button', className);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.append(svgIcon(doc, path));
    return button;
  };

  const dialog = el('dialog', 'link-viewer');
  dialog.setAttribute('aria-labelledby', 'link-viewer-title');
  const bar = el('div', 'link-viewer-bar');
  const back = iconButton('link-viewer-back', '上一頁', BACK_PATH);
  back.hidden = true;
  // Focused on open, not a button: iOS rings whatever button a modal focuses.
  const heading = el('div', 'link-viewer-heading');
  heading.tabIndex = -1;
  const title = el('span', 'link-viewer-title');
  title.id = 'link-viewer-title';
  const site = el('span', 'link-viewer-site');
  heading.append(title, site);
  const away = el('a', 'link-viewer-away');
  away.target = '_blank';
  away.rel = 'noopener noreferrer';
  away.setAttribute('aria-label', '在瀏覽器開啟');
  away.append(svgIcon(doc, AWAY_PATH));
  const close = iconButton('link-viewer-close', '關閉網頁', CLOSE_PATH);
  bar.append(back, heading, away, close);
  const body = el('div', 'link-viewer-body');
  const loading = el('div', 'link-viewer-loading');
  loading.setAttribute('role', 'progressbar');
  loading.setAttribute('aria-label', '載入中');
  const panel = el('div', 'link-viewer-panel');
  panel.hidden = true;
  body.append(loading, panel);
  dialog.append(bar, body);

  const pages = [];
  let serial = 0;
  let frame = null;
  let frameLoaded = false;

  const showLoading = () => {
    const state = body.dataset.state;
    loading.hidden = !(state === 'asking' || (frame && !frameLoaded && state !== 'away'));
  };

  const dropFrame = () => {
    frame?.remove();
    frame = null;
    frameLoaded = false;
  };

  /**
   * A link tapped in a page without scripts: the server made its links send
   * the frame to FOLLOW_PREFIX + the address (link-view.ts followableLink),
   * which is read here. True when it was one.
   */
  const followed = (still) => {
    let at = '';
    try {
      at = still.contentWindow?.location.href ?? '';
    } catch {
      return false;
    }
    if (!at.startsWith(FOLLOW_PREFIX)) return false;
    const next = decodeURIComponent(at.slice(FOLLOW_PREFIX.length));
    if (opensInViewer(next, win.location.origin)) go(next);
    else {
      win.open(next, '_blank', 'noopener');
      show(pages.at(-1));
    }
    return true;
  };

  const putFrame = (kind, source, label) => {
    dropFrame();
    const made = el('iframe', 'link-viewer-frame');
    made.dataset.kind = kind;
    made.title = label;
    made.referrerPolicy = 'no-referrer';
    made.addEventListener('load', () => {
      if (frame !== made) return;
      if (kind === 'still' && followed(made)) return;
      frameLoaded = true;
      showLoading();
    });
    if (kind === 'site') {
      made.dataset.src = source;
      made.setAttribute('sandbox', SITE_SANDBOX);
      made.allow = 'fullscreen; autoplay; encrypted-media; picture-in-picture';
      made.src = source;
    } else {
      made.setAttribute('sandbox', STILL_SANDBOX);
      made.srcdoc = source;
    }
    // Before it is in the page: a srcdoc frame can be loaded by the time prepend returns.
    frame = made;
    frameLoaded = false;
    body.prepend(made);
  };

  const showPanel = (page) => {
    const view = page.view;
    panel.replaceChildren();
    if (view?.image) {
      const picture = el('img', 'link-viewer-panel-image');
      picture.alt = '';
      picture.referrerPolicy = 'no-referrer';
      picture.addEventListener('error', () => picture.remove());
      picture.src = view.image;
      panel.append(picture);
    }
    panel.append(
      el('p', 'link-viewer-panel-title', view?.title || hostOf(page.url)),
      el('p', 'link-viewer-panel-site', view?.site || hostOf(page.url)),
    );
    if (view?.description) panel.append(el('p', 'link-viewer-panel-text', view.description));
    panel.append(
      el(
        'p',
        'link-viewer-panel-note',
        view
          ? '這個網站不能在 piweb 裡打開，要用瀏覽器看。'
          : 'piweb 連不到這個網站，可以用瀏覽器試試。',
      ),
    );
    const open = el('a', 'link-viewer-panel-open', '在瀏覽器開啟');
    open.href = view?.url ?? page.url;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    panel.append(open);
    panel.hidden = false;
  };

  const label = (page) => {
    title.textContent = page.view?.title || hostOf(page.view?.url ?? page.url);
    site.textContent = page.view?.site || hostOf(page.view?.url ?? page.url);
    away.href = page.view?.url ?? page.url;
  };

  const apply = (page) => {
    const view = page.view;
    label(page);
    if (view.mode === 'frame') {
      // The frame started at the tap followed the same redirects: kept.
      const started =
        frame?.dataset.kind === 'site' && [page.url, view.url].includes(frame.dataset.src);
      if (!started) putFrame('site', view.url, title.textContent);
      body.dataset.state = 'frame';
    } else if (view.mode === 'page') {
      putFrame('still', view.html, title.textContent);
      body.dataset.state = 'page';
    } else {
      dropFrame();
      showPanel(page);
      body.dataset.state = 'away';
    }
    showLoading();
  };

  const show = (page) => {
    const mine = ++serial;
    back.hidden = pages.length < 2;
    panel.hidden = true;
    label(page);
    if (page.view) {
      apply(page);
      return;
    }
    body.dataset.state = 'asking';
    // Most sites that let a frame show them do: start loading it now, out of sight.
    if (page.url.startsWith('https:')) putFrame('site', page.url, title.textContent);
    else dropFrame();
    showLoading();
    // The server could not say: the site as it shows, else the browser.
    const unknown = () => {
      if (frame) body.dataset.state = 'frame';
      else {
        body.dataset.state = 'away';
        showPanel(page);
      }
      showLoading();
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ASK_TIMEOUT_MS);
    ask(page.url, controller.signal)
      .then(
        (view) => {
          if (mine !== serial) return;
          if (!view?.mode) {
            unknown();
            return;
          }
          page.view = view;
          apply(page);
        },
        () => {
          if (mine === serial) unknown();
        },
      )
      .finally(() => clearTimeout(timer));
  };

  const go = (next) => {
    pages.push({ url: next, view: null });
    if (pages.length > MAX_PAGES) pages.shift();
    show(pages.at(-1));
  };

  const goBack = () => {
    if (pages.length < 2) return;
    pages.pop();
    show(pages.at(-1));
  };

  const shut = () => {
    if (viewer !== record) return;
    viewer = null;
    serial++;
    dropFrame();
    if (dialog.open) dialog.close();
    dialog.remove();
  };

  back.addEventListener('click', goBack);
  close.addEventListener('click', shut);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    shut();
  });

  const record = { go, close: shut };
  viewer = record;
  doc.body.append(dialog);
  dialog.showModal();
  heading.focus({ preventScroll: true });
  go(url);
}
