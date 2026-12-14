/**
 * research: the sites being read, as one line that drifts by under the tool call.
 *
 * The worker writes research's progress as `tool-progress` rows (src/transport/web.ts,
 * researchSitesText): each row is the whole picture so far,
 *
 *   🌐 網站 9/15 · 搜尋 3/4
 *   ✓walkerplus.com ✓timeout.com …gotokyo.org ✗example.jp
 *
 * and a new one arrives about twice a second while pages load. Only the newest row of a
 * run is shown (app.css hides a row that has another after it), so the line appears to
 * update in place. While the run is watched, a line too long for its width drifts left in
 * a loop, so every site passes by: that is what tells the reader how many pages are being
 * read. The last row stands still, from the first site.
 *
 * A row is drawn from its own text alone. The drift needs one more fact, when the run's
 * drift began, so that a new row carries on where the one before it was: each drifting
 * row keeps that time in `data-t0` and the next reads it from its previous sibling once it
 * is in the page. Rows from history are drawn still.
 */

const ROW = /^🌐 網站 (\d+)\/(\d+) · 搜尋 (\d+)\/(\d+)( · 完成)?(?:\n([^\n]*))?$/;
const STATE = { '✓': 'ok', '✗': 'failed', '…': 'loading' };
/** A row this recent is being watched as it happens (callers that know say so with `live`). */
const LIVE_MS = 5000;
/** Drift speed, CSS px a second: about one site name a second, slow enough to read. */
const DRIFT_SPEED = 110;
/** A run that never sent its last row (aborted) must not drift for ever. */
const DRIFT_MAX_MS = 60_000;
const FADE = { duration: 320, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' };

/** The row's content read back, or null when it is not a research row. */
export function parseResearchSites(content) {
  const match = ROW.exec(typeof content === 'string' ? content : '');
  if (!match) return null;
  const sites = [];
  for (const word of (match[6] || '').split(' ')) {
    const state = STATE[word[0]];
    if (state && word.length > 1) sites.push({ host: word.slice(1), state });
  }
  return {
    settled: Number(match[1]),
    total: Number(match[2]),
    searchesDone: Number(match[3]),
    searches: Number(match[4]),
    done: Boolean(match[5]),
    sites,
  };
}

export function researchSitesCount(view) {
  if (!view.done) {
    return view.total
      ? `🌐 讀網站 ${view.settled}/${view.total} · 搜尋 ${view.searchesDone}/${view.searches}`
      : `🔎 搜尋中 ${view.searchesDone}/${view.searches}`;
  }
  if (!view.total) return `🔎 ${view.searches} 個搜尋，沒有可讀的網站`;
  const missed = view.sites.filter((site) => site.state === 'failed').length;
  return `🌐 讀了 ${view.total - missed} 個網站 · ${view.searches} 個搜尋${missed ? `（${missed} 個沒讀到）` : ''}`;
}

function createdMs(event) {
  const at = event?.createdAt;
  if (typeof at !== 'string') return NaN;
  // SQLite hands back UTC with no zone marker.
  return Date.parse(at.includes('T') ? at : `${at.replace(' ', 'T')}Z`);
}

const isSitesRow = (node) => Boolean(node?.classList?.contains('research-sites'));

/** Once the row is in the page: mark a line that overflows, and move it if the run is watched. */
function settle(row, view, moving, tries = 3) {
  requestAnimationFrame(() => {
    if (!row.isConnected) {
      if (tries) settle(row, view, moving, tries - 1);
      return;
    }
    if (isSitesRow(row.nextElementSibling)) return; // already replaced: it is not drawn
    const windowNode = row.querySelector('.research-sites-window');
    const track = row.querySelector('.research-sites-track');
    const sites = [...track.children];
    if (!sites.length) return;
    const first = sites[0].getBoundingClientRect();
    const overflowing = sites.at(-1).getBoundingClientRect().right - first.left > windowNode.getBoundingClientRect().width + 0.5;
    row.classList.toggle('overflowing', overflowing);
    if (!moving || typeof track.animate !== 'function') return;

    const previous = isSitesRow(row.previousElementSibling) ? row.previousElementSibling : null;
    if (view.done || !overflowing) {
      // Stands still. What is new since the row before fades in (after a drift: the whole line).
      const before = previous && !previous.dataset.t0 ? previous.querySelectorAll('.research-site').length : 0;
      sites.slice(Math.min(before, sites.length)).forEach((site, index) => {
        site.animate(
          [{ opacity: 0, transform: 'translateX(14px)' }, { opacity: 1, transform: 'translateX(0)' }],
          { ...FADE, delay: Math.min(index, 8) * 45, fill: 'backwards' },
        );
      });
      return;
    }
    // Drifts: the sites twice over, moved left by one copy's length for ever. The position is
    // a function of the time since the run's drift began, so this row carries on from the last.
    const t0 = Number(previous?.dataset.t0) || Date.now();
    row.dataset.t0 = String(t0);
    for (const site of sites) {
      const copy = site.cloneNode(true);
      copy.classList.add('copy');
      copy.setAttribute('aria-hidden', 'true');
      track.append(copy);
    }
    const loop = track.children[sites.length].getBoundingClientRect().left - first.left;
    if (!(loop > 0)) return;
    row.classList.add('drifting');
    const drift = track.animate(
      [{ transform: 'translateX(0)' }, { transform: `translateX(${-loop}px)` }],
      { duration: (loop / DRIFT_SPEED) * 1000, iterations: Infinity, easing: 'linear' },
    );
    drift.currentTime = Math.max(0, Date.now() - t0);
    setTimeout(() => {
      drift.cancel();
      row.classList.remove('drifting');
      for (const copy of track.querySelectorAll('.copy')) copy.remove();
    }, Math.max(0, t0 + DRIFT_MAX_MS - Date.now()));
  });
}

/**
 * The node for a research progress row, or null for any other progress row.
 * `live`: the row arrived while the reader was watching (default: by its age).
 */
export function buildResearchSites(event, { live, now = Date.now() } = {}) {
  const view = parseResearchSites(event?.content);
  if (!view) return null;
  const row = document.createElement('div');
  // Not an `.event`: the running-tool clock reads the last .event row as "finished".
  row.className = 'tool-progress research-sites';
  if (view.done) row.dataset.done = '';

  const count = document.createElement('div');
  count.className = 'research-sites-count';
  count.textContent = researchSitesCount(view);
  row.append(count);

  const windowNode = document.createElement('div');
  windowNode.className = 'research-sites-window';
  const track = document.createElement('div');
  track.className = 'research-sites-track';
  for (const site of view.sites) {
    const node = document.createElement('span');
    node.className = `research-site ${site.state}`;
    node.textContent = site.host;
    track.append(node);
  }
  windowNode.append(track);
  if (view.sites.length) row.append(windowNode);

  const age = now - createdMs(event);
  const watching = live ?? (Number.isFinite(age) && age < LIVE_MS);
  const still = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (view.sites.length) settle(row, view, watching && !still);
  return row;
}
