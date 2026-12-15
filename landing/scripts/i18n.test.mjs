import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { loadLocales, renderPage, validateLocale, siteOrigin, languages, localeMetadata } from './i18n.mjs';

const locales = await loadLocales();
const template = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');

const rootPage = () => renderPage(template, locales.en, 'en', 'local', { isRoot: true });
const rootScript = () => rootPage().match(/<script id="language-redirect">([^]*?)<\/script>/)[1];

function redirectsFor(navigator, { pathname = '/', search = '', hash = '' } = {}) {
  const destinations = [];
  runInNewContext(rootScript(), {
    navigator,
    location: { pathname, search, hash, replace: value => destinations.push(value) },
  }, { timeout: 1_000 });
  return destinations;
}

function assertAlternateUrls(html) {
  for (const [lang, path] of [...languages.map(lang => [lang, `/${lang}/`]), ['x-default', '/']]) {
    assert.ok(html.includes(`<link rel="alternate" hreflang="${lang}" href="${siteOrigin}${path}">`));
  }
}

function assertAssetsResolve(html, pageUrl) {
  const assets = [
    [html.match(/rel="stylesheet" href="([^"]+)"/)[1], '/styles.css'],
    [html.match(/<script src="([^"]+)"/)[1], '/app.js'],
    [html.match(/rel="icon" href="([^"]+)"/)[1], '/favicon.svg'],
  ];
  for (const [reference, expected] of assets) {
    assert.equal(new URL(reference, pageUrl).pathname, expected);
  }
}

test('explicit language URLs render complete static pages without redirecting', () => {
  for (const lang of languages) {
    const html = renderPage(template, locales[lang], lang);
    assert.match(html, /<header\b[^>]*>[\s\S]*?<button type="button" class="site-sound"[\s\S]*?<\/header>/);
    assert.equal(html.match(/class="site-sound"/g).length, 1);
    assert.ok(html.includes('src="/sound.js?v='));
    const url = `${siteOrigin}/${lang}/`;
    assert.ok(html.includes(`<html lang="${lang}">`));
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`));
    assert.ok(html.includes(`<meta property="og:url" content="${url}">`));
    assert.ok(html.includes(`content="${siteOrigin}/og/${lang}.png"`));
    assert.ok(html.includes('name="twitter:card" content="summary_large_image"'));
    assert.ok(html.includes(`property="og:locale" content="${localeMetadata[lang].ogLocale}"`));
    for (const other of languages.filter(value => value !== lang)) {
      assert.ok(html.includes(`property="og:locale:alternate" content="${localeMetadata[other].ogLocale}"`));
    }
    assertAlternateUrls(html);
    assertAssetsResolve(html, url);
    assert.ok(html.includes('https://t.me/crypto_and_pug'));
    assert.ok(html.includes(`${locales[lang].page.maker_credit} <a href="https://github.com/dqunbp">@dqunbp</a>`));
    assert.doesNotMatch(html, /\{\{[\w.]+\}\}/);
    assert.doesNotMatch(html, /language-redirect|language-switch|header-actions/);
    const runtime = JSON.parse(html.match(/id="locale-data" type="application\/json">([^]*?)<\/script>/)[1]);
    assert.equal(runtime.samples.length, 4);
    assert.equal(runtime.count, locales[lang].runtime.count);
    if (lang !== 'ru') assert.doesNotMatch(html, /[А-Яа-яЁё]/);
  }
});

test('root has complete English fallback content and metadata without JavaScript', () => {
  const html = rootPage();
  assert.ok(html.includes('<html lang="en">'));
  assert.ok(html.includes(`<link rel="canonical" href="${siteOrigin}/en/">`));
  assert.ok(html.includes(`<meta property="og:url" content="${siteOrigin}/en/">`));
  assert.ok(html.includes('<meta property="og:locale" content="en_US">'));
  assert.ok(html.includes(`<meta property="og:image" content="${siteOrigin}/og/en.png">`));
  assert.ok(html.includes(locales.en.page.hero_title_text));
  assert.ok(html.includes(locales.en.page.demo_fallback_text));
  assertAlternateUrls(html);
  assertAssetsResolve(html, `${siteOrigin}/`);
  assert.doesNotMatch(html, /language-switch|header-actions|\{\{[\w.]+\}\}/);
  assert.throws(() => renderPage(template, locales.ru, 'ru', 'local', { isRoot: true }), /English fallback/);
});

test('root chooses the first supported preferred browser language including regional tags', () => {
  assert.deepEqual(redirectsFor({ languages: ['ru-RU', 'en-US'] }), ['/ru/']);
  assert.deepEqual(redirectsFor({ languages: ['en-GB', 'ru'] }), ['/en/']);
  assert.deepEqual(redirectsFor({ languages: ['de-DE', 'RU-ru', 'en'] }), ['/de/']);
  assert.deepEqual(redirectsFor({ languages: ['fr', 'EN-us', 'ru'] }), ['/fr/']);
  for (const [tag, expected] of [
    ['es-MX', 'es'], ['de-AT', 'de'], ['fr-CA', 'fr'], ['pt', 'pt-BR'],
    ['pt-PT', 'pt-BR'], ['PT_br', 'pt-BR'], ['pt-BR', 'pt-BR'],
    ['zh', 'zh-Hans'], ['zh-CN', 'zh-Hans'], ['zh-SG', 'zh-Hans'],
    ['zh-Hans-CN', 'zh-Hans'], ['ZH_hans', 'zh-Hans'], ['ja-JP', 'ja'],
  ]) {
    assert.deepEqual(redirectsFor({ languages: [tag, 'en'] }), [`/${expected}/`]);
  }
  for (const tag of ['zh-Hant', 'zh-TW', 'zh-HK', 'zh-MO', 'zh-Hant-CN']) {
    assert.deepEqual(redirectsFor({ languages: [tag, 'ja'] }), ['/ja/']);
    assert.deepEqual(redirectsFor({ languages: [tag] }), ['/en/']);
  }
});

test('every language has its own demo image and a valid social card', async () => {
  for (const lang of languages) {
    const demo = await readFile(new URL(`../src/demo-${lang}.svg`, import.meta.url), 'utf8');
    assert.match(demo, /<svg/);
    const card = await readFile(new URL(`../src/og/${lang}.png`, import.meta.url));
    assert.equal(card.toString('hex', 0, 8), '89504e470d0a1a0a');
    assert.equal(card.readUInt32BE(16), 1200);
    assert.equal(card.readUInt32BE(20), 630);
  }
});

test('root falls back to navigator.language or English when browser preferences are missing or unsupported', () => {
  assert.deepEqual(redirectsFor({ language: 'ru-RU' }), ['/ru/']);
  assert.deepEqual(redirectsFor({ languages: [], language: 'ru' }), ['/ru/']);
  assert.deepEqual(redirectsFor({ languages: ['hy-AM', 'it'] }), ['/en/']);
  assert.deepEqual(redirectsFor({ languages: [null, 1, '', 'ru'] }), ['/ru/']);
  assert.deepEqual(redirectsFor({}), ['/en/']);
});

test('root preserves the complete query string and hash during language selection', () => {
  const search = '?q=%D0%BC%D0%B0%D0%BA&next=%2Fen%2F&tag=a&tag=b';
  const hash = '#features';
  assert.deepEqual(redirectsFor({ languages: ['ru'] }, { search, hash }), [`/ru/${search}${hash}`]);
  assert.deepEqual(redirectsFor({ languages: ['de'] }, { search, hash }), [`/de/${search}${hash}`]);
});

test('the root redirect also guards explicit paths against hosting fallbacks and redirect loops', () => {
  for (const pathname of [...languages.flatMap(lang => [`/${lang}/`, `/${lang}/index.html`]), '/unknown']) {
    assert.deepEqual(redirectsFor({ languages: ['ru'] }, { pathname }), []);
    assert.deepEqual(redirectsFor({ languages: ['en'] }, { pathname }), []);
  }
});

test('incomplete translations and lost message variables fail validation', () => {
  const missing = structuredClone(locales.en);
  delete missing.page.hero_title_text;
  assert.throws(() => validateLocale(locales.ru, missing), /keys differ/);
  const wrongVariables = structuredClone(locales.en);
  wrongVariables.runtime.count = '{visible} examples';
  assert.throws(() => validateLocale(locales.ru, wrongVariables), /placeholders differ/);
  const empty = structuredClone(locales.en);
  empty.runtime.empty = '';
  assert.throws(() => validateLocale(locales.ru, empty), /Missing text/);
});

test('translated markup stays text and embedded JSON cannot close its script element', () => {
  const edited = structuredClone(locales.en);
  const text = '</script><script>alert("translated")</script>';
  edited.runtime.samples[0].text = text;
  edited.page.hero_title_text = '<img src=x onerror=alert(1)>';
  const html = renderPage(template, edited, 'en');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes(text));
  const runtime = JSON.parse(html.match(/id="locale-data" type="application\/json">([^]*?)<\/script>/)[1]);
  assert.equal(runtime.samples[0].text, text);
});
