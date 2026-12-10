/**
 * Markdown + LaTeX rendering for message bodies.
 *
 * Everything is built as DOM nodes; model output is never assigned to innerHTML.
 * KaTeX and highlight.js are the only exceptions: both generate their own
 * escaped markup from source text (with KaTeX configured as `trust: false`), so
 * no author HTML can pass through.
 *
 * Order matters. Fenced code is lifted out first (nothing inside it should be
 * interpreted), then math (so `$a_1$` is not eaten by the italic rule and
 * `\[...\]` survives), and only then markdown. Both are re-inserted at the end
 * via placeholders.
 */

import { AUDIO_FILE_RE, createAudioTrack, isSameOriginMediaPath } from './media-files.js';
import { renderPlaceMap } from './place-map.js';
import {
  axisMotion,
  bouncyDuration,
  bouncyProgress,
  dragAxis,
  releaseVelocity,
  sampleFrames,
  springDuration,
  springProgress,
  undragAxis,
  viewBetween,
  ZOOM_OMEGA,
} from './viewer-physics.js';

// U+0000 cannot appear in the text we render, so it is a safe sentinel.
const PLACEHOLDER = '\u0000';
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SAFE_LINK = /^(https?:|mailto:)/i;
const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
]);
let youtubePlayerSequence = 0;
const youtubePlayerSources = new WeakMap();
const pendingRichRenders = new WeakMap();

/** Wait for asynchronous rich blocks before a live reply is revealed. */
export function whenRichReady(container) {
  const tasks = [...container.querySelectorAll('.mermaid-wrap')].map((node) =>
    pendingRichRenders.get(node),
  );
  for (const image of container.querySelectorAll('img')) {
    // Detached lazy images would never start loading while the reply is staged.
    image.loading = 'eager';
    tasks.push(image.decode().catch(() => {}));
  }
  return Promise.all(tasks);
}

export function getYouTubeVideoId(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let videoId = null;
  if (host === 'youtu.be') {
    videoId = url.pathname.split('/').filter(Boolean)[0] ?? null;
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (url.pathname === '/watch') {
      videoId = url.searchParams.get('v');
    } else {
      const [kind, candidate] = url.pathname.split('/').filter(Boolean);
      if (['embed', 'shorts', 'live', 'v'].includes(kind)) videoId = candidate ?? null;
    }
  }

  return videoId && YOUTUBE_VIDEO_ID.test(videoId) ? videoId : null;
}

function makePlaceholder(kind, index) {
  return `${PLACEHOLDER}${kind}${index}${PLACEHOLDER}`;
}

/** Pull fenced code blocks out so no other rule touches their contents. */
function extractCode(text, store) {
  return text.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_m, lang, code) => {
    store.push({ lang: lang || '', code: code.replace(/\n$/, '') });
    return makePlaceholder('C', store.length - 1);
  });
}

// Inline math: a non-space right after the opening `$` and before the closing
// one, so prose about money ("$5 and $10") is left alone. The closing `$` must
// also not run straight into a digit — "$199 | 省$340" is two prices, not a
// formula, and reading it as one silently ate a table cell boundary.
const INLINE_MATH_RE = /\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)/g;
const TABLE_ROW_RE = /^\s*\|/;

/**
 * Pull math out. Display forms first so `$$…$$` is not consumed by the inline
 * `$…$` rule.
 */
function extractMath(text, store) {
  const push = (tex, display) => {
    store.push({ tex, display });
    return makePlaceholder('M', store.length - 1);
  };
  const inline = (s) => s.replace(INLINE_MATH_RE, (_m, tex) => push(tex.trim(), false));

  return text
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex) => push(tex.trim(), true))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex) => push(tex.trim(), true))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_m, tex) => push(tex.trim(), false))
    .split('\n')
    .map((line) =>
      // A table cell boundary is a hard edge — markdown requires a literal pipe
      // inside a cell to be escaped, so every unescaped `|` ends its cell and
      // math can never span one. Extracting per cell keeps `$P(A | B)$` working
      // in prose without letting a price swallow the rest of the row.
      TABLE_ROW_RE.test(line)
        ? line
            .split(/(?<!\\)\|/)
            .map(inline)
            .join('|')
        : inline(line),
    )
    .join('\n');
}

function renderMath(item) {
  const node = document.createElement(item.display ? 'div' : 'span');
  if (item.display) node.className = 'math-display';
  if (window.katex) {
    try {
      // KaTeX builds this markup itself from the TeX source; trust:false keeps
      // \htmlClass and friends from injecting anything.
      window.katex.render(item.tex, node, {
        displayMode: item.display,
        throwOnError: false,
        trust: false,
        strict: false,
      });
      return node;
    } catch {
      // fall through to plain text
    }
  }
  node.textContent = item.display ? `$$${item.tex}$$` : `$${item.tex}$`;
  return node;
}

export const JAPANESE_MERMAID_PALETTE = [
  '#64715a', // 苔色 — moss
  '#4f6268', // 藍鼠 — blue grey
  '#765a4d', // 赤錆 — red rust
  '#81755b', // 利休茶 — tea brown
  '#58645f', // 千歳緑 — pine grey
  '#746574', // 鳩羽紫 — muted violet
  '#5f746f', // 青磁 — celadon
  '#806957', // 胡桃 — walnut
  '#70745a', // 鶯 — olive
  '#566775', // 藍鉄 — indigo iron
  '#806763', // 小豆 — adzuki
  '#696b5e', // 鈍色 — warm slate
];

function numberedThemeColors(prefix, colors, start = 0) {
  return Object.fromEntries(colors.map((color, index) => [`${prefix}${index + start}`, color]));
}

export function getMermaidDiagramLabel(code) {
  const diagramType = code
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('%%'))
    ?.split(/\s+/)[0]
    ?.toLowerCase();

  const labels = {
    gantt: 'Gantt',
    flowchart: 'Flowchart',
    graph: 'Flowchart',
    sequencediagram: 'Sequence',
    classdiagram: 'Class',
    statediagram: 'State',
    'statediagram-v2': 'State',
    erdiagram: 'ER Diagram',
    journey: 'Journey',
    pie: 'Pie Chart',
    mindmap: 'Mindmap',
    timeline: 'Timeline',
    gitgraph: 'Git Graph',
    quadrantchart: 'Quadrant Chart',
    sankey: 'Sankey',
  };
  return labels[diagramType] ?? 'Mermaid';
}

export function getMermaidConfig() {
  return {
    startOnLoad: false,
    theme: 'dark',
    themeVariables: {
      darkMode: true,
      background: '#1c1c1a',
      primaryColor: JAPANESE_MERMAID_PALETTE[0],
      primaryTextColor: '#f4f0e6',
      primaryBorderColor: '#9a9488',
      secondaryColor: JAPANESE_MERMAID_PALETTE[1],
      secondaryTextColor: '#f4f0e6',
      secondaryBorderColor: '#89989c',
      tertiaryColor: JAPANESE_MERMAID_PALETTE[2],
      tertiaryTextColor: '#f4f0e6',
      tertiaryBorderColor: '#a98979',
      textColor: '#e6e0d5',
      lineColor: '#9b958a',
      arrowheadColor: '#9b958a',
      defaultLinkColor: '#9b958a',
      titleColor: '#f4f0e6',
      nodeBkg: JAPANESE_MERMAID_PALETTE[0],
      mainBkg: JAPANESE_MERMAID_PALETTE[0],
      nodeBorder: '#9a9488',
      nodeTextColor: '#f4f0e6',
      edgeLabelBackground: '#252622',
      clusterBkg: '#252622',
      clusterBorder: '#6f7168',
      noteBkgColor: JAPANESE_MERMAID_PALETTE[3],
      noteBorderColor: '#aaa083',
      noteTextColor: '#f4f0e6',
      actorBkg: JAPANESE_MERMAID_PALETTE[1],
      actorBorder: '#89989c',
      actorTextColor: '#f4f0e6',
      actorLineColor: '#777a74',
      signalColor: '#ded8ca',
      signalTextColor: '#e6e0d5',
      labelBoxBkgColor: '#252622',
      labelBoxBorderColor: '#6f7168',
      labelTextColor: '#e6e0d5',
      activationBkgColor: JAPANESE_MERMAID_PALETTE[6],
      activationBorderColor: '#91a39e',
      sectionBkgColor: '#252723',
      sectionBkgColor2: '#202522',
      taskBkgColor: '#64715a',
      taskBorderColor: '#a5aa96',
      taskTextColor: '#f4f0e6',
      taskTextOutsideColor: '#ded8ca',
      gridColor: '#5c5b55',
      doneTaskBkgColor: '#4f6268',
      doneTaskBorderColor: '#8c9ba0',
      critBkgColor: '#765a4d',
      critBorderColor: '#b58a75',
      todayLineColor: '#b58a75',
      stateBkg: JAPANESE_MERMAID_PALETTE[0],
      stateLabelColor: '#f4f0e6',
      transitionColor: '#9b958a',
      transitionLabelColor: '#e6e0d5',
      compositeBackground: '#252622',
      compositeBorder: '#6f7168',
      classText: '#f4f0e6',
      ...numberedThemeColors('fillType', JAPANESE_MERMAID_PALETTE.slice(0, 8)),
      ...numberedThemeColors('cScale', JAPANESE_MERMAID_PALETTE),
      scaleLabelColor: '#f4f0e6',
      ...numberedThemeColors('pie', JAPANESE_MERMAID_PALETTE, 1),
      pieTitleTextColor: '#f4f0e6',
      pieSectionTextColor: '#f4f0e6',
      pieLegendTextColor: '#e6e0d5',
      pieStrokeColor: '#1c1c1a',
      pieOuterStrokeColor: '#6f7168',
      quadrant1Fill: JAPANESE_MERMAID_PALETTE[0],
      quadrant2Fill: JAPANESE_MERMAID_PALETTE[1],
      quadrant3Fill: JAPANESE_MERMAID_PALETTE[2],
      quadrant4Fill: JAPANESE_MERMAID_PALETTE[3],
      quadrant1TextFill: '#f4f0e6',
      quadrant2TextFill: '#f4f0e6',
      quadrant3TextFill: '#f4f0e6',
      quadrant4TextFill: '#f4f0e6',
      quadrantPointFill: '#ded8ca',
      quadrantPointTextFill: '#f4f0e6',
      ...numberedThemeColors('git', JAPANESE_MERMAID_PALETTE.slice(0, 8)),
      branchLabelColor: '#f4f0e6',
      tagLabelColor: '#f4f0e6',
      tagLabelBackground: JAPANESE_MERMAID_PALETTE[2],
      tagLabelBorder: '#a98979',
      commitLabelColor: '#e6e0d5',
      commitLabelBackground: '#252622',
      fontFamily:
        "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
      fontSize: '15px',
      nodePadding: '14px',
    },
    flowchart: {
      useMaxWidth: false,
      htmlLabels: true,
      curve: 'basis',
      padding: 16,
      nodeSpacing: 45,
      rankSpacing: 45,
    },
    sequence: {
      useMaxWidth: false,
    },
    gantt: {
      useMaxWidth: false,
      useWidth: 1000,
      leftPadding: 220,
      rightPadding: 48,
      barHeight: 24,
      barGap: 8,
      fontSize: 13,
      sectionFontSize: 12,
    },
    securityLevel: 'loose',
    suppressErrorRendering: true,
  };
}

let mermaidInitDone = false;
let mermaidLoadingPromise = null;
export function ensureMermaid() {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.mermaid) {
    if (!mermaidInitDone) {
      window.mermaid.initialize(getMermaidConfig());
      mermaidInitDone = true;
    }
    return Promise.resolve(window.mermaid);
  }
  if (mermaidLoadingPromise) return mermaidLoadingPromise;
  mermaidLoadingPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/mermaid/mermaid.min.js';
    s.onload = () => {
      try {
        if (window.mermaid) {
          window.mermaid.initialize(getMermaidConfig());
          mermaidInitDone = true;
        }
        resolve(window.mermaid);
      } catch (err) {
        console.error('Failed to init mermaid', err);
        reject(err);
      }
    };
    s.onerror = (err) => {
      mermaidLoadingPromise = null;
      reject(err);
    };
    document.head.append(s);
  });
  return mermaidLoadingPromise;
}

function attachMermaidGesture(scrollEl, chartEl) {
  let scale = 1;
  let startScale = 1;
  let initialDist = 0;
  let isPinching = false;
  let isPanning = false;
  let posX = 0;
  let posY = 0;
  let originClientX = 0;
  let originClientY = 0;
  let panStartX = 0;
  let panStartY = 0;
  let contentFocalX = 0;
  let contentFocalY = 0;
  let lastTap = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  const updateTransform = (animate = false) => {
    chartEl.style.transition = animate ? 'transform 0.2s cubic-bezier(0.2, 0, 0.2, 1)' : 'none';
    chartEl.style.transformOrigin = '0 0';
    if (scale === 1 && posX === 0 && posY === 0) {
      chartEl.style.transform = '';
    } else {
      chartEl.style.transform = `translate(${posX}px, ${posY}px) scale(${scale})`;
    }
  };

  scrollEl.addEventListener(
    'touchstart',
    (e) => {
      // 1. Two-finger pinch gesture: record focal point between the 2 fingers
      if (e.touches.length === 2) {
        if (e.cancelable) e.preventDefault();
        isPinching = true;
        isPanning = false;
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        const chartRect = chartEl.getBoundingClientRect();
        initialDist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        startScale = scale;
        const focalClientX = (t1.clientX + t2.clientX) / 2;
        const focalClientY = (t1.clientY + t2.clientY) / 2;
        originClientX = chartRect.left - posX;
        originClientY = chartRect.top - posY;
        contentFocalX = (focalClientX - chartRect.left) / startScale;
        contentFocalY = (focalClientY - chartRect.top) / startScale;
        return;
      }

      // 2. Single finger touch
      if (e.touches.length === 1) {
        const touch = e.touches[0];
        const now = Date.now();

        // Double-tap to toggle zoom centered around the tap point
        if (
          now - lastTap < 300 &&
          Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY) < 35
        ) {
          if (e.cancelable) e.preventDefault();
          lastTap = 0;
          if (Math.abs(scale - 1) > 0.15) {
            scale = 1;
            posX = 0;
            posY = 0;
          } else {
            const chartRect = chartEl.getBoundingClientRect();
            const originClientX = chartRect.left - posX;
            const originClientY = chartRect.top - posY;
            const tapContentX = (touch.clientX - chartRect.left) / scale;
            const tapContentY = (touch.clientY - chartRect.top) / scale;
            scale = 1.8;
            posX = touch.clientX - originClientX - tapContentX * scale;
            posY = touch.clientY - originClientY - tapContentY * scale;
          }
          updateTransform(true);
          return;
        }
        lastTap = now;
        lastTapX = touch.clientX;
        lastTapY = touch.clientY;

        if (Math.abs(scale - 1) > 0.05) {
          isPanning = true;
          panStartX = touch.clientX - posX;
          panStartY = touch.clientY - posY;
        }
      }
    },
    { passive: false },
  );

  scrollEl.addEventListener(
    'touchmove',
    (e) => {
      // Two-finger pinch: scale centered on the moving focal point between fingers
      if (isPinching && e.touches.length === 2) {
        if (e.cancelable) e.preventDefault();
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        const ratio = dist / (initialDist || 1);
        scale = Math.min(5, Math.max(0.2, startScale * ratio));

        const newFocalClientX = (t1.clientX + t2.clientX) / 2;
        const newFocalClientY = (t1.clientY + t2.clientY) / 2;
        posX = newFocalClientX - originClientX - contentFocalX * scale;
        posY = newFocalClientY - originClientY - contentFocalY * scale;
        updateTransform(false);
        return;
      }

      // Single finger panning when scaled
      if (isPanning && e.touches.length === 1) {
        if (e.cancelable) e.preventDefault();
        const touch = e.touches[0];
        posX = touch.clientX - panStartX;
        posY = touch.clientY - panStartY;
        updateTransform(false);
      }
    },
    { passive: false },
  );

  const endGesture = () => {
    isPinching = false;
    isPanning = false;
    if (scale < 0.2) {
      scale = 0.2;
      updateTransform(true);
    } else if (scale > 5) {
      scale = 5;
      updateTransform(true);
    }
  };

  scrollEl.addEventListener('touchend', endGesture);
  scrollEl.addEventListener('touchcancel', endGesture);
}

function parseSvgIntrinsicDimensions(svgEl) {
  if (!svgEl) return { width: 0, height: 0 };
  const vb = svgEl.getAttribute('viewBox');
  if (vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length >= 4 && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const attrW = parseFloat(svgEl.getAttribute('width') || '0');
  const attrH = parseFloat(svgEl.getAttribute('height') || '0');
  return {
    width: Number.isFinite(attrW) && attrW > 0 ? attrW : 0,
    height: Number.isFinite(attrH) && attrH > 0 ? attrH : 0,
  };
}

function fitMermaidSvgInline(svgEl, isGantt = false) {
  if (!svgEl) return;
  const { width: intrinsicW, height: intrinsicH } = parseSvgIntrinsicDimensions(svgEl);
  svgEl.style.display = 'block';
  if (isGantt) {
    svgEl.style.maxWidth = 'none';
    if (intrinsicW > 0) {
      svgEl.style.width = `${Math.max(intrinsicW, 360)}px`;
    }
    svgEl.style.height = 'auto';
    return;
  }

  // Fit-to-container by default so the user always sees the complete diagram
  // (left-to-right and top-to-bottom) without covering the entire phone screen!
  svgEl.removeAttribute('height');
  svgEl.style.width = '100%';
  svgEl.style.maxWidth = intrinsicW > 0 ? `${Math.max(intrinsicW, 240)}px` : '100%';
  svgEl.style.height = 'auto';
  svgEl.style.maxHeight = 'min(42dvh, 340px)';
}

// The full-screen pan/zoom viewer: Mermaid diagrams and tables share it.
// Its motion is DESIGN.md "Viewer motion": it grows out of the figure that was
// tapped and shrinks back into it, a fling glides on and slows, an edge pulls
// back like a rubber band, and zooms settle on a spring (viewer-physics.js).
let viewer = null;

const MIN_SCALE = 0.2;
const MAX_SCALE = 6;
/** The closing's spring stiffness (1/ms): a little quicker than the opening. */
const CLOSE_OMEGA = 0.03;

const clampTo = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const transformOf = (v) => `translate(${v.x}px, ${v.y}px) scale(${v.scale})`;

/** `el`'s box cut down to what its clipping ancestors and the window leave visible. */
function visiblePart(el) {
  let { left, top, right, bottom } = el.getBoundingClientRect();
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (getComputedStyle(p).overflow === 'visible') continue;
    const r = p.getBoundingClientRect();
    left = Math.max(left, r.left);
    top = Math.max(top, r.top);
    right = Math.min(right, r.right);
    bottom = Math.min(bottom, r.bottom);
  }
  left = Math.max(left, 0);
  top = Math.max(top, 0);
  right = Math.min(right, innerWidth);
  bottom = Math.min(bottom, innerHeight);
  if (right - left < 8 || bottom - top < 8) return null;
  return { left, top, width: right - left, height: bottom - top };
}

function zoomViewer() {
  if (viewer) return viewer;
  const modal = document.createElement('div');
  modal.id = 'mermaid-modal';
  modal.className = 'mermaid-modal';
  modal.hidden = true;
  modal.innerHTML = `
    <div class="mm-modal-backdrop"></div>
    <div class="mm-modal-content">
      <header class="mm-modal-head">
        <span class="mm-modal-title">Mermaid Diagram</span>
        <div class="mm-modal-tools">
          <button type="button" class="icon-btn mm-zoom-in" title="Zoom In" aria-label="Zoom in">
            <svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
          </button>
          <button type="button" class="icon-btn mm-zoom-out" title="Zoom Out" aria-label="Zoom out">
            <svg viewBox="0 0 24 24"><path d="M5 12h14" /></svg>
          </button>
          <button type="button" class="icon-btn mm-zoom-reset" title="Reset Zoom" aria-label="Reset zoom">
            <svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8" /><path d="M3 3v5h5" /></svg>
          </button>
          <button type="button" class="icon-btn mm-modal-close" title="Close" aria-label="Close">
            <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
      </header>
      <div class="mm-modal-body">
        <div class="mm-modal-stage"></div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const stage = modal.querySelector('.mm-modal-stage');
  const body = modal.querySelector('.mm-modal-body');
  const card = modal.querySelector('.mm-modal-content');
  const backdrop = modal.querySelector('.mm-modal-backdrop');

  let view = { scale: 1, x: 0, y: 0 }; // the stage's translate(x, y) scale(scale), origin 0 0
  let home = view; // where it opened, and where Reset returns
  let alignY = 'center'; // where content shorter than the viewer rests
  let subject = null; // what is kept in view: the table copy, the diagram
  let source = null; // the figure in the transcript it opened from
  // Layout at rest, in client px: where the stage's box sits before its
  // transform, the subject's offset and size in it (unscaled), and the inner
  // box of the viewer's body.
  let geo = null;
  let motion = null; // glide or spring on the stage: { animation, at, duration }
  let cardMotion = null; // opening or closing: { state, animations }
  let gesture = null;
  let lastTap = { t: 0, x: 0, y: 0 };

  function show(v) {
    view = v;
    stage.style.transform = transformOf(v);
  }

  /** Stop the stage where it is right now (a finger caught it mid-glide). */
  function stop() {
    if (!motion) return;
    const { animation, at, duration } = motion;
    motion = null;
    show(at(Math.min(duration, Number(animation.currentTime) || 0)));
    animation.cancel();
    delete stage.dataset.motion;
  }

  /** Play `at(t)` (a view for each ms) on the compositor, ending on `at(duration)`. */
  function play(duration, at) {
    stop();
    const end = at(duration);
    if (duration <= 0 || reducedMotion()) return show(end);
    const frames = sampleFrames(duration, (t) => ({ transform: transformOf(at(t)) }));
    show(end);
    const playing = { animation: stage.animate(frames, { duration, easing: 'linear' }), at, duration };
    motion = playing;
    stage.dataset.motion = 'moving';
    playing.animation.finished.then(
      () => {
        if (motion !== playing) return;
        motion = null;
        delete stage.dataset.motion;
      },
      () => {},
    );
  }

  function springTo(target) {
    const from = view;
    const duration = springDuration(ZOOM_OMEGA);
    play(duration, (t) => (t >= duration ? target : viewBetween(from, target, springProgress(t))));
  }

  function measurePort() {
    const style = getComputedStyle(body);
    const b = body.getBoundingClientRect();
    const padX = Number.parseFloat(style.paddingLeft) || 0;
    const padY = Number.parseFloat(style.paddingTop) || 0;
    return {
      left: b.left + padX,
      top: b.top + padY,
      width: body.clientWidth - 2 * padX,
      height: body.clientHeight - 2 * padY,
    };
  }

  /** Layout at rest. Only while neither the stage nor the card is moving. */
  function measure() {
    const s = stage.getBoundingClientRect();
    const r = (subject?.isConnected ? subject : stage).getBoundingClientRect();
    geo = {
      origin: { x: s.left - view.x, y: s.top - view.y },
      offset: { x: (r.left - s.left) / view.scale, y: (r.top - s.top) / view.scale },
      size: { width: r.width / view.scale, height: r.height / view.scale },
      port: measurePort(),
    };
  }

  /**
   * The translate range on one axis at `scale` that keeps the subject covering
   * the viewer (or inside it): [min, max], or [rest, rest] when it fits.
   */
  function range(axis, scale) {
    const horizontal = axis === 'x';
    const { origin, offset, size, port } = geo;
    const len = (horizontal ? size.width : size.height) * scale;
    const room = horizontal ? port.width : port.height;
    // The translate that puts the subject's leading edge on the viewer's.
    const lead =
      (horizontal ? port.left - origin.x - offset.x * scale : port.top - origin.y - offset.y * scale);
    if (len <= room) {
      const rest = !horizontal && alignY === 'start' ? lead : lead + (room - len) / 2;
      return [rest, rest];
    }
    return [lead + room - len, lead];
  }

  function clampView(v) {
    const [x0, x1] = range('x', v.scale);
    const [y0, y1] = range('y', v.scale);
    return { scale: v.scale, x: clampTo(v.x, x0, x1), y: clampTo(v.y, y0, y1) };
  }

  /** At `scale`, its leading edges in view (top left of a table too big to fit). */
  function restAt(scale) {
    return { scale, x: range('x', scale)[1], y: range('y', scale)[1] };
  }

  /** The view at `scale` that leaves the content under (fx, fy) where it is. */
  function zoomedAbout(scale, fx, fy) {
    const { origin } = geo;
    const cx = (fx - origin.x - view.x) / view.scale;
    const cy = (fy - origin.y - view.y) / view.scale;
    return { scale, x: fx - origin.x - cx * scale, y: fy - origin.y - cy * scale };
  }

  function zoomTo(scale, fx, fy) {
    springTo(clampView(zoomedAbout(clampTo(scale, MIN_SCALE, MAX_SCALE), fx, fy)));
  }

  const portCentre = () => ({
    x: geo.port.left + geo.port.width / 2,
    y: geo.port.top + geo.port.height / 2,
  });

  /** After the fingers lift: glide on with `velocity`, or spring back in range. */
  function settle(velocity, focal) {
    if (view.scale < MIN_SCALE || view.scale > MAX_SCALE) {
      const f = focal ?? portCentre();
      return zoomTo(view.scale, f.x, f.y);
    }
    const [x0, x1] = range('x', view.scale);
    const [y0, y1] = range('y', view.scale);
    const mx = axisMotion(view.x, velocity.x, x0, x1);
    const my = axisMotion(view.y, velocity.y, y0, y1);
    const { scale } = view;
    play(Math.max(mx.duration, my.duration), (t) => ({ scale, x: mx.at(t), y: my.at(t) }));
  }

  /** A gesture or button acts on a viewer at rest: the opening jumps to its end. */
  function takeHold() {
    if (cardMotion?.state === 'opening') for (const a of cardMotion.animations) a.finish();
    stop();
    measure();
  }

  // ── Opening and closing ──
  // The content flies between the figure in the reply and its place here,
  // while the card around it grows a little and fades in (or out) where it is.
  const CARD_FROM = 0.94;

  /** The figure it came from, as much of it as is on screen, or null. */
  const sourceRect = () => (source?.isConnected && subject?.isConnected ? visiblePart(source) : null);

  /** The stage view that lays the subject over `rect` (with the card at rest). */
  function viewOver(rect) {
    const r = subject.getBoundingClientRect();
    const scale = view.scale * (rect.width / (r.width || 1));
    return {
      scale,
      x: rect.left - geo.origin.x - geo.offset.x * scale,
      y: rect.top - geo.origin.y - geo.offset.y * scale,
    };
  }

  /** The card at `k` of its size around the figure's centre (origin 0 0). */
  function cardAt(k, rect) {
    const c = card.getBoundingClientRect();
    const px = rect ? rect.left + rect.width / 2 - c.left : c.width / 2;
    const py = rect ? rect.top + rect.height / 2 - c.top : c.height / 2;
    return (q) => {
      const s = k + (1 - k) * q;
      return `translate(${(1 - s) * px}px, ${(1 - s) * py}px) scale(${s})`;
    };
  }

  function runCard(state, animations, done) {
    for (const a of cardMotion?.animations ?? []) a.cancel();
    const run = { state, animations };
    cardMotion = run;
    modal.dataset.motion = state;
    Promise.all(animations.map((a) => a.finished)).then(
      () => {
        if (cardMotion !== run) return;
        cardMotion = null;
        delete modal.dataset.motion;
        done?.();
        // The closing holds its last frame until the viewer is hidden; let go
        // of it now, or the next opening comes up small and invisible.
        for (const a of animations) a.cancel();
      },
      () => {},
    );
  }

  function openCard() {
    if (reducedMotion()) return;
    const rect = sourceRect();
    const duration = bouncyDuration();
    const progress = (t) => (t >= duration ? 1 : bouncyProgress(t));
    const grow = cardAt(CARD_FROM, rect);
    const frames = sampleFrames(duration, (t) => ({
      transform: grow(progress(t)),
      opacity: Math.min(1, t / 120),
    }));
    runCard('opening', [
      card.animate(frames, { duration, easing: 'linear' }),
      backdrop.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' }),
    ]);
    if (rect) {
      const from = viewOver(rect);
      play(duration, (t) => (t >= duration ? home : viewBetween(from, home, progress(t))));
    }
  }

  function hide() {
    for (const a of cardMotion?.animations ?? []) a.cancel();
    cardMotion = null;
    delete modal.dataset.motion;
    stop();
    gesture = null;
    modal.hidden = true;
    document.body.style.overflow = '';
    show({ scale: 1, x: 0, y: 0 });
    source = null;
  }

  function close() {
    if (modal.hidden || cardMotion?.state === 'closing') return;
    if (cardMotion?.state === 'opening') for (const a of cardMotion.animations) a.finish();
    gesture = null;
    stop();
    if (reducedMotion()) return hide();
    measure();
    const rect = sourceRect();
    const duration = springDuration(CLOSE_OMEGA);
    const progress = (t) => (t >= duration ? 1 : springProgress(t, CLOSE_OMEGA));
    const shrink = cardAt(CARD_FROM, rect);
    // Fades as the content lands back on the figure, which shows through.
    const cardFrames = sampleFrames(duration, (t) => ({
      transform: shrink(1 - progress(t)),
      opacity: clampTo((0.95 - progress(t)) / 0.4, 0, 1),
    }));
    const dim = sampleFrames(duration, (t) => ({ opacity: 1 - progress(t) }));
    runCard(
      'closing',
      [
        card.animate(cardFrames, { duration, easing: 'linear', fill: 'forwards' }),
        backdrop.animate(dim, { duration, easing: 'linear', fill: 'forwards' }),
      ],
      hide,
    );
    if (rect) {
      const from = view;
      const to = viewOver(rect);
      play(duration, (t) => (t >= duration ? to : viewBetween(from, to, progress(t))));
    }
  }

  // ── Buttons and keys ──
  modal.querySelector('.mm-zoom-in').addEventListener('click', () => {
    takeHold();
    const c = portCentre();
    zoomTo(view.scale * 1.3, c.x, c.y);
  });
  modal.querySelector('.mm-zoom-out').addEventListener('click', () => {
    takeHold();
    const c = portCentre();
    zoomTo(view.scale / 1.3, c.x, c.y);
  });
  modal.querySelector('.mm-zoom-reset').addEventListener('click', () => {
    takeHold();
    springTo(home);
  });
  modal.querySelector('.mm-modal-close').addEventListener('click', close);
  backdrop.addEventListener('click', close);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) close();
  });
  addEventListener('resize', () => {
    if (modal.hidden || cardMotion) return;
    stop();
    measure();
    show(clampView(view));
  });

  // ── Touch: pan with momentum, pinch, double tap ──
  const touchById = (list, id) => [...list].find((t) => t.identifier === id) ?? list[0];

  function beginPan(touch, time) {
    const [x0, x1] = range('x', view.scale);
    const [y0, y1] = range('y', view.scale);
    gesture = {
      kind: 'pan',
      id: touch.identifier,
      fx: touch.clientX,
      fy: touch.clientY,
      // Where the finger would have the stage without the rubber band, so a
      // drag that comes back from past an edge comes back 1:1.
      rawX: undragAxis(view.x, x0, x1, geo.port.width),
      rawY: undragAxis(view.y, y0, y1, geo.port.height),
      samples: [{ t: time, x: view.x, y: view.y }],
    };
  }

  function beginPinch(a, b) {
    const focal = { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
    gesture = {
      kind: 'pinch',
      dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
      scale: view.scale,
      focal,
      content: {
        x: (focal.x - geo.origin.x - view.x) / view.scale,
        y: (focal.y - geo.origin.y - view.y) / view.scale,
      },
    };
  }

  body.addEventListener(
    'touchstart',
    (e) => {
      if (cardMotion?.state === 'closing') return;
      takeHold();
      if (e.touches.length >= 2) {
        if (e.cancelable) e.preventDefault();
        beginPinch(e.touches[0], e.touches[1]);
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;
      // Double tap: zoom in on that spot, or back to the opening view.
      if (
        e.timeStamp - lastTap.t < 300 &&
        Math.hypot(touch.clientX - lastTap.x, touch.clientY - lastTap.y) < 30
      ) {
        if (e.cancelable) e.preventDefault();
        lastTap = { t: 0, x: 0, y: 0 };
        gesture = null;
        if (view.scale > Math.max(1.2, home.scale * 1.2)) springTo(home);
        else zoomTo(2.2, touch.clientX, touch.clientY);
        return;
      }
      lastTap = { t: e.timeStamp, x: touch.clientX, y: touch.clientY };
      beginPan(touch, e.timeStamp);
    },
    { passive: false },
  );

  body.addEventListener(
    'touchmove',
    (e) => {
      if (!gesture) return;
      if (e.cancelable) e.preventDefault();
      if (gesture.kind === 'pinch' && e.touches.length >= 2) {
        const [a, b] = e.touches;
        const raw = (gesture.scale * Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)) / gesture.dist;
        // Past a limit the pinch gives way less and less, and springs back on release.
        const scale =
          raw > MAX_SCALE
            ? MAX_SCALE * (raw / MAX_SCALE) ** 0.3
            : raw < MIN_SCALE
              ? MIN_SCALE * (raw / MIN_SCALE) ** 0.3
              : raw;
        const focal = { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 };
        gesture.focal = focal;
        show({
          scale,
          x: focal.x - geo.origin.x - gesture.content.x * scale,
          y: focal.y - geo.origin.y - gesture.content.y * scale,
        });
        return;
      }
      if (gesture.kind !== 'pan') return;
      const touch = touchById(e.touches, gesture.id);
      const [x0, x1] = range('x', view.scale);
      const [y0, y1] = range('y', view.scale);
      show({
        scale: view.scale,
        x: dragAxis(gesture.rawX + touch.clientX - gesture.fx, x0, x1, geo.port.width),
        y: dragAxis(gesture.rawY + touch.clientY - gesture.fy, y0, y1, geo.port.height),
      });
      const { samples } = gesture;
      samples.push({ t: e.timeStamp, x: view.x, y: view.y });
      while (samples.length > 2 && e.timeStamp - samples[0].t > 120) samples.shift();
    },
    { passive: false },
  );

  const endTouch = (e) => {
    if (!gesture) return;
    if (e.touches.length === 1 && gesture.kind === 'pinch') {
      // One finger stays down: it pans on from here.
      const { focal } = gesture;
      beginPan(e.touches[0], e.timeStamp);
      gesture.focal = focal;
      return;
    }
    if (e.touches.length > 0) return;
    const ended = gesture;
    gesture = null;
    const thrown =
      ended.kind === 'pan' && e.type === 'touchend' && !reducedMotion()
        ? releaseVelocity(ended.samples, e.timeStamp)
        : { x: 0, y: 0 };
    settle(thrown, ended.focal);
  };
  body.addEventListener('touchend', endTouch);
  body.addEventListener('touchcancel', endTouch);

  viewer = {
    /**
     * Show `fill(stage, port)`'s content (it returns the element to keep in
     * view) grown out of `from`. `fit(geo)` gives the opening scale; content
     * shorter than the viewer rests at `alignY`.
     */
    open({ title, kind, fill, from = null, fit = null, align = 'center' }) {
      for (const a of cardMotion?.animations ?? []) a.cancel();
      cardMotion = null;
      delete modal.dataset.motion;
      stop();
      gesture = null;
      modal.querySelector('.mm-modal-title').textContent = title;
      modal.dataset.kind = kind;
      modal.hidden = false;
      document.body.style.overflow = 'hidden';
      show({ scale: 1, x: 0, y: 0 });
      subject = fill(stage, measurePort());
      source = from;
      alignY = align;
      measure();
      home = restAt(fit ? fit(geo) : 1);
      show(home);
      openCard();
      return modal;
    },
  };
  return viewer;
}

function openMermaidModal(svgHtml, from) {
  zoomViewer().open({
    title: 'Mermaid Diagram',
    kind: 'mermaid',
    from,
    fill: (stage) => {
      stage.innerHTML = svgHtml;
      const svgEl = stage.querySelector('svg');
      if (svgEl) {
        const { width: intrinsicW } = parseSvgIntrinsicDimensions(svgEl);
        svgEl.removeAttribute('width');
        svgEl.removeAttribute('height');
        svgEl.style.display = 'block';
        svgEl.style.width = intrinsicW > 0 ? `min(86vw, ${intrinsicW}px)` : '86vw';
        svgEl.style.maxWidth = '86vw';
        svgEl.style.maxHeight = '76dvh';
        svgEl.style.height = 'auto';
      }
      return svgEl ?? stage;
    },
  });
}

/**
 * A reply's table, full screen: a copy in the same pan/zoom viewer, laid out
 * at the viewer's width with its cells free to wrap between words, so most
 * tables show every column at full size. One that still does not fit is
 * shrunk to the width (never below half size; a wider one pans). Placed at
 * the top, centred across.
 */
export function openTableViewer(table) {
  zoomViewer().open({
    title: 'Table',
    kind: 'table',
    from: table,
    align: 'start',
    fill: (stage, port) => {
      const sheet = document.createElement('div');
      sheet.className = 'msg-text table-viewer-sheet';
      sheet.style.maxWidth = `${port.width}px`;
      sheet.append(table.cloneNode(true));
      stage.replaceChildren(sheet);
      return sheet.querySelector('table');
    },
    fit: (geo) => Math.max(0.5, Math.min(1, geo.port.width / (geo.size.width || 1))),
  });
}

export function highlightCode(code, language = '', highlighter = globalThis.window?.hljs) {
  if (!highlighter) return undefined;
  try {
    if (language && highlighter.getLanguage?.(language)) {
      return highlighter.highlight(code, { language, ignoreIllegals: true });
    }
    return highlighter.highlightAuto(code);
  } catch {
    return undefined;
  }
}

export function applySyntaxHighlighting(
  element,
  code,
  language = '',
  highlighter = globalThis.window?.hljs,
) {
  const highlighted = highlightCode(code, language, highlighter);
  if (!highlighted) return false;

  // highlight.js escapes the source before returning this token-only markup;
  // no model-authored HTML is passed through.
  element.innerHTML = highlighted.value;
  element.classList.add('hljs');
  const detected = highlighted.language || language;
  if (detected && /^[\w+-]+$/.test(detected)) {
    element.classList.add(`language-${detected}`);
    element.dataset.language = detected;
  }
  return true;
}

export function renderCode(item) {
  // A reply's places, pinned on one Google Map (public/place-map.js).
  if (item.lang === 'map') {
    const card = renderPlaceMap(item.code);
    if (card) return card;
  }
  if (item.lang === 'mermaid') {
    const wrap = document.createElement('div');
    wrap.className = 'mermaid-wrap';
    const diagramLabel = getMermaidDiagramLabel(item.code);
    wrap.dataset.diagramType = diagramLabel.toLowerCase();

    const header = document.createElement('div');
    header.className = 'mermaid-header';

    const title = document.createElement('span');
    title.className = 'mermaid-title';
    title.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3zM10 6.5h4M17.5 10v4M6.5 10v4M10 17.5h4"/></svg> ${diagramLabel}`;
    header.append(title);

    const actions = document.createElement('div');
    actions.className = 'mermaid-actions';

    const btnToggle = document.createElement('button');
    btnToggle.type = 'button';
    btnToggle.className = 'mermaid-btn mermaid-toggle-btn';
    btnToggle.setAttribute('aria-expanded', 'true');
    btnToggle.setAttribute('aria-label', '收合圖表');
    const setToggleLabel = (collapsed) => {
      btnToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      btnToggle.setAttribute('aria-label', collapsed ? '展開圖表' : '收合圖表');
      btnToggle.innerHTML = collapsed
        ? `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9l6 6 6-6"/></svg> 展開`
        : `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 15l-6-6-6 6"/></svg> 收合`;
    };
    setToggleLabel(false);

    const btnZoom = document.createElement('button');
    btnZoom.type = 'button';
    btnZoom.className = 'mermaid-btn mermaid-zoom-btn';
    btnZoom.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5M11 8v6M8 11h6"/></svg> 放大檢視`;

    const btnCopy = document.createElement('button');
    btnCopy.type = 'button';
    btnCopy.className = 'mermaid-btn mermaid-copy-btn';
    btnCopy.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg> 複製代碼`;
    btnCopy.addEventListener('click', (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(item.code);
      btnCopy.textContent = '已複製 ✓';
      setTimeout(() => {
        btnCopy.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg> 複製代碼`;
      }, 1500);
    });

    actions.append(btnToggle, btnZoom, btnCopy);
    header.append(actions);
    wrap.append(header);

    const scrollWrap = document.createElement('div');
    scrollWrap.className = 'mermaid-scroll';

    const toggleCollapse = (e) => {
      if (e) e.stopPropagation();
      const collapsed = wrap.classList.toggle('is-collapsed');
      scrollWrap.hidden = collapsed;
      setToggleLabel(collapsed);
    };
    btnToggle.addEventListener('click', toggleCollapse);
    title.style.cursor = 'pointer';
    title.title = '點擊收合／展開圖表';
    title.addEventListener('click', toggleCollapse);

    const chart = document.createElement('div');
    chart.className = 'mermaid-chart';

    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.className = 'lang-mermaid';
    code.textContent = item.code;
    pre.append(code);
    scrollWrap.append(pre);
    wrap.append(scrollWrap);

    let renderedSvg = '';
    btnZoom.addEventListener('click', (e) => {
      e.stopPropagation();
      if (renderedSvg) openMermaidModal(renderedSvg, chart);
    });

    const id = `mm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    wrap.dataset.renderPending = 'true';
    const ready = ensureMermaid()
      .then((mermaid) => {
        if (!mermaid) return;
        return mermaid.render(id, item.code);
      })
      .then((res) => {
        if (!res) return;
        const { svg, bindFunctions } = res;
        renderedSvg = svg;
        chart.innerHTML = svg;
        const svgEl = chart.querySelector('svg');
        if (svgEl) {
          fitMermaidSvgInline(svgEl, diagramLabel === 'Gantt');
        }
        if (bindFunctions) {
          try {
            bindFunctions(chart);
          } catch {}
        }
        pre.remove();
        scrollWrap.append(chart);
        attachMermaidGesture(scrollWrap, chart);
      })
      .catch(() => {
        const errEl = document.getElementById(id);
        if (errEl) errEl.remove();
        const dError = document.getElementById('d' + id);
        if (dError) dError.remove();
      })
      .finally(() => {
        delete wrap.dataset.renderPending;
      });
    pendingRichRenders.set(wrap, ready);

    return wrap;
  }

  const pre = document.createElement('pre');
  const code = document.createElement('code');
  if (!applySyntaxHighlighting(code, item.code, item.lang)) {
    if (item.lang) code.classList.add(`language-${item.lang}`);
    code.textContent = item.code;
  }
  pre.append(code);
  return pre;
}

/** Split a string on placeholders, yielding text and resolved nodes. */
function splitPlaceholders(text, code, math) {
  const parts = [];
  const re = new RegExp(`${reEscape(PLACEHOLDER)}([CM])(\\d+)${reEscape(PLACEHOLDER)}`, 'g');
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push({ text: text.slice(last, m.index) });
    const index = Number(m[2]);
    parts.push({ node: m[1] === 'C' ? renderCode(code[index]) : renderMath(math[index]) });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

/** Inline markdown: code, bold, italic, strikethrough, links. */
function renderInline(container, text, code, math) {
  for (const part of splitPlaceholders(text, code, math)) {
    if (part.node) {
      container.append(part.node);
      continue;
    }
    renderInlineText(container, part.text);
  }
}

const SAFE_MEDIA_URL = /^(?:\/media\/|https?:\/\/|blob:|data:image\/)/i;
const MEDIA_BLOCK_RE =
  /^\s*(?:\[\[(image|video|file)\s*:\s*([^\]]+?)\s*\]\]|!\[([^\]]*)\]\(([^)\s]+)\))\s*$/i;

export function renderMediaElement(type, rawUrl, alt = '') {
  const url = (rawUrl || '').trim();
  if (!SAFE_MEDIA_URL.test(url)) return null;

  const lower = url.toLowerCase();
  const kind = (type || '').toLowerCase();

  if (kind === 'video' || /\.(mp4|webm|mov|m4v)$/i.test(lower)) {
    // Poster only; app.js plays `.stream-open` in the stream player dock.
    const wrap = document.createElement('div');
    wrap.className = 'video-file stream-video';
    wrap.dataset.streamUrl = url;
    wrap.dataset.streamType = 'video';
    const video = document.createElement('video');
    video.src = `${url}#t=0.1`;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'video-open stream-open';
    const name = decodeURIComponent(url.split(/[?#]/, 1)[0].split('/').pop() || 'video');
    open.setAttribute('aria-label', `Play video ${name.replace(/^[0-9a-f]{8}-/i, '')}`);
    wrap.append(video, open);
    return wrap;
  }

  if (AUDIO_FILE_RE.test(lower) && isSameOriginMediaPath(url)) {
    // A track row; app.js plays `.stream-open` in the stream player.
    const track = createAudioTrack(url, document);
    track.classList.add('stream-open');
    return track;
  }

  if (kind === 'file' && !/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(lower)) {
    const a = document.createElement('a');
    a.className = 'file-link';
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    const rawName = decodeURIComponent(url.split('/').pop() || 'file');
    a.textContent = alt || rawName.replace(/^[0-9a-f]{8}-/, '');
    return a;
  }

  const img = document.createElement('img');
  img.src = url;
  img.alt = alt || 'image';
  img.loading = 'lazy';
  img.className = 'msg-inline-img';
  return img;
}

const URL_STOP =
  '`\\u2014\\u2018-\\u201d\\u2026\\u3000-\\u303f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65';
const INLINE_RE = new RegExp(
  [
    '(`+)([\\s\\S]+?)\\1', // `code`
    '\\*\\*([\\s\\S]+?)\\*\\*', // **bold**
    '__([\\s\\S]+?)__', // __bold__
    '~~([\\s\\S]+?)~~', // ~~strike~~
    '\\*([^*\\n]+?)\\*', // *italic*
    '(?<![\\w\\\\])_([^_\\n]+?)_(?!\\w)', // _italic_ (not inside identifiers)
    '\\[\\[(image|video|file)\\s*:\\s*([^\\]]+?)\\s*\\]\\]', // [[image: url]]
    '!\\[([^\\]]*)\\]\\(([^)\\s]+)\\)', // ![alt](url)
    '\\[([^\\]]+)\\]\\(([^)\\s]+)\\)', // [text](url)
    // bare url: ends at Chinese punctuation or a backtick (client/document-context.js
    // endBareUrls, 2026-12-11), and like GFM not on a trailing . , : ; ! ? ' "
    `(https?://[^\\s<>()${URL_STOP}]*[^\\s<>()${URL_STOP}.,:;!?'"])`,
  ].join('|'),
  'g',
);

function renderInlineText(container, text) {
  let last = 0;
  let m;
  // Styled spans recurse into this parser. Each call needs its own cursor;
  // sharing INLINE_RE.lastIndex would restart the outer call forever.
  const inlineRe = new RegExp(INLINE_RE.source, INLINE_RE.flags);

  while ((m = inlineRe.exec(text)) !== null) {
    if (m.index > last) container.append(document.createTextNode(text.slice(last, m.index)));
    const [
      ,
      ,
      codeText,
      bold1,
      bold2,
      strike,
      ital1,
      ital2,
      mediaType,
      mediaUrl,
      imgAlt,
      imgUrl,
      linkText,
      linkUrl,
      bareUrl,
    ] = m;

    if (codeText !== undefined) container.append(tag('code', codeText));
    else if (bold1 !== undefined) container.append(formattedTag('strong', bold1));
    else if (bold2 !== undefined) container.append(formattedTag('strong', bold2));
    else if (strike !== undefined) container.append(formattedTag('del', strike));
    else if (ital1 !== undefined) container.append(formattedTag('em', ital1));
    else if (ital2 !== undefined) container.append(formattedTag('em', ital2));
    else if (mediaType !== undefined) {
      const node = renderMediaElement(mediaType, mediaUrl);
      if (node) container.append(node);
      else container.append(document.createTextNode(m[0]));
    } else if (imgUrl !== undefined) {
      const node = renderMediaElement('image', imgUrl, imgAlt);
      if (node) container.append(node);
      else container.append(document.createTextNode(m[0]));
    } else if (linkText !== undefined) container.append(link(linkText, linkUrl));
    else if (bareUrl !== undefined) container.append(link(bareUrl, bareUrl));

    last = m.index + m[0].length;
  }

  if (last < text.length) container.append(document.createTextNode(text.slice(last)));
}

function tag(name, text) {
  const node = document.createElement(name);
  node.textContent = text;
  return node;
}

/** Styled spans may contain links or other inline markup; code spans stay literal. */
function formattedTag(name, text) {
  const node = document.createElement(name);
  renderInlineText(node, text);
  return node;
}

/** Only http(s)/mailto become anchors; anything else stays inert text. */
function link(text, url) {
  if (!SAFE_LINK.test(url)) return document.createTextNode(text);
  const a = document.createElement('a');
  a.href = url;
  a.textContent = text;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';

  const videoId = getYouTubeVideoId(url);
  if (videoId) bindInlineYouTube(a, videoId);
  return a;
}

export function bindInlineYouTube(sourceLink, videoId) {
  sourceLink.classList.add('youtube-inline-link');
  sourceLink.setAttribute('aria-label', `Play YouTube video: ${sourceLink.textContent.trim()}`);
  sourceLink.setAttribute('aria-expanded', 'false');
  sourceLink.title = 'Play video here';
  const onClick = (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      // Preserve the browser's external-navigation default while preventing the
      // app's delegated copy-link handler from cancelling modified clicks.
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    toggleInlineYouTube(sourceLink, videoId);
  };
  const onAuxClick = (event) => {
    if (event.button === 1) event.stopPropagation();
  };
  sourceLink.addEventListener('click', onClick);
  sourceLink.addEventListener('auxclick', onAuxClick);
  // React leaves release only their own listeners/player on URL change/unmount.
  return () => {
    sourceLink.removeEventListener('click', onClick);
    sourceLink.removeEventListener('auxclick', onAuxClick);
    const scope = sourceLink.closest('.msg-text, .event-body');
    const player = scope?.querySelector('.youtube-inline-player');
    if (player && youtubePlayerSources.get(player) === sourceLink) removeInlineYouTube(player);
    sourceLink.classList.remove('youtube-inline-link');
    sourceLink.removeAttribute('aria-expanded');
    sourceLink.removeAttribute('aria-controls');
    sourceLink.removeAttribute('aria-label');
    sourceLink.removeAttribute('title');
  };
}

function removeInlineYouTube(player, focusSource = false) {
  const sourceLink = youtubePlayerSources.get(player);
  if (sourceLink) {
    sourceLink.setAttribute('aria-expanded', 'false');
    sourceLink.removeAttribute('aria-controls');
  }
  player.remove();
  if (focusSource) sourceLink?.focus({ preventScroll: true });
}

function toggleInlineYouTube(sourceLink, videoId) {
  const scope = sourceLink.closest('.msg-text, .event-body') ?? sourceLink.parentElement;
  if (!scope) return;

  const existing = scope.querySelector('.youtube-inline-player');
  if (existing) {
    const existingSource = youtubePlayerSources.get(existing);
    removeInlineYouTube(existing);
    if (existingSource === sourceLink) return;
  }

  const playerId = `youtube-inline-player-${++youtubePlayerSequence}`;
  const player = document.createElement('section');
  player.id = playerId;
  player.className = 'youtube-inline-player';
  player.setAttribute('role', 'region');
  player.setAttribute('aria-label', `YouTube video: ${sourceLink.textContent.trim()}`);
  youtubePlayerSources.set(player, sourceLink);

  const frameWrap = document.createElement('div');
  frameWrap.className = 'youtube-inline-frame';
  const frame = document.createElement('iframe');
  frame.src = `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&playsinline=1&rel=0`;
  frame.title = `YouTube video player: ${sourceLink.textContent.trim()}`;
  frame.loading = 'eager';
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.allow =
    'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
  frame.setAttribute('allowfullscreen', '');
  frameWrap.append(frame);
  player.append(frameWrap);

  const actions = document.createElement('div');
  actions.className = 'youtube-inline-actions';
  const external = document.createElement('a');
  external.className = 'youtube-inline-open';
  external.href = sourceLink.href;
  external.target = '_blank';
  external.rel = 'noopener noreferrer';
  external.textContent = 'Open in YouTube';
  external.addEventListener('click', (event) => event.stopPropagation());
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'youtube-inline-close';
  close.setAttribute('aria-label', 'Close video');
  close.textContent = 'Close';
  close.addEventListener('click', () => removeInlineYouTube(player, true));
  actions.append(external, close);
  player.append(actions);

  let placement = sourceLink.closest('.table-wrap, p, li, blockquote');
  while (placement?.parentElement && placement.parentElement !== scope) {
    placement = placement.parentElement;
  }
  if (placement?.parentElement === scope) placement.after(player);
  else scope.append(player);

  sourceLink.setAttribute('aria-expanded', 'true');
  sourceLink.setAttribute('aria-controls', playerId);
  player.scrollIntoView({ block: 'nearest' });
}

const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;
const HR_RE = /^\s*([-*_])\1{2,}\s*$/;
const TABLE_SEP_RE = /^\s*\|?[\s:|-]+\|[\s:|-]*$/;

/** A table = a row containing `|` immediately followed by a |---|---| separator. */
function isTableStart(lines, i) {
  return lines[i].includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]);
}

/**
 * Block-level parse. Deliberately small: headings, rules, quotes, lists,
 * tables and paragraphs — the shapes agent output actually uses.
 * `{ math: false }` leaves `$…$` as text: a tool call's shell command
 * (`KEY=$(grep …); … --auth-key="$KEY"`) is not TeX, and KaTeX drew it as one
 * italic formula with its spaces gone (iPhone, 2026-11-15).
 */
export function renderRich(container, raw, { math: withMath = true } = {}) {
  const code = [];
  const math = [];
  // Normalise line endings FIRST. `.` does not match `\r` in JavaScript (it is a
  // line terminator), so a CRLF heading fails /^(#{1,6})\s+(.*)$/ while still
  // matching the paragraph loop's guard /^(#{1,6})\s+/ — no branch consumes the
  // line, `i` never advances, and the tab freezes. agy's tool output is CRLF,
  // which is how this surfaced; every `$`-anchored rule here has the same flaw.
  const source = String(raw ?? '').replace(/\r\n?/g, '\n');
  const withoutCode = extractCode(source, code);
  const text = withMath ? extractMath(withoutCode, math) : withoutCode;
  renderBlocks(container, text, code, math);
}

/**
 * Block parser over text whose code/math have already been lifted out.
 *
 * Nested contexts (blockquotes) recurse HERE, not through renderRich: the text
 * they carry already holds placeholders, and re-running extraction on it would
 * find nothing and leave the placeholders as literal garbage on screen.
 */
function renderBlocks(container, text, code, math) {
  const lines = text.split('\n');

  let i = 0;
  const inline = (el, s) => renderInline(el, s, code, math);

  while (i < lines.length) {
    const line = lines[i];

    // blank
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // a lone placeholder line (fenced code / display math) is its own block
    const solo = line
      .trim()
      .match(new RegExp(`^${reEscape(PLACEHOLDER)}([CM])(\\d+)${reEscape(PLACEHOLDER)}$`));
    if (solo) {
      const index = Number(solo[2]);
      container.append(solo[1] === 'C' ? renderCode(code[index]) : renderMath(math[index]));
      i += 1;
      continue;
    }

    // horizontal rule
    if (HR_RE.test(line)) {
      container.append(document.createElement('hr'));
      i += 1;
      continue;
    }

    // media block (image, video, file, or standalone markdown image)
    const mediaMatch = line.trim().match(MEDIA_BLOCK_RE);
    if (mediaMatch) {
      const type = mediaMatch[1] ? mediaMatch[1].toLowerCase() : 'image';
      const alt = mediaMatch[3] || '';
      const url = (mediaMatch[2] || mediaMatch[4] || '').trim();
      const node = renderMediaElement(type, url, alt);
      if (node) {
        const wrap = document.createElement('div');
        wrap.className = 'msg-inline-media';
        wrap.append(node);
        container.append(wrap);
        i += 1;
        continue;
      }
    }

    // heading
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const h = document.createElement(`h${heading[1].length}`);
      inline(h, heading[2].trim());
      container.append(h);
      i += 1;
      continue;
    }

    // blockquote — collect consecutive `>` lines and recurse
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const quote = document.createElement('blockquote');
      renderBlocks(quote, buf.join('\n'), code, math);
      container.append(quote);
      continue;
    }

    // table: a header row followed by a |---|---| separator
    if (isTableStart(lines, i)) {
      const rows = [];
      while (i < lines.length && lines[i].includes('|')) {
        rows.push(lines[i]);
        i += 1;
      }
      container.append(buildTable(rows, inline));
      continue;
    }

    // lists
    if (BULLET_RE.test(line) || ORDERED_RE.test(line)) {
      const consumed = buildList(lines, i, container, inline);
      i = consumed;
      continue;
    }

    // paragraph — consecutive non-blank, non-block lines
    const buf = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*>/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !BULLET_RE.test(lines[i]) &&
      !ORDERED_RE.test(lines[i]) &&
      !HR_RE.test(lines[i]) &&
      !MEDIA_BLOCK_RE.test(lines[i]) &&
      // A table often follows a label line with no blank line between them
      // ("**材料：**" then "| a | b |"). Without this the paragraph swallows the
      // whole table and it renders as raw pipes.
      !isTableStart(lines, i)
    ) {
      buf.push(lines[i]);
      i += 1;
    }
    // Progress guarantee: if no rule above consumed this line and the paragraph
    // scan rejected it too, emit it as-is rather than looping forever. Reaching
    // here means a guard and its matching rule disagree — a bug worth fixing at
    // the source, but never one worth hanging the tab over.
    if (buf.length === 0) {
      buf.push(lines[i]);
      i += 1;
    }

    const p = document.createElement('p');
    // A single newline inside a paragraph is a visible line break here: agent
    // output uses them meaningfully, unlike strict markdown.
    buf.forEach((l, n) => {
      if (n > 0) p.append(document.createElement('br'));
      inline(p, l);
    });
    container.append(p);
  }
}

function buildTable(rows, inline) {
  const cells = (row) =>
    row
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim());

  const table = document.createElement('table');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const c of cells(rows[0])) {
    const th = document.createElement('th');
    inline(th, c);
    headRow.append(th);
  }
  head.append(headRow);
  table.append(head);

  const body = document.createElement('tbody');
  for (const row of rows.slice(2)) {
    const tr = document.createElement('tr');
    for (const c of cells(row)) {
      const td = document.createElement('td');
      inline(td, c);
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);

  // Wide tables scroll inside their own box; the page never scrolls sideways.
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';
  wrap.append(table);
  return wrap;
}

/** Build (possibly nested) lists by indentation. Returns the next line index. */
function buildList(lines, start, container, inline) {
  const first = lines[start].match(BULLET_RE) || lines[start].match(ORDERED_RE);
  const baseIndent = first[1].length;
  const ordered = ORDERED_RE.test(lines[start]);
  const list = document.createElement(ordered ? 'ol' : 'ul');
  if (ordered && first[2]) {
    const startNum = parseInt(first[2], 10);
    if (Number.isFinite(startNum) && startNum !== 1) {
      list.start = startNum;
    }
  }

  let i = start;
  while (i < lines.length) {
    const line = lines[i];

    // Blank line lookahead: a loose list can have empty lines between items
    if (!line.trim()) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next >= lines.length) {
        i = next;
        break;
      }
      // If the next non-blank line starts another block element, the list ends
      if (
        /^\s*>/.test(lines[next]) ||
        /^(#{1,6})\s+/.test(lines[next]) ||
        HR_RE.test(lines[next]) ||
        isTableStart(lines, next)
      ) {
        break;
      }
      const nextBullet = lines[next].match(BULLET_RE);
      const nextNumbered = lines[next].match(ORDERED_RE);
      const nextMatch = nextBullet || nextNumbered;
      if (nextMatch) {
        const nextIndent = nextMatch[1].length;
        const nextOrdered = Boolean(nextNumbered);
        // Dedented: belongs to outer list level
        if (nextIndent < baseIndent) break;
        // Same level but changed list type (e.g. ol to ul): list ends
        if (nextIndent === baseIndent && nextOrdered !== ordered) break;
        // Valid continuation of the same list or deeper level
        i = next;
        continue;
      } else {
        // Non-list line after blank line: if indented > baseIndent, continuation
        const nextIndent = (lines[next].match(/^(\s*)/)?.[1] || '').length;
        if (nextIndent > baseIndent && list.lastElementChild) {
          i = next;
          continue;
        }
        break;
      }
    }

    const bullet = lines[i].match(BULLET_RE);
    const numbered = lines[i].match(ORDERED_RE);
    const match = bullet || numbered;

    if (match) {
      const indent = match[1].length;
      if (indent < baseIndent) break;

      if (indent > baseIndent) {
        // deeper level: recurse into the last item
        const host = list.lastElementChild ?? list.appendChild(document.createElement('li'));
        i = buildList(lines, i, host, inline);
        continue;
      }

      const itemOrdered = Boolean(numbered);
      if (itemOrdered !== ordered) {
        break;
      }

      const li = document.createElement('li');
      inline(li, bullet ? match[2] : match[3]);
      list.append(li);
      i += 1;
      continue;
    }

    // Not a bullet/number: check if it starts a different block
    if (
      /^\s*>/.test(line) ||
      /^(#{1,6})\s+/.test(line) ||
      HR_RE.test(line) ||
      isTableStart(lines, i)
    ) {
      break;
    }

    // Indented continuation line under the current item
    const indent = (line.match(/^(\s*)/)?.[1] || '').length;
    if (indent > baseIndent && list.lastElementChild) {
      list.lastElementChild.append(document.createElement('br'));
      inline(list.lastElementChild, line.trim());
      i += 1;
      continue;
    }

    break;
  }

  container.append(list);
  return i;
}
