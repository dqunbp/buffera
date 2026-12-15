import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { languages, loadLocales, renderPage, siteOrigin } from './i18n.mjs';
import { loadDocs, renderDocs } from './docs.mjs';
import { discoveryFiles } from './discovery.mjs';

test('discovery lists every canonical translation and excludes language selectors', async () => {
  const docs = await loadDocs();
  const locales = await loadLocales();
  const template = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  const guide = await readFile(new URL('../src/docs.html', import.meta.url), 'utf8');
  const pages = [{ path: 'index.html' }, { path: 'docs/index.html' }];
  const urls = [];
  for (const lang of languages) {
    function check(route, html, type) {
      pages.push({ path: lang + '/' + route + 'index.html' });
      const url = siteOrigin + '/' + lang + '/' + route;
      urls.push(url);
      assert.ok(html.includes(`rel="canonical" href="${url}"`));
      const schema = JSON.parse(html.match(/<script type="application\/ld\+json">(.+?)<\/script>/)[1]);
      assert.equal(schema.url, url);
      assert.equal(schema.inLanguage, lang);
      assert.equal(schema['@type'], type);
      assert.doesNotMatch(html, /noindex/i);
    }
    check('', renderPage(template, locales[lang], lang), 'SoftwareApplication');
    check('docs/', renderDocs(guide, locales[lang], docs[lang], lang), 'CollectionPage');
    for (const { id } of docs[lang].articles) {
      check('docs/' + id + '/', renderDocs(guide, locales[lang], docs[lang], lang, id), 'TechArticle');
    }
  }
  const files = discoveryFiles(pages, docs);
  assert.deepEqual([...files['sitemap.xml'].matchAll(/<loc>(.+?)<\/loc>/g)].map(m => m[1]), urls);
  assert.ok(files['robots.txt'].includes('Sitemap: ' + siteOrigin + '/sitemap.xml'));
  for (const article of docs.en.articles) {
    assert.ok(files['llms.txt'].includes('/en/docs/' + article.id + '/'));
    for (const section of article.sections) assert.ok(files['llms-full.txt'].includes('### ' + section.title));
  }
});
