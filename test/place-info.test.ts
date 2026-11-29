import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createPlaceInfoLookup, parseEmbedPlace, placeInfoQuery } from '../src/web/place-info.js';

// 「可以做成把一部分的Google map 資訊卡貼在這裡嗎」 (2026-11-29, the space above a
// selected pin on the full-screen map circled): the card Google's keyless map
// embed shows for a place, read from the data in its page. The pages here are
// Google's own (fetched 2026-11-29), only their data kept.

const page = (name: string) =>
  readFileSync(resolve(__dirname, 'fixtures/google-embed', `${name}.html`), 'utf8');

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
      mapsUrl:
        `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent('新肉多多 台北忠孝店 106臺北市大安區建倫里忠孝東路四段166號3樓')}` +
        '&query_place_id=ChIJXcNpl6OrQjQR9KMlIphYch8',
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
  const answers = (pages: Record<string, string>) => {
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      const q = new URL(url).searchParams.get('q')!;
      asked.push(q);
      const name = pages[q];
      if (name === 'down') return new Response('', { status: 503 });
      return new Response(name ? page(name) : '<html></html>', { status: 200 });
    });
    return { asked, fetchImpl };
  };
  const HOTPOT = {
    name: '新肉多多 台北忠孝店',
    address: '台北市大安區忠孝東路四段',
    near: [25.0414, 121.5506] as [number, number],
  };

  it('asks for the name with its address, once while it is kept', async () => {
    const { asked, fetchImpl } = answers({
      '新肉多多 台北忠孝店 台北市大安區忠孝東路四段': 'hotpot',
    });
    let clock = 0;
    const lookup = createPlaceInfoLookup(fetchImpl, () => clock);
    const [a, b] = await Promise.all([lookup(HOTPOT), lookup(HOTPOT)]);
    expect(a?.rating).toBe(4.9);
    expect(b).toBe(a);
    await lookup(HOTPOT);
    expect(asked).toHaveLength(1);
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
    const { asked, fetchImpl } = answers({
      '中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號': 'several',
      中埔穀倉農創園區: 'barn',
    });
    expect((await createPlaceInfoLookup(fetchImpl)(place))?.name).toBe('中埔穀倉農創園區');
    expect(asked).toEqual(['中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號', '中埔穀倉農創園區']);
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
    const fetchImpl = vi.fn(async () => {
      most = Math.max(most, ++open);
      await new Promise((done) => setTimeout(done, 5));
      open--;
      return new Response(page('hotpot'));
    });
    const lookup = createPlaceInfoLookup(fetchImpl);
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => lookup({ name: `p${i}`, address: 'x', near: null })),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(8);
    expect(most).toBe(3);
  });
});
