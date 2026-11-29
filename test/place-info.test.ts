import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createPlaceInfoLookup,
  parseEmbedPlace,
  parsePreviewPlace,
  placeInfoQuery,
} from '../src/web/place-info.js';

// 「可以做成把一部分的Google map 資訊卡貼在這裡嗎」 (2026-11-29, the space above a
// selected pin on the full-screen map circled): the card Google's keyless map
// embed shows for a place, read from the data in its page. The pages here are
// Google's own (fetched 2026-11-29), only their data kept.

const page = (name: string) =>
  readFileSync(resolve(__dirname, 'fixtures/google-embed', `${name}.html`), 'utf8');
// 「點開資訊可不可以多一點」 (2026-11-29): the place data Google Maps' own page
// loads for a place, by its id (/maps/preview/place), fetched 2026-11-29 and
// cut down to the fields read; reviewers' names and pictures left out.
const placeData = (name: string) =>
  readFileSync(resolve(__dirname, 'fixtures/google-preview', `${name}.txt`), 'utf8');
const IDS = {
  hotpot: '0x3442aba39769c35d:0x1f7258982225a3f4',
  dumplings: '0x3442a9821392326d:0x93faef9e2359365c',
  barn: '0x346e9585b786bd97:0x2242682ae800487c',
  sight: '0x346e7661777b896d:0xf2656ec0c86f579c',
};
const PHOTO = /^https:\/\/lh3\.googleusercontent\.com\/grass-cs\/[\w-]+$/;

describe("Google's card for a place", () => {
  it('reads the rating, kind, hours, phone and website a place has', () => {
    expect(parseEmbedPlace(page('hotpot'))).toEqual({
      name: '新肉多多 台北忠孝店',
      address: '106臺北市大安區建倫里忠孝東路四段166號3樓',
      point: [25.0413533, 121.5506025],
      rating: 4.9,
      reviews: 732,
      reviewsUrl: expect.stringMatching(
        /^https:\/\/search\.google\.com\/local\/reviews\?placeid=ChIJXcNpl6OrQjQR9KMlIphYch8&/,
      ),
      category: '火鍋餐廳',
      phone: '02 2775 5580',
      website: {
        url: 'https://www.facebook.com/media/set/?set=a.122152322678970858&type=3',
        label: 'facebook.com',
      },
      status: {
        text: '已打烊 · 開始營業時間：11:00',
        spans: [{ start: 0, end: 3, light: '#b3261e', dark: '#f2b8b5' }],
      },
      today: ['11:00–15:30', '17:00–00:00'],
      // The week from today, today marked.
      week: [
        { day: '星期日', hours: ['11:00–15:30', '17:00–00:00'], today: true },
        { day: '星期一', hours: ['12:00–15:30', '17:30–00:00'], today: false },
        { day: '星期二', hours: ['12:00–15:30', '17:30–00:00'], today: false },
        { day: '星期三', hours: ['12:00–15:30', '17:30–00:00'], today: false },
        { day: '星期四', hours: ['12:00–15:30', '17:30–00:00'], today: false },
        { day: '星期五', hours: ['12:00–15:30', '17:30–00:00'], today: false },
        { day: '星期六', hours: ['11:00–15:30', '17:00–00:00'], today: false },
      ],
      mapsUrl:
        `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent('新肉多多 台北忠孝店 106臺北市大安區建倫里忠孝東路四段166號3樓')}` +
        '&query_place_id=ChIJXcNpl6OrQjQR9KMlIphYch8',
      // The embed alone has no more: that comes from the place data.
      summary: null,
      about: null,
      photos: [],
      quotes: [],
      mentions: [],
    });
  });

  it('reads a place whose website comes before its kind, its count with a thousands comma', () => {
    const info = parseEmbedPlace(page('dumplings'))!;
    expect(info).toMatchObject({
      name: '鼎泰豐 信義店',
      rating: 4.4,
      reviews: 13246,
      category: '外賣自取餐廳',
      website: { url: 'https://www.dintaifung.com.tw/', label: 'dintaifung.com.tw' },
      status: {
        text: '即將開始營業 · 10:30',
        spans: [{ start: 0, end: 6, light: '#9f6108', dark: '#ffbb29' }],
      },
      today: ['10:30–20:30'],
    });
    // An address of two lines (postcode and township, then village and number) is read whole.
    expect(parseEmbedPlace(page('barn'))).toMatchObject({
      name: '中埔穀倉農創園區',
      category: '旅遊景點',
      status: {
        text: '營業中 · 打烊時間：18:00',
        spans: [{ start: 0, end: 3, light: '#2b7f3f', dark: '#6dd58c' }],
      },
    });
  });

  it('reads the photos, what it is, lines from reviews and what they mention from the place data', () => {
    const sight = parsePreviewPlace(placeData('sight'), IDS.sight)!;
    expect(sight).toEqual({
      summary: '歷史悠久的前荷蘭殖民堡壘',
      about: '荷蘭殖民者於 17 世紀建造的軍事要塞，其歷史廣為流傳。',
      photos: [
        expect.stringMatching(PHOTO),
        expect.stringMatching(PHOTO),
        expect.stringMatching(PHOTO),
      ],
      // Google's quotation marks taken off; no names.
      quotes: [
        '門票很便宜～推薦古蹟必買伴手禮：成功啤酒、成功洋芋片、致勝點心麵、天后碗豆酥',
        '很有歷史意義 建築風格和台灣歷史 來台南必看之一 周邊還有各式各樣小吃很棒喔！',
        '雖整修，文昌閣等文物及螢幕展示介紹，有展售商品具創意特色，很值得到參觀停留',
      ],
      mentions: [
        { text: '歷史古蹟', count: 170 },
        { text: '魁星', count: 152 },
        { text: '鄭成功', count: 152 },
        { text: '安平古堡', count: 103 },
        { text: '文昌', count: 60 },
      ],
    });
    // Three different photos, the card's own first; never a Street View panorama.
    expect(new Set(sight.photos).size).toBe(3);
    expect(sight.photos[0]).toContain('AABkmLft5BWzvANA5');
    // A restaurant has no description; its photos and reviews still come.
    const dumplings = parsePreviewPlace(placeData('dumplings'), IDS.dumplings)!;
    expect(dumplings).toMatchObject({ summary: null, about: null });
    expect(dumplings.photos).toHaveLength(3);
    expect(dumplings.photos.join()).not.toContain('AABkmLdvPf9wkK7q9'); // its Street View
    expect(dumplings.quotes[0]).toBe('建議點：小籠包、排骨蛋炒飯、鮮魚蒸餃、蝦肉煎餃、原盅雞湯。');
    expect(dumplings.mentions[0]).toEqual({ text: '小籠包', count: 1565 });
  });

  it('takes nothing from place data that is not the place asked for, or not data', () => {
    expect(parsePreviewPlace(placeData('sight'), IDS.dumplings)).toBeNull();
    expect(parsePreviewPlace('<html>Sorry…</html>', IDS.sight)).toBeNull();
    expect(parsePreviewPlace(")]}'\n[1,2]", IDS.sight)).toBeNull();
    // A photo somewhere other than Google's photo host is left out.
    const data = JSON.parse(placeData('sight').slice(5));
    data[6][72][0][0][6][0] = 'https://example.com/a=w100-h100';
    data[6][51] = null;
    data[6][37] = null;
    expect(parsePreviewPlace(JSON.stringify(data), IDS.sight)!.photos).toHaveLength(1);
  });

  it('finds no place in a page of several results, and nothing to say of a street', () => {
    expect(parseEmbedPlace(page('several'))).toBeNull();
    expect(parseEmbedPlace(page('street'))).toMatchObject({
      name: '臺北市忠孝東路四段',
      rating: null,
      category: null,
      phone: null,
      status: null,
      website: null,
    });
    expect(parseEmbedPlace('<html>Sorry…</html>')).toBeNull();
    expect(parseEmbedPlace('initEmbed([1, "unterminated')).toBeNull();
  });

  it('reads the query: a name or an address, and the pin when there is one', () => {
    const q = (s: string) => placeInfoQuery(new URLSearchParams(s));
    expect(q('name=A&address=B&near=25.04,121.55')).toEqual({
      name: 'A',
      address: 'B',
      near: [25.04, 121.55],
    });
    expect(q('address=B&near=999,1')).toEqual({ name: '', address: 'B', near: null });
    expect(q('name=%20&address=')).toBeNull();
  });
});

describe('asking Google', () => {
  /** Google: embed pages by query, place data by id (`more` = 'down' for none). */
  const answers = (pages: Record<string, string>, more: 'ok' | 'down' | 'throws' = 'ok') => {
    const asked: string[] = [];
    const askedMore: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/maps/preview/place') {
        const id = searchParams.get('pb')!.match(/^!1m14!1s(0x[0-9a-f]+:0x[0-9a-f]+)!/)![1];
        askedMore.push(id);
        if (more === 'throws') throw new Error('socket hang up');
        const name = Object.entries(IDS).find(([, v]) => v === id)?.[0];
        if (more === 'down' || !name) return new Response('', { status: 429 });
        return new Response(placeData(name), { status: 200 });
      }
      const q = searchParams.get('q')!;
      asked.push(q);
      const name = pages[q];
      if (name === 'down') return new Response('', { status: 503 });
      return new Response(name ? page(name) : '<html></html>', { status: 200 });
    });
    return { asked, askedMore, fetchImpl };
  };
  const HOTPOT = {
    name: '新肉多多 台北忠孝店',
    address: '台北市大安區忠孝東路四段',
    near: [25.0414, 121.5506] as [number, number],
  };

  it('asks for the name with its address, once while it is kept', async () => {
    const { asked, askedMore, fetchImpl } = answers({
      '新肉多多 台北忠孝店 台北市大安區忠孝東路四段': 'hotpot',
    });
    let clock = 0;
    const lookup = createPlaceInfoLookup(fetchImpl, () => clock);
    const [a, b] = await Promise.all([lookup(HOTPOT), lookup(HOTPOT)]);
    expect(a?.rating).toBe(4.9);
    expect(b).toBe(a);
    // Then the place data for the place the embed found, by its id.
    expect(askedMore).toEqual([IDS.hotpot]);
    expect(a).toMatchObject({
      summary: null,
      photos: [
        expect.stringMatching(PHOTO),
        expect.stringMatching(PHOTO),
        expect.stringMatching(PHOTO),
      ],
      quotes: [
        expect.stringMatching(/^晉升全家最愛的火鍋店/),
        expect.any(String),
        expect.any(String),
      ],
      mentions: expect.arrayContaining([{ text: '蛋糕', count: 24 }]),
    });
    await lookup(HOTPOT);
    expect(asked).toHaveLength(1);
    expect(askedMore).toHaveLength(1);
    // Hours go stale ("open now"): asked again after 15 minutes.
    clock += 16 * 60 * 1000;
    await lookup(HOTPOT);
    expect(asked).toHaveLength(2);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: 'follow' });
  });

  it('several results for the name and address: the name alone, only where the pin is', async () => {
    const place = {
      name: '中埔穀倉農創園區',
      address: '嘉義縣中埔鄉頂山門36號',
      near: [23.447, 120.494] as [number, number],
    };
    const { asked, askedMore, fetchImpl } = answers({
      '中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號': 'several',
      中埔穀倉農創園區: 'barn',
    });
    expect((await createPlaceInfoLookup(fetchImpl)(place))?.name).toBe('中埔穀倉農創園區');
    expect(asked).toEqual(['中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號', '中埔穀倉農創園區']);
    expect(askedMore).toEqual([IDS.barn]);
    // Pinned 40 km away, it is some other place of that name.
    expect(await createPlaceInfoLookup(fetchImpl)({ ...place, near: [23.8, 120.494] })).toBeNull();
    // With no pin to check it against, the name alone is not asked.
    const unpinned = answers({
      '中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號': 'several',
      中埔穀倉農創園區: 'barn',
    });
    expect(await createPlaceInfoLookup(unpinned.fetchImpl)({ ...place, near: null })).toBeNull();
    expect(unpinned.asked).toHaveLength(1);
  });

  it('the place data not answering leaves the card as the embed has it', async () => {
    for (const more of ['down', 'throws'] as const) {
      const { askedMore, fetchImpl } = answers(
        { '新肉多多 台北忠孝店 台北市大安區忠孝東路四段': 'hotpot' },
        more,
      );
      const info = await createPlaceInfoLookup(fetchImpl)(HOTPOT);
      expect(askedMore).toEqual([IDS.hotpot]);
      expect(info).toEqual(parseEmbedPlace(page('hotpot')));
    }
  });

  it('a street is nothing to show; Google not answering is an error, not kept', async () => {
    const street = answers({ 台北市大安區忠孝東路四段: 'street' });
    expect(
      await createPlaceInfoLookup(street.fetchImpl)({
        name: '',
        address: '台北市大安區忠孝東路四段',
        near: null,
      }),
    ).toBeNull();
    const down = answers({ '新肉多多 台北忠孝店 台北市大安區忠孝東路四段': 'down' });
    const lookup = createPlaceInfoLookup(down.fetchImpl);
    await expect(lookup(HOTPOT)).rejects.toThrow('503');
    await expect(lookup(HOTPOT)).rejects.toThrow('503');
    expect(down.asked).toHaveLength(2);
  });

  it('sends at most three requests at once', async () => {
    let open = 0;
    let most = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      most = Math.max(most, ++open);
      await new Promise((done) => setTimeout(done, 5));
      open--;
      return new Response(url.includes('/preview/place') ? placeData('hotpot') : page('hotpot'));
    });
    const lookup = createPlaceInfoLookup(fetchImpl);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => lookup({ name: `p${i}`, address: 'x', near: null })),
    );
    // Eight embeds and eight places' data, never more than three at once.
    expect(fetchImpl).toHaveBeenCalledTimes(16);
    expect(most).toBe(3);
  });
});
