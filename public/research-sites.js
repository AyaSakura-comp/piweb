/**
 * research: the sites being read, as one moving line under the tool call.
 *
 * The worker writes research's progress as `tool-progress` rows (src/transport/web.ts,
 * researchSitesText): each row is the whole picture so far,
 *
 *   🌐 網站 9/15 · 搜尋 3/4
 *   ✓walkerplus.com ✓timeout.com …gotokyo.org ✗example.jp
 *
 * and a new one arrives about twice a second while pages load. Only the newest row of a
 * run is shown (app.css hides a row that has another after it), so the line appears to
 * update in place: the sites a row adds come in from the right and push the earlier ones
 * left, which is what tells the reader that many pages are being read at once.
 *
 * A row is drawn from its own text alone. The motion needs one more fact, how many sites
 * the row before it had, and reads that from the previous sibling once the row is in the
 * page. Rows from history are drawn still.
 */

const ROW = /^🌐 網站 (\d+)\/(\d+) · 搜尋 (\d+)\/(\d+)( · 完成)?(?:\n([^\n]*))?$/;
const STATE = { '✓': 'ok', '✗': 'failed', '…': 'loading' };
/** A row this recent is being watched as it happens (callers that know say so with `live`). */
const LIVE_MS = 5000;
/** A run that never sent its last row (aborted) must not pulse for ever. */
const PULSE_MS = 15_000;
const SLIDE = { duration: 420, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' };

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

/** Once the row is in the page: fade the left edge if the line overflows, and move what is new. */
function settle(row, live, tries = 3) {
  requestAnimationFrame(() => {
    if (!row.isConnected) {
      if (tries) settle(row, live, tries - 1);
      return;
    }
    if (isSitesRow(row.nextElementSibling)) return; // already replaced: it is not drawn
    const windowNode = row.querySelector('.research-sites-window');
    const track = row.querySelector('.research-sites-track');
    const sites = [...track.children];
    if (!sites.length) return;
    const frame = windowNode.getBoundingClientRect();
    const width = sites.at(-1).getBoundingClientRect().right - sites[0].getBoundingClientRect().left;
    row.classList.toggle('overflowing', width > frame.width + 0.5);
    if (!live || typeof track.animate !== 'function') return;

    const previous = row.previousElementSibling;
    const before = isSitesRow(previous) ? previous.querySelectorAll('.research-site').length : 0;
    const fresh = sites.slice(Math.min(before, sites.length));
    if (!fresh.length) return;
    if (before) {
      // Where the last site of the row before stood, against where it stands now.
      const last = sites[before - 1].getBoundingClientRect();
      const was = frame.left + Math.min(last.right - sites[0].getBoundingClientRect().left, frame.width);
      const shift = was - last.right;
      if (shift > 1) track.animate([{ transform: `translateX(${shift}px)` }, { transform: 'translateX(0)' }], SLIDE);
    }
    fresh.forEach((site, index) => {
      site.animate(
        [{ opacity: 0, transform: 'translateX(14px)' }, { opacity: 1, transform: 'translateX(0)' }],
        { ...SLIDE, delay: Math.min(index, 8) * 45, fill: 'backwards' },
      );
    });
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
  const moving = watching && !still;
  if (moving && !view.done) {
    row.classList.add('live');
    setTimeout(() => row.classList.remove('live'), PULSE_MS);
  }
  if (view.sites.length) settle(row, moving);
  return row;
}
