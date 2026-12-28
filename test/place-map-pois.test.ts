import { describe, expect, it } from 'vitest';
import {
  AIRPORT_HARVEST_LAYER_ID,
  POI_HARVEST_LAYER_ID,
  POI_PALETTE,
  classifyPoi,
  computeAdaptiveThresholds,
  deduplicatePois,
  ensurePoiHarvesterLayers,
  pickPoiDisplayName,
  poiLookupQuery,
  selectAdaptivePois,
} from '../public/place-map-pois.js';

function makeCandidate(
  overrides: Partial<{
    id: string;
    lat: number;
    lon: number;
    x: number;
    y: number;
    tier: number;
    group: string;
    icon: string;
    kindLabel: string;
    displayName: string;
    rawName: string;
    label: string;
    score: number;
    dedupeMeters: number;
    minZoomHard: number;
  }> = {},
) {
  const displayName = overrides.displayName ?? '測試地點';
  return {
    id: overrides.id ?? `${overrides.group ?? 'food'}:${displayName}:${overrides.x ?? 100},${overrides.y ?? 100}`,
    lat: overrides.lat ?? 35.4525,
    lon: overrides.lon ?? 139.391,
    x: overrides.x ?? 180,
    y: overrides.y ?? 300,
    tier: overrides.tier ?? 4,
    group: overrides.group ?? 'food',
    icon: overrides.icon ?? 'restaurant',
    kindLabel: overrides.kindLabel ?? '餐廳',
    displayName,
    rawName: overrides.rawName ?? displayName,
    label: overrides.label ?? displayName,
    score: overrides.score ?? 85,
    dedupeMeters: overrides.dedupeMeters ?? 45,
    minZoomHard: overrides.minZoomHard ?? 14.0,
  };
}

describe('place-map-pois: classification & importance taxonomy', () => {
  it('classifies key human-importance categories into tiers 1 through 5', () => {
    expect(classifyPoi({ name: '成田国際空港', iata: 'NRT', class: 'international' }, 'aerodrome_label')).toMatchObject({
      tier: 1,
      group: 'transit',
      icon: 'airport',
      kindLabel: '機場',
    });
    expect(classifyPoi({ class: 'railway', subclass: 'station', name: '海老名', 'name:zh-Hant': '海老名站' })).toMatchObject({
      tier: 1,
      group: 'transit',
      icon: 'rail',
      displayName: '海老名站',
    });
    expect(classifyPoi({ class: 'museum', subclass: 'museum', name: 'ロマンスカーミュージアム', 'name:zh-Hant': '浪漫特快博物館' })).toMatchObject({
      tier: 2,
      group: 'landmark',
      icon: 'museum',
    });
    expect(classifyPoi({ class: 'shop', subclass: 'mall', name: 'ららぽーと海老名' })).toMatchObject({
      tier: 2,
      group: 'shop',
      icon: 'mall',
    });
    expect(classifyPoi({ class: 'lodging', subclass: 'hotel', name: 'レンブラントホテル海老名' })).toMatchObject({
      tier: 3,
      group: 'lodging',
      icon: 'hotel',
    });
    expect(classifyPoi({ class: 'place_of_worship', subclass: 'shinto', name: '明治神宮' })).toMatchObject({
      tier: 3,
      group: 'landmark',
      icon: 'worship',
      kindLabel: '神社',
    });
    expect(classifyPoi({ class: 'restaurant', subclass: 'restaurant', name: '麺や食堂' })).toMatchObject({
      tier: 4,
      group: 'food',
      icon: 'restaurant',
    });
    expect(classifyPoi({ class: 'cafe', subclass: 'cafe', name: 'スターバックス' })).toMatchObject({
      tier: 4,
      group: 'food',
      icon: 'cafe',
    });
    expect(classifyPoi({ class: 'shop', subclass: 'convenience', name: 'セブン-イレブン' })).toMatchObject({
      tier: 4,
      group: 'shop',
      icon: 'market',
    });
    expect(classifyPoi({ class: 'bar', subclass: 'bar', name: 'Bar High Five' })).toMatchObject({
      tier: 5,
      group: 'food',
      icon: 'bar',
    });
  });

  it('rejects micro-noise features and unnamed items', () => {
    const noise = [
      { class: 'parking', subclass: 'parking', name: 'タイムズ' },
      { class: 'bus', subclass: 'bus_stop', name: '海老名駅東口' },
      { class: 'bollard', subclass: 'bollard', name: '柵' },
      { class: 'toilets', subclass: 'toilets', name: '公衆トイレ' },
      { class: 'atm', subclass: 'atm', name: 'セブン銀行ATM' },
      { class: 'office', subclass: 'company', name: '株式会社サンプル' },
      { class: 'art_gallery', subclass: 'artwork', name: '奉献酒樽' },
      { class: 'information', subclass: 'board', name: '案内板' },
      { class: 'restaurant', subclass: 'restaurant' },
    ];
    for (const props of noise) expect(classifyPoi(props)).toBeNull();
  });

  it('prefers Traditional Chinese (name:zh-Hant) over local name, and avoids Simplified name:zh', () => {
    expect(pickPoiDisplayName({ name: '東山', 'name:zh': '东山' })).toBe('東山');
    expect(pickPoiDisplayName({ name: 'ロマンスカーミュージアム', 'name:zh-Hant': '浪漫特快博物館' })).toBe('浪漫特快博物館');
    expect(pickPoiDisplayName({ name: '三条', 'name:zh-Hant': '三條站 (京都府)' })).toBe('三條站');
  });

  it('ranks multilingual landmarks higher than un-translated minor items in the same tier', () => {
    const famous = classifyPoi({ class: 'attraction', subclass: 'attraction', name: '思い出横丁', 'name:en': 'Omoide Yokocho', 'name:zh-Hant': '思出橫丁', rank: 20 })!;
    const minor = classifyPoi({ class: 'attraction', subclass: 'attraction', name: '小さな記念碑', rank: 4 })!;
    expect(famous.score).toBeGreaterThan(minor.score);
  });
});

describe('place-map-pois: deduplication & adaptive density gating', () => {
  it('merges multi-line same-name stations within ~260m while keeping distinct stations', () => {
    const deduped = deduplicatePois([
      makeCandidate({ id: 'jr', tier: 1, group: 'transit', icon: 'rail', displayName: '海老名', lat: 35.4525, lon: 139.3905, score: 170, dedupeMeters: 260 }),
      makeCandidate({ id: 'odakyu', tier: 1, group: 'transit', icon: 'rail', displayName: '海老名站', lat: 35.4529, lon: 139.3912, score: 190, dedupeMeters: 260 }),
      makeCandidate({ id: 'sotetsu', tier: 1, group: 'transit', icon: 'rail', displayName: '海老名', lat: 35.4523, lon: 139.3917, score: 165, dedupeMeters: 260 }),
      makeCandidate({ id: 'atsugi', tier: 1, group: 'transit', icon: 'rail', displayName: '厚木', lat: 35.4435, lon: 139.3782, score: 160, dedupeMeters: 260 }),
    ]);
    expect(deduped.map((p) => p.id)).toEqual(['odakyu', 'atsugi']);
  });

  it('shows only transit (Tier 1) when zoomed out below z14', () => {
    const candidates = [
      makeCandidate({ id: 'st', tier: 1, group: 'transit', icon: 'rail', displayName: '新宿', x: 180, y: 260, minZoomHard: 11.5 }),
      makeCandidate({ id: 'mu', tier: 2, group: 'landmark', icon: 'museum', displayName: '博物館', x: 220, y: 340 }),
      makeCandidate({ id: 'ho', tier: 3, group: 'lodging', icon: 'hotel', displayName: '飯店', x: 160, y: 420 }),
      makeCandidate({ id: 're', tier: 4, group: 'food', icon: 'restaurant', displayName: '拉麵店', x: 240, y: 500 }),
    ];
    const atZ12 = selectAdaptivePois(candidates, { zoom: 12.5, width: 390, height: 844 });
    expect(atZ12.selected.map((p) => p.id)).toEqual(['st']);
    expect(atZ12.stats.maxTier).toBe(1);

    const atZ13 = selectAdaptivePois(candidates, { zoom: 13.8, width: 390, height: 844 });
    expect(atZ13.selected.map((p) => p.id)).toEqual(['st']);
  });

  it('adapts tier thresholds to local POI density (sparse unlocks dining earlier than dense urban)', () => {
    const sparsePolicy = computeAdaptiveThresholds(15.0, 35); // Hakone / Minxiong density
    const densePolicy = computeAdaptiveThresholds(15.0, 900); // Shinjuku / Taipei density
    expect(sparsePolicy.maxTier).toBeGreaterThanOrEqual(4); // dining visible at z15 in sparse area
    expect(densePolicy.maxTier).toBeLessThanOrEqual(2); // held back to transit/landmarks in hyper-dense area

    // Zooming deeper in hyper-dense area unlocks dining cleanly.
    const denseZoomedIn = computeAdaptiveThresholds(16.1, 900);
    expect(denseZoomedIn.maxTier).toBeGreaterThanOrEqual(4);
  });

  it('never overlaps selected POIs or covers protected reply pins, and uses left/right placement', () => {
    // Two closely spaced POIs at the same y: one placed right-labeled, one left-labeled!
    const pair = [
      makeCandidate({ id: 'right-one', tier: 1, group: 'transit', icon: 'rail', displayName: '海老名', x: 205, y: 300, score: 180, minZoomHard: 11.5 }),
      makeCandidate({ id: 'left-one', tier: 2, group: 'landmark', icon: 'museum', displayName: '博物館', x: 170, y: 300, score: 140 }),
    ];
    const resPair = selectAdaptivePois(pair, { zoom: 15.5, width: 390, height: 844 });
    expect(resPair.selected).toHaveLength(2);
    expect(resPair.selected[0].anchor).toBe('left'); // label to right of icon
    expect(resPair.selected[1].anchor).toBe('right'); // label to left of icon

    // Dense grid of 60 restaurants + 1 protected reply pin at (195, 320):
    const grid = [];
    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 6; c++) {
        grid.push(
          makeCandidate({
            id: `r-${r}-${c}`,
            tier: 4,
            group: 'food',
            icon: 'restaurant',
            displayName: `餐廳${r}_${c}`,
            lat: 35.45 + r * 0.0005,
            lon: 139.39 + c * 0.0005,
            x: 40 + c * 58,
            y: 100 + r * 54,
            score: 80 + (r + c),
          }),
        );
      }
    }
    const protectedPin = { x1: 175, y1: 276, x2: 215, y2: 328 };
    const res = selectAdaptivePois(grid, {
      zoom: 16.5,
      width: 390,
      height: 844,
      protectedBoxes: [protectedPin],
    });
    expect(res.selected.length).toBeGreaterThan(6);
    expect(res.selected.length).toBeLessThanOrEqual(res.stats.budget);

    const overlaps = (a: { x1: number; y1: number; x2: number; y2: number }, b: { x1: number; y1: number; x2: number; y2: number }) =>
      a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;

    for (let i = 0; i < res.selected.length; i++) {
      expect(overlaps(res.selected[i].box, protectedPin)).toBe(false);
      for (let j = i + 1; j < res.selected.length; j++) {
        expect(overlaps(res.selected[i].box, res.selected[j].box)).toBe(false);
      }
    }
  });

  it('appends 駅 for Japanese rail stations in Google place-info queries without altering Taiwan/English names', () => {
    expect(poiLookupQuery({ rawName: '海老名', displayName: '海老名', icon: 'rail', lat: 35.452, lon: 139.391 }, '海老名市')).toEqual({
      name: '海老名駅',
      address: '海老名市',
      point: [35.452, 139.391],
    });
    expect(poiLookupQuery({ rawName: '台北車站', displayName: '台北車站', icon: 'rail', lat: 25.047, lon: 121.517 }, '台北市')).toEqual({
      name: '台北車站',
      address: '台北市',
      point: [25.047, 121.517],
    });
    expect(poiLookupQuery({ rawName: '麺や食堂', displayName: '麺や食堂', icon: 'restaurant', lat: 35.451, lon: 139.391 }, '海老名市')).toEqual({
      name: '麺や食堂',
      address: '海老名市',
      point: [35.451, 139.391],
    });
  });

  it('adds harvester layers only when style has an openmaptiles source', () => {
    const mockStyle = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background' }] };
    ensurePoiHarvesterLayers(mockStyle);
    expect(mockStyle.layers).toHaveLength(1);

    const realStyle = { version: 8, sources: { openmaptiles: { type: 'vector' } }, layers: [{ id: 'bg', type: 'background' }] };
    ensurePoiHarvesterLayers(realStyle);
    expect(realStyle.layers.map((l) => l.id)).toContain(POI_HARVEST_LAYER_ID);
    expect(realStyle.layers.map((l) => l.id)).toContain(AIRPORT_HARVEST_LAYER_ID);
    // Idempotent on second call:
    ensurePoiHarvesterLayers(realStyle);
    expect(realStyle.layers.filter((l) => l.id === POI_HARVEST_LAYER_ID)).toHaveLength(1);
  });

  it('defines theme-harmonised dark and light palettes with distinct category colours and matching halos', () => {
    const groups = ['transit', 'landmark', 'lodging', 'food', 'shop', 'park', 'medical', 'civic'] as const;
    expect(POI_PALETTE.dark.halo).toBe('#1e1f22');
    expect(POI_PALETTE.light.halo).toBe('#f9f8f4');
    for (const theme of ['dark', 'light'] as const) {
      const p = POI_PALETTE[theme];
      expect(p.glyph).toBeTruthy();
      const bgs = new Set(groups.map((g) => p[g].bg));
      const texts = new Set(groups.map((g) => p[g].text));
      expect(bgs.size).toBe(groups.length);
      expect(texts.size).toBe(groups.length);
    }
  });
});
