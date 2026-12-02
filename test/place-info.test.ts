import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createPlaceInfoLookup,
  nameLikeness,
  parseEmbedPlace,
  parseEmbedResults,
  parsePreviewPlace,
  parseTabelogPage,
  parseTabelogSearch,
  placeInfoQuery,
  prefectureOf,
  sameRestaurant,
  yenRange,
} from '../src/web/place-info.js';

// 「可以做成把一部分的Google map 資訊卡貼在這裡嗎」 (2026-11-29, the space above a
// selected pin on the full-screen map circled): the card Google's keyless map
// embed shows for a place, read from the data in its page. The pages here are
// Google's own (fetched 2026-11-29), only their data kept.

const fixture = (name: string) =>
  readFileSync(resolve(__dirname, 'fixtures/google-embed', `${name}.html`), 'utf8');
/** A search that found a kind of place (コンビニ): six results, the shape of `several`. */
const manyResults = () => {
  const results = Array.from({ length: 6 }, (_, i) => [
    [`${3778121538952674711n + BigInt(i)}`, `${2468650079242700924n + BigInt(i)}`],
    `/g/11many${i}`,
    null,
    [357100000 + i * 1000, 1397750000 + i * 1000],
    ...Array(10).fill(null),
    'gcid:convenience_store',
  ]);
  return `<script>initEmbed(${JSON.stringify([null, null, null, null, null, [null, null, null, [[null, 'コンビニ', null, null, results, 6]]]])});</script>`;
};
const page = (name: string) => (name === 'many' ? manyResults() : fixture(name));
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
      // Not in Japan: nothing from Tabelog.
      tabelog: null,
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

  it('reads the several places a search found, likeliest first; none for one place or a street', () => {
    // Life, 2026-12-02 (「自己顯示不出來」): 伊豆榮 in 上野 is three restaurants to Google.
    expect(parseEmbedResults(page('eel-branches'))).toEqual([
      { cid: '13816667865528678733', point: [35.709671, 139.7726906], kind: 'unagi_restaurant' },
      { cid: '12156716961988907616', point: [35.7148472, 139.771725], kind: 'unagi_restaurant' },
      { cid: '11437707011704374010', point: [35.7093753, 139.771078], kind: 'unagi_restaurant' },
    ]);
    expect(parseEmbedResults(page('several'))).toHaveLength(2);
    // The first one's own embed, by its cid: 本店.
    expect(parseEmbedPlace(page('eel'))).toMatchObject({
      name: '伊豆榮 本店',
      point: [35.709671, 139.7726906],
      category: '鰻魚料理餐廳',
      phone: '+81 3-3831-0954',
    });
    for (const one of ['eel', 'hotpot', 'street']) expect(parseEmbedResults(page(one))).toEqual([]);
    expect(parseEmbedResults('<html>Sorry…</html>')).toEqual([]);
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
      const { hostname, pathname, searchParams } = new URL(url);
      // (Tabelog, asked of a place in Japan, is tested below.)
      if (hostname === 'tabelog.com') return new Response('', { status: 404 });
      if (pathname === '/maps/preview/place') {
        const id = searchParams.get('pb')!.match(/^!1m14!1s(0x[0-9a-f]+:0x[0-9a-f]+)!/)![1];
        askedMore.push(id);
        if (more === 'throws') throw new Error('socket hang up');
        const name = Object.entries(IDS).find(([, v]) => v === id)?.[0];
        if (more === 'down' || !name) return new Response('', { status: 429 });
        return new Response(placeData(name), { status: 200 });
      }
      // A search by `q`, or one place's own embed by its `cid`.
      const q = searchParams.get('q') ?? `cid:${searchParams.get('cid')}`;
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

  it("several results for the name and address: a few are its branches, Google's likeliest taken", async () => {
    // Life, 2026-12-02 (「自己顯示不出來」): 伊豆榮's card never came.
    const eel = answers({
      '伊豆榮 東京都台東区上野': 'eel-branches',
      'cid:13816667865528678733': 'eel',
    });
    const info = await createPlaceInfoLookup(eel.fetchImpl)({
      name: '伊豆榮',
      address: '東京都台東区上野',
      near: [35.7117, 139.7762],
    });
    expect(info).toMatchObject({ name: '伊豆榮 本店', rating: 4.1, category: '鰻魚料理餐廳' });
    expect(eel.asked).toEqual(['伊豆榮 東京都台東区上野', 'cid:13816667865528678733']);
    // More than a few is a kind of place, not one: no card from it.
    const many = answers({ 'コンビニ 東京都台東区上野': 'many' });
    expect(
      await createPlaceInfoLookup(many.fetchImpl)({ name: 'コンビニ', address: '東京都台東区上野', near: null }),
    ).toBeNull();
    expect(many.asked).toEqual(['コンビニ 東京都台東区上野']);
  });

  it('several results, none of which says anything: the name alone, only where the pin is', async () => {
    const place = {
      name: '中埔穀倉農創園區',
      address: '嘉義縣中埔鄉頂山門36號',
      near: [23.447, 120.494] as [number, number],
    };
    const { asked, askedMore, fetchImpl } = answers({
      '中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號': 'several',
      'cid:2468650079242700924': 'street',
      中埔穀倉農創園區: 'barn',
    });
    expect((await createPlaceInfoLookup(fetchImpl)(place))?.name).toBe('中埔穀倉農創園區');
    expect(asked).toEqual([
      '中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號',
      'cid:2468650079242700924',
      '中埔穀倉農創園區',
    ]);
    expect(askedMore).toEqual([IDS.barn]);
    // Pinned 40 km away, it is some other place of that name.
    expect(await createPlaceInfoLookup(fetchImpl)({ ...place, near: [23.8, 120.494] })).toBeNull();
    // With no pin to check it against, the name alone is not asked.
    const unpinned = answers({
      '中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號': 'several',
      'cid:2468650079242700924': 'street',
      中埔穀倉農創園區: 'barn',
    });
    expect(await createPlaceInfoLookup(unpinned.fetchImpl)({ ...place, near: null })).toBeNull();
    expect(unpinned.asked).toHaveLength(2);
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

  it("pins a place where Google puts it: the place, else a few branches' likeliest; the card then asks no more", async () => {
    const { asked, askedMore, fetchImpl } = answers({
      '新肉多多 台北忠孝店 台北市大安區忠孝東路四段': 'hotpot',
      '伊豆榮 東京都台東区上野': 'eel-branches',
      台北市大安區忠孝東路四段: 'street',
      'コンビニ 東京都台東区上野': 'many',
    });
    const lookup = createPlaceInfoLookup(fetchImpl);
    const pins = await Promise.all([
      lookup.locate(HOTPOT),
      lookup.locate({ name: '伊豆榮', address: '東京都台東区上野' }),
      // A street or an area is not a place: the map looks those up itself.
      lookup.locate({ name: '', address: '台北市大安區忠孝東路四段' }),
      lookup.locate({ name: 'コンビニ', address: '東京都台東区上野' }),
      lookup.locate({ name: '查無此處', address: '' }),
    ]);
    expect(pins).toEqual([[25.0413533, 121.5506025], [35.709671, 139.7726906], null, null, null]);
    // The branch's own page is not needed for its pin.
    expect(asked).not.toContain('cid:13816667865528678733');
    expect(askedMore).toEqual([]);
    // The card asks for the page the pin was found on: it is kept.
    await lookup({ ...HOTPOT, near: [25.04135, 121.5506] });
    expect(asked.filter((q) => q.startsWith('新肉多多'))).toHaveLength(1);
    // Google not answering: the map is told so (and looks the place up itself).
    const down = answers({ '新肉多多 台北忠孝店 台北市大安區忠孝東路四段': 'down' });
    await expect(createPlaceInfoLookup(down.fetchImpl).locate(HOTPOT)).rejects.toThrow('503');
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

// 「如果是日本餐廳的話，可以多一些tabelog 的情報在資訊卡」 (2026-12-02): what
// Tabelog's Traditional Chinese pages say of a restaurant in Japan. The pages
// here are Tabelog's own (fetched 2026-12-02), cut down to the parts read; no
// reviewers' names.
const tabelogPage = (name: string) =>
  readFileSync(resolve(__dirname, 'fixtures/tabelog', `${name}.html`), 'utf8');
const YAKINIKU_URL = 'https://tabelog.com/tw/osaka/A2701/A270202/27143533/';
const OSAKA_SHOP: [number, number] = [34.666698, 135.5051149];

describe("Tabelog's part of the card", () => {
  it("reads a restaurant's score, budgets, station, payment and seats from its page", () => {
    expect(parseTabelogPage(tabelogPage('yakiniku'))).toEqual({
      info: {
        url: YAKINIKU_URL,
        name: '新宿燒肉 牛舌之檸檬 大阪本店',
        alias: '新宿焼肉 牛たんの檸檬 大阪本店',
        score: 3.6,
        reviews: 562,
        genre: '牛舌',
        dinner: '¥4,000–4,999',
        lunch: '¥3,000–3,999',
        station: '近鐵日本橋車站 94m',
        holiday: null,
        awards: [],
        access: ['從Osaka Metro難波站步行6分鐘/從黑門市場、日本橋站步行2分鐘', '難波Walk 29號出口前'],
        reservation: '可以預訂',
        // The cards a line takes in brackets stay with it.
        payment: ['可信用卡付款（VISA，Master，JCB，AMEX，Diners）', '不接受電子貨幣', '不接受二維碼支付'],
        seats: '30席',
        smoking: '禁止吸煙',
        titles: [
          '無論是午餐還是晚餐都想去的店',
          '主角是牛舌，配角也是牛舌，牛舌無敵(?)',
          expect.stringMatching(/^【大阪難波・建議提前預約】這就是"厚切"！/),
        ],
      },
      point: [34.666706808003276, 135.50512335712386],
      phone: '+81-6-6964-8265',
    });
  });

  it('reads the day it closes and its awards, the latest of each kind', () => {
    const { info } = parseTabelogPage(tabelogPage('ramen'))!;
    expect(info).toMatchObject({
      name: '麵屋一燈',
      alias: '麺屋一燈',
      score: 3.8,
      genre: '拉麵、沾麵',
      station: '新小岩車站 198m',
      holiday: '星期日',
      payment: ['不接受信用卡付款', '不接受電子貨幣', '不接受二維碼支付'],
    });
    // Eight years of 百名店 and four Bronze awards: the latest of each.
    expect(info.awards).toEqual(['Tabelog 拉麵 TOKYO "百名店" 2026入選店', 'The Tabelog Award 2020 Bronze 獲獎店']);
  });

  it('reads the restaurants a search found; a page that is not one gives nothing', () => {
    const found = parseTabelogSearch(tabelogPage('search-kitaro'));
    expect(found).toHaveLength(11);
    expect(found[4]).toEqual({
      url: 'https://tabelog.com/tw/osaka/A2701/A270202/27140201/',
      name: '壽司爐端 喜多郎壽司 道具屋筋橫丁店',
    });
    expect(parseTabelogSearch('<html></html>')).toEqual([]);
    expect(parseTabelogPage(tabelogPage('search-kitaro'))).toBeNull();
    expect(parseTabelogPage(page('hotpot'))).toBeNull();
  });

  it("finds an address's prefecture, in Japanese, Chinese or Google's English", () => {
    expect(prefectureOf('大阪府大阪市中央区千日前2-5-2')).toBe('osaka');
    expect(prefectureOf('〒150-0041 東京都渋谷区神南1-22-7')).toBe('tokyo');
    expect(prefectureOf('京都市東山区祇園町')).toBe('kyoto');
    expect(prefectureOf('沖繩縣那霸市')).toBe('okinawa');
    expect(prefectureOf('北海道札幌市中央区')).toBe('hokkaido');
    expect(prefectureOf('日本〒542-0074 Osaka, Chuo Ward, Sennichimae')).toBe('osaka');
    expect(prefectureOf('1 Kinkakujicho, Kita Ward, Kyoto, 603-8361日本')).toBe('kyoto');
    expect(prefectureOf('台北市大安區忠孝東路四段')).toBeNull();
  });

  it("writes Tabelog's budgets short", () => {
    expect(yenRange('JPY 4,000 - JPY 4,999')).toBe('¥4,000–4,999');
    expect(yenRange('JPY 1,000～JPY 1,999')).toBe('¥1,000–1,999');
    expect(yenRange('～JPY 999')).toBe('¥999 以下');
    expect(yenRange('JPY 30,000～')).toBe('¥30,000 以上');
    expect(yenRange('-')).toBeNull();
  });

  it('compares names across Japanese and Chinese, the branch left off', () => {
    expect(nameLikeness('寿し炉端 喜多郎寿し', '寿し炉端 喜多郎寿し 道具屋筋横丁店')).toBe(1);
    expect(nameLikeness('寿し炉端 喜多郎寿し', '壽司爐端 喜多郎壽司 道具屋筋橫丁店')).toBeGreaterThan(0.8);
    expect(nameLikeness('新宿燒肉 牛舌的檸檬 大阪本店', '新宿燒肉 牛舌之檸檬 大阪本店')).toBeGreaterThan(0.85);
    expect(nameLikeness('金閣寺', '金閣寺 茶屋')).toBeLessThan(0.7);
    expect(nameLikeness('', '金閣寺')).toBe(0);
  });

  it('is the place on the map by its phone, or by its name where it is', () => {
    const tabelog = parseTabelogPage(tabelogPage('yakiniku'))!;
    const place = (names: string[], phone: string | null, point: [number, number] | null) =>
      sameRestaurant(tabelog, { names, phone, point });
    // The same phone, whatever Google calls it.
    expect(place(['Shinjuku Yakiniku'], '+81 6-6964-8265', OSAKA_SHOP)).toBe(true);
    // The same phone 30 km away: another shop of a chain that shares one.
    expect(place(['Shinjuku Yakiniku'], '+81 6-6964-8265', [34.9, 135.6])).toBe(false);
    // Another phone (a booking line) or none: the name, where it is.
    expect(place(['新宿焼肉 牛たんの檸檬 大阪本店'], '+81 6-0000-0000', OSAKA_SHOP)).toBe(true);
    expect(place(['新宿燒肉 牛舌的檸檬 大阪本店'], null, OSAKA_SHOP)).toBe(true);
    // Another restaurant next door; the same name 2 km away; nowhere to tell.
    expect(place(['寿し炉端 喜多郎寿し'], null, OSAKA_SHOP)).toBe(false);
    expect(place(['新宿焼肉 牛たんの檸檬 大阪本店'], null, [34.684, 135.5051])).toBe(false);
    expect(place(['新宿焼肉 牛たんの檸檬 大阪本店'], null, null)).toBe(false);
  });
});

describe('asking Tabelog', () => {
  const YAKINIKU = {
    name: '新宿焼肉 牛たんの檸檬 大阪本店',
    address: '大阪府大阪市中央区千日前2-5-2',
    near: [34.6661707, 135.5042764] as [number, number],
  };
  const listing = `<div class="list-rst" data-detail-url="${YAKINIKU_URL}" data-rst-id="27143533"><a class="list-rst__rst-name-target cpy-rst-name" href="${YAKINIKU_URL}">新宿燒肉 牛舌之檸檬 大阪本店</a></div>`;
  /** Google: the yakiniku shop's embed (or `google`'s); Tabelog: a search finding it, its page. */
  const answers = ({
    tabelog = 'ok',
    delay = 0,
    google = 'yakiniku',
  }: { tabelog?: 'ok' | 'refuses' | 'refuses once' | 'elsewhere'; delay?: number; google?: string } = {}) => {
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const { hostname, pathname } = new URL(url);
      if (hostname === 'tabelog.com') {
        asked.push(url);
        if (delay) await new Promise((done) => setTimeout(done, delay));
        if (tabelog === 'refuses' || (tabelog === 'refuses once' && asked.length === 1))
          return new Response('', { status: 429 });
        if (pathname.endsWith('/rstLst/')) return new Response(listing);
        const html = tabelogPage('yakiniku');
        if (tabelog !== 'elsewhere') return new Response(html);
        // A shop of that name in Tokyo, with its own phone.
        return new Response(
          html
            .replace('"telephone":"+81-6-6964-8265"', '"telephone":"+81-3-0000-0000"')
            .replace(/"latitude":[\d.]+,"longitude":[\d.]+/, '"latitude":35.69,"longitude":139.7'),
        );
      }
      if (pathname === '/maps/preview/place') return new Response('', { status: 429 });
      return new Response(page(google));
    });
    return { asked, fetchImpl };
  };

  it('a restaurant in Japan: searched by its name in its prefecture, its page read, kept a day', async () => {
    let clock = 0;
    const { asked, fetchImpl } = answers();
    const lookup = createPlaceInfoLookup(fetchImpl, () => clock);
    const info = await lookup(YAKINIKU);
    expect(info?.name).toBe('新宿燒肉 牛舌的檸檬 大阪本店');
    expect(info?.tabelog).toMatchObject({ url: YAKINIKU_URL, score: 3.6, reviews: 562, dinner: '¥4,000–4,999' });
    // A space is a `+`: Tabelog answered some names written with %20 with 429.
    expect(asked).toEqual([
      `https://tabelog.com/tw/osaka/rstLst/?sw=${encodeURIComponent(YAKINIKU.name).replace(/%20/g, '+')}`,
      YAKINIKU_URL,
    ]);
    // Google again after 15 minutes; Tabelog not for a day.
    clock += 16 * 60 * 1000;
    expect((await lookup(YAKINIKU))?.tabelog?.url).toBe(YAKINIKU_URL);
    expect(asked).toHaveLength(2);
    clock += 24 * 60 * 60 * 1000;
    await lookup(YAKINIKU);
    expect(asked).toHaveLength(4);
  });

  it("Tabelog's restaurant somewhere else is not this place", async () => {
    const { asked, fetchImpl } = answers({ tabelog: 'elsewhere' });
    const info = await createPlaceInfoLookup(fetchImpl)(YAKINIKU);
    expect(info?.name).toBe('新宿燒肉 牛舌的檸檬 大阪本店');
    expect(info?.tabelog).toBeNull();
    // The map's name, its page, then Google's name: the same restaurant, not read again.
    expect(asked).toEqual([
      `https://tabelog.com/tw/osaka/rstLst/?${new URLSearchParams({ sw: YAKINIKU.name })}`,
      YAKINIKU_URL,
      `https://tabelog.com/tw/osaka/rstLst/?${new URLSearchParams({ sw: '新宿燒肉 牛舌的檸檬 大阪本店' })}`,
    ]);
  });

  it("the map's name finding other branches: Google's name is searched too", async () => {
    // Life, 2026-12-02: 「伊豆榮」 finds five branches on Tabelog, and the two
    // read were 梅川亭 and another 伊豆榮; Google's 「伊豆榮 本店」 finds 本店 alone.
    const OTHER_URL = 'https://tabelog.com/tw/osaka/A2701/A270202/27999999/';
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const { hostname, pathname, searchParams } = new URL(url);
      if (hostname !== 'tabelog.com') {
        if (pathname === '/maps/preview/place') return new Response('', { status: 429 });
        return new Response(page('yakiniku'));
      }
      asked.push(url);
      if (pathname.endsWith('/rstLst/')) {
        const target = searchParams.get('sw') === YAKINIKU.name ? OTHER_URL : YAKINIKU_URL;
        return new Response(
          `<div class="list-rst" data-detail-url="${target}"><a class="list-rst__rst-name-target cpy-rst-name" href="${target}">新宿燒肉 牛舌之檸檬</a></div>`,
        );
      }
      const html = tabelogPage('yakiniku');
      if (url === YAKINIKU_URL) return new Response(html);
      return new Response(
        html
          .replace('"telephone":"+81-6-6964-8265"', '"telephone":"+81-6-0000-0000"')
          .replace(/"latitude":[\d.]+,"longitude":[\d.]+/, '"latitude":34.70,"longitude":135.50'),
      );
    });
    const info = await createPlaceInfoLookup(fetchImpl)(YAKINIKU);
    expect(info?.tabelog?.url).toBe(YAKINIKU_URL);
    expect(asked).toEqual([
      `https://tabelog.com/tw/osaka/rstLst/?${new URLSearchParams({ sw: YAKINIKU.name })}`,
      OTHER_URL,
      `https://tabelog.com/tw/osaka/rstLst/?${new URLSearchParams({ sw: '新宿燒肉 牛舌的檸檬 大阪本店' })}`,
      YAKINIKU_URL,
    ]);
  });

  it('a place outside Japan, or not a place to eat, has no Tabelog part', async () => {
    const taiwan = answers({ google: 'hotpot' });
    const info = await createPlaceInfoLookup(taiwan.fetchImpl)({
      name: '新肉多多 台北忠孝店',
      address: '台北市大安區忠孝東路四段',
      near: null,
    });
    expect(info?.tabelog).toBeNull();
    expect(taiwan.asked).toEqual([]);
    // A temple in Kyoto: its search went out with Google's (the address is in
    // Japan), but no restaurant's page is read for it.
    const temple = answers();
    const kinds = vi.fn(temple.fetchImpl);
    const lookup = createPlaceInfoLookup(async (url, init) => {
      const response = await kinds(url, init);
      if (new URL(url).hostname === 'tabelog.com') return response;
      return new Response((await response.text()).replace('"日式牛舌餐廳"', '"寺廟"'));
    });
    expect((await lookup(YAKINIKU))?.tabelog).toBeNull();
    expect(temple.asked.filter((url) => url === YAKINIKU_URL)).toEqual([]);
  });

  it('Tabelog refusing now and then: asked once more', async () => {
    const { asked, fetchImpl } = answers({ tabelog: 'refuses once' });
    const info = await createPlaceInfoLookup(fetchImpl, Date.now, { tabelogRetryMs: 1 })(YAKINIKU);
    expect(info?.tabelog?.url).toBe(YAKINIKU_URL);
    expect(asked).toEqual([asked[0], asked[0], YAKINIKU_URL]);
  });

  it('Tabelog refusing: the card comes without it, asked again soon, Tabelog left alone a while', async () => {
    let clock = 0;
    const { asked, fetchImpl } = answers({ tabelog: 'refuses' });
    const lookup = createPlaceInfoLookup(fetchImpl, () => clock, { tabelogRetryMs: 1 });
    const info = await lookup(YAKINIKU);
    expect(info?.name).toBe('新宿燒肉 牛舌的檸檬 大阪本店');
    expect(info?.tabelog).toBeNull();
    // The map's name twice, then Google's: three refusals in a row, and Tabelog is left alone.
    expect(asked).toEqual([
      asked[0],
      asked[0],
      `https://tabelog.com/tw/osaka/rstLst/?${new URLSearchParams({ sw: '新宿燒肉 牛舌的檸檬 大阪本店' })}`,
    ]);
    // The card is kept only 30 s: made again then (Google's embed page is
    // kept, its place data asked again), Tabelog not asked for 5 minutes.
    const googleAsks = (start: string) => fetchImpl.mock.calls.filter(([url]) => url.startsWith(start)).length;
    clock += 31 * 1000;
    await lookup(YAKINIKU);
    expect(googleAsks('https://maps.google.com/')).toBe(1);
    expect(googleAsks('https://www.google.com/maps/preview/place')).toBe(2);
    expect(asked).toHaveLength(3);
    clock += 5 * 60 * 1000;
    await lookup(YAKINIKU);
    expect(asked.length).toBeGreaterThan(3);
  });

  it('a slow Tabelog: the card comes without it, and the next ask has it', async () => {
    let clock = 0;
    const { asked, fetchImpl } = answers({ delay: 60 });
    const lookup = createPlaceInfoLookup(fetchImpl, () => clock, { tabelogWaitMs: 10 });
    expect((await lookup(YAKINIKU))?.tabelog).toBeNull();
    await new Promise((done) => setTimeout(done, 300));
    clock += 31 * 1000;
    expect((await lookup(YAKINIKU))?.tabelog?.url).toBe(YAKINIKU_URL);
    expect(asked).toHaveLength(2);
  });
});
