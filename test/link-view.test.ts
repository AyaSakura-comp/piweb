import { describe, expect, it } from 'vitest';
import {
  createLinkViewer,
  decodePage,
  fetchPublicPage,
  FOLLOW_PREFIX,
  isPublicAddress,
  isRefused,
  letsOthersFrame,
  linkViewUrl,
  pageFacts,
  stillPage,
  textWithoutScripts,
  viewOf,
  type FetchedPage,
} from '../src/web/link-view.js';

// 「每次點開連接都不知道怎麼返回piweb」 (2026-11-30): a link opens in piweb's own
// viewer. The web tier says whether the site lets a frame show it, else gives
// its page without scripts, else only the browser can show it; and it only ever
// asks the public internet.

const ARTICLE = `<!doctype html><html lang="zh-TW"><head>
<meta charset="utf-8">
<title>花蓮新開的咖啡店 &amp; 甜點</title>
<meta property="og:title" content="花蓮新開的咖啡店 &amp; 甜點 | 範例日報">
<meta property="og:site_name" content="範例日報">
<meta name="description" content="在美崙的一間小店，賣手沖和檸檬塔。">
<meta property="og:image" content="/images/cafe.jpg">
<meta http-equiv="refresh" content="30">
<base href="https://news.example/stories/">
<link rel="stylesheet" href="/site.css" crossorigin integrity="sha384-abc">
<link rel="preload" as="script" href="/app.js">
<script>window.tracker = 1</script>
<script src="/app.js"></script>
</head><body>
<h1>花蓮新開的咖啡店</h1>
<p>${'這家店在美崙，週末早上人不少，手沖一杯一百五十元。'.repeat(8)}</p>
<img class="lazyload" src="/img/imageholder.jpg" data-src="/img/cafe-1.jpg" alt="店門口">
<img src="data:image/gif;base64,R0lGOD" data-original="https://cdn.example/cafe-2.jpg" data-srcset="https://cdn.example/cafe-2@2x.jpg 2x" alt="">
<img src="/img/real.jpg" data-src="/img/other.jpg" alt="kept">
<p><a href="/stories/next">下一篇</a> <a href="#comments">留言</a> <a href="mailto:news@example.com">來信</a>
<a href="javascript:alert(1)" target="_top">壞連結</a> <a href="https://elsewhere.example/a?b=1&amp;c=2" target="_blank">別的網站</a></p>
<iframe src="https://ads.example/frame"></iframe><embed src="x.swf"><object data="y"></object>
<p id="comments">留言區</p>
</body></html>`;

const page = (overrides: Partial<FetchedPage> = {}): FetchedPage => ({
  url: 'https://news.example/stories/cafe',
  status: 200,
  headers: { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'SAMEORIGIN' },
  body: ARTICLE,
  ...overrides,
});

describe('addresses: only the public internet', () => {
  it('refuses the box, its network, Tailscale and loopback', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.5',
      '192.168.1.10',
      '100.101.102.103', // Tailscale
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      '::',
      'fd7a:115c:a1e0::1', // Tailscale IPv6
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:192.168.0.1',
      '2002:c0a8:0101::1',
      'not an address',
    ]) {
      expect(isPublicAddress(address), address).toBe(false);
    }
  });

  it('lets the public internet through, IPv4-mapped too', () => {
    for (const address of [
      '219.85.79.131',
      '104.18.23.73',
      '2606:4700::6812:1749',
      '::ffff:8.8.8.8',
    ]) {
      expect(isPublicAddress(address), address).toBe(true);
    }
  });

  it('refuses other schemes, ports, logins and names that resolve to the box, before asking anyone', async () => {
    for (const url of [
      'ftp://example.com/',
      'http://example.com:8080/',
      'https://user:secret@example.com/',
      'http://127.0.0.1/',
      'http://[::1]/',
      'http://localhost/',
    ]) {
      const error = await fetchPublicPage(url).then(
        () => null,
        (e: unknown) => e,
      );
      expect(isRefused(error), url).toBe(true);
    }
  });
});

describe('whether a site lets a frame show it', () => {
  it('reads X-Frame-Options and CSP frame-ancestors, CSP first', () => {
    expect(letsOthersFrame({})).toBe(true);
    expect(letsOthersFrame({ 'x-frame-options': 'DENY' })).toBe(false);
    expect(letsOthersFrame({ 'x-frame-options': 'sameorigin' })).toBe(false);
    expect(letsOthersFrame({ 'x-frame-options': 'ALLOW-FROM https://a.example' })).toBe(false);
    expect(
      letsOthersFrame({ 'content-security-policy': "default-src 'self'; frame-ancestors 'self'" }),
    ).toBe(false);
    expect(letsOthersFrame({ 'content-security-policy': "frame-ancestors 'none'" })).toBe(false);
    expect(letsOthersFrame({ 'content-security-policy': 'frame-ancestors *' })).toBe(true);
    // CSP decides over X-Frame-Options when it says.
    expect(
      letsOthersFrame({
        'content-security-policy': 'frame-ancestors https:',
        'x-frame-options': 'DENY',
      }),
    ).toBe(true);
    // Two policies: both must allow.
    expect(
      letsOthersFrame({ 'content-security-policy': "frame-ancestors *, frame-ancestors 'self'" }),
    ).toBe(false);
    // A policy without frame-ancestors says nothing of frames.
    expect(
      letsOthersFrame({
        'content-security-policy': "script-src 'self'",
        'x-frame-options': 'DENY',
      }),
    ).toBe(false);
  });
});

describe('what the viewer does with a link', () => {
  it('a site that lets a frame show it: the site itself, with its title', () => {
    const view = viewOf(page({ headers: { 'content-type': 'text/html' } }));
    expect(view).toMatchObject({
      mode: 'frame',
      url: 'https://news.example/stories/cafe',
      site: '範例日報',
      title: '花蓮新開的咖啡店 & 甜點 | 範例日報',
      description: '在美崙的一間小店，賣手沖和檸檬塔。',
      image: 'https://news.example/images/cafe.jpg',
      html: null,
    });
  });

  it('a site that refuses frames but reads without scripts: its page, made still', () => {
    const view = viewOf(page());
    expect(view.mode).toBe('page');
    expect(view.html).toContain('花蓮新開的咖啡店');
    expect(view.html).not.toContain('<script');
  });

  it('plain http cannot be framed in the https app: its page instead', () => {
    expect(
      viewOf(
        page({ url: 'http://news.example/stories/cafe', headers: { 'content-type': 'text/html' } }),
      ).mode,
    ).toBe('page');
  });

  it("an app's shell, a bot check, a file: only the browser", () => {
    const shell =
      '<!doctype html><html><head><title>Shop</title></head><body><div id="app"></div><noscript>請開啟 JavaScript</noscript></body></html>';
    expect(viewOf(page({ body: shell })).mode).toBe('away');
    expect(viewOf(page({ body: `<title>Just a moment...</title>${ARTICLE}` })).mode).toBe('away');
    expect(
      viewOf(page({ body: null, headers: { 'content-type': 'application/pdf' } })),
    ).toMatchObject({
      mode: 'away',
      site: 'news.example',
      title: null,
    });
  });

  it('turned away here but not refusing frames: the site itself, as the phone gets it, no borrowed title', () => {
    const view = viewOf(
      page({
        status: 403,
        headers: { 'content-type': 'text/html' },
        body: '<title>Wikimedia Error</title>',
      }),
    );
    expect(view).toMatchObject({ mode: 'frame', title: null, site: 'news.example' });
    expect(viewOf(page({ status: 403, body: '<title>Wikimedia Error</title>' })).mode).toBe('away');
  });

  it('counts text without scripts, styles or markup', () => {
    expect(
      textWithoutScripts(
        '<head><title>t</title></head><body><script>var a="很長很長"</script><p>六個字而已</p></body>',
      ),
    ).toBe(5);
  });
});

describe('the page without scripts', () => {
  const still = stillPage(ARTICLE, 'https://news.example/stories/cafe');

  it('has no script, frame, plug-in, refresh or preload left, and a policy that runs none', () => {
    expect(still).not.toMatch(/<script|<iframe|<embed|<object|http-equiv="refresh"|rel="preload"/i);
    expect(still).toContain(
      `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'">`,
    );
    expect(still).toContain('<meta name="referrer" content="no-referrer">');
    // The policy comes before anything the page brings.
    expect(still.indexOf('Content-Security-Policy')).toBeLessThan(still.indexOf('<title>'));
  });

  it("keeps the page's own <base>, once, without a target", () => {
    expect(still.match(/<base\b/g)).toHaveLength(1);
    expect(still).toContain('<base href="https://news.example/stories/">');
  });

  it('points its links back at the viewer: web links followed, jumps kept in the page, mail to the Mail app', () => {
    /** The attributes of the link reading `text`. */
    const link = (text: string) => {
      const tag = new RegExp(`<a\\b([^>]*)>${text}</a>`).exec(still)?.[1] ?? '';
      return Object.fromEntries(
        [...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]),
      );
    };
    expect(link('下一篇')).toEqual({
      href: FOLLOW_PREFIX + encodeURIComponent('https://news.example/stories/next'),
      target: '_self',
    });
    expect(link('別的網站')).toEqual({
      href: FOLLOW_PREFIX + encodeURIComponent('https://elsewhere.example/a?b=1&c=2'),
      target: '_self',
    });
    expect(link('留言')).toEqual({ href: 'about:srcdoc#comments', target: '_self' });
    expect(link('來信')).toEqual({ href: 'mailto:news@example.com', target: '_blank' });
    expect(link('壞連結')).toEqual({ href: 'about:srcdoc#' });
  });

  it("shows the pictures a lazy loader would have, and drops what needs the site's CORS", () => {
    expect(still).toContain('src="/img/cafe-1.jpg"');
    expect(still).toContain('src="https://cdn.example/cafe-2.jpg"');
    expect(still).toContain('srcset="https://cdn.example/cafe-2@2x.jpg 2x"');
    expect(still).toContain('src="/img/real.jpg"');
    expect(still).not.toMatch(/crossorigin|integrity/);
    expect(still).toContain('<link rel="stylesheet" href="/site.css">');
  });

  it('gives a page without <head> one, and a phone viewport when it has none', () => {
    const bare = stillPage('<p>hi</p>', 'https://a.example/');
    expect(bare.startsWith('<head><meta charset="utf-8">')).toBe(true);
    expect(bare).toContain('name="viewport"');
    expect(bare).toContain('<base href="https://a.example/">');
  });
});

describe('reading a page', () => {
  it("its title, site, description and picture, in Google's or the page's own words", () => {
    expect(pageFacts(ARTICLE, 'https://news.example/stories/cafe')).toEqual({
      title: '花蓮新開的咖啡店 & 甜點 | 範例日報',
      site: '範例日報',
      description: '在美崙的一間小店，賣手沖和檸檬塔。',
      image: 'https://news.example/images/cafe.jpg',
    });
    expect(pageFacts('<title> 只有 &#x6A19;題 </title>', 'https://a.example/')).toEqual({
      title: '只有 標題',
      site: null,
      description: null,
      image: null,
    });
  });

  it('in the charset its headers or its <meta> name', () => {
    const big5 = Buffer.from([0xa4, 0xa4, 0xa4, 0xe5]); // 中文
    expect(decodePage(big5, 'text/html; charset=big5')).toBe('中文');
    expect(
      decodePage(Buffer.concat([Buffer.from('<meta charset="big5">'), big5]), 'text/html'),
    ).toBe('<meta charset="big5">中文');
    expect(decodePage(Buffer.from('中文'), 'text/html')).toBe('中文');
  });

  it('takes only absolute http(s) links', () => {
    const params = (url: string) => new URLSearchParams({ url });
    expect(linkViewUrl(params('https://a.example/x#part'))).toBe('https://a.example/x');
    expect(linkViewUrl(params('javascript:alert(1)'))).toBeNull();
    expect(linkViewUrl(params('/relative'))).toBeNull();
    expect(linkViewUrl(new URLSearchParams())).toBeNull();
  });
});

describe('the lookup', () => {
  it('keeps an answer a while and shares one fetch between those asking at once', async () => {
    let fetched = 0;
    let now = 0;
    const view = createLinkViewer(
      async (url) => {
        fetched++;
        return page({ url });
      },
      () => now,
    );
    const [a, b] = await Promise.all([
      view('https://news.example/1'),
      view('https://news.example/1'),
    ]);
    expect(a).toBe(b);
    expect(fetched).toBe(1);
    await view('https://news.example/1');
    expect(fetched).toBe(1);
    now += 11 * 60 * 1000;
    await view('https://news.example/1');
    expect(fetched).toBe(2);
  });

  it("a link it will not fetch is the browser's; a site that did not answer is an error", async () => {
    const view = createLinkViewer(fetchPublicPage);
    await expect(view('http://192.168.1.1/admin')).resolves.toMatchObject({
      mode: 'away',
      site: '192.168.1.1',
    });
    const down = createLinkViewer(async () => {
      throw new Error('ETIMEDOUT');
    });
    await expect(down('https://slow.example/')).rejects.toThrow('ETIMEDOUT');
  });
});
