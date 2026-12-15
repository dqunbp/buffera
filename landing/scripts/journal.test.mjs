import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { languages, loadLocales, siteOrigin } from './i18n.mjs';
import { loadDocs } from './docs.mjs';
import { entries, feed, loadJournal, renderJournal } from './journal.mjs';
import { discoveryFiles } from './discovery.mjs';

const locales = await loadLocales();
const docs = await loadDocs();
const journal = await loadJournal(docs);
const template = await readFile(new URL('../src/journal.html', import.meta.url), 'utf8');
const render = (lang, route, root = false) =>
  renderJournal(template, journal[lang], locales[lang], docs[lang], lang, route, 'test', root);

test('every story and guide has a local feed entry, canonical page and translated artwork', async () => {
  const pages = [];
  for (const lang of languages) {
    const items = entries(journal[lang]);
    const xml = feed(journal[lang], lang);
    assert.equal(xml.match(/<item>/g).length, items.length);
    assert.ok(items.every(p => xml.includes(`<guid>${siteOrigin}/${lang}/${p.route}</guid>`)));
    for (const route of ['blog/', 'guides/', ...items.map(i => i.route)]) {
      const html = render(lang, route);
      pages.push({ path: `${lang}/${route}index.html` });
      assert.doesNotMatch(html, /undefined|\{\{|noindex|language-redirect/);
      assert.equal(html.match(/<h1>/g).length, 1);
      assert.ok(html.includes(`href="/${lang}/rss.xml"`));
      assert.ok(html.includes(`rel="canonical" href="${siteOrigin}/${lang}/${route}"`));
      for (const other of languages) assert.ok(html.includes(`hreflang="${other}" href="${siteOrigin}/${other}/${route}"`));
      const schema = JSON.parse(html.match(/<script type="application\/ld\+json">(.+?)<\/script>/)[1]);
      const item = items.find(i => i.route === route);
      assert.equal(schema['@type'], !item ? 'CollectionPage' : item.doc ? 'TechArticle' : 'BlogPosting');
      if (item?.doc) assert.ok(html.includes(`href="${item.doc.path}"`));
      if (item?.kind === 'blog') assert.ok(html.includes(`src="/journal/${lang}/`));
      for (const [, path] of html.matchAll(/<img [^>]*src="(\/journal\/[^"]+)"/g)) {
        assert.ok(path.startsWith(`/journal/${lang}/`));
        await access(new URL('../src' + path, import.meta.url));
      }
      const neutral = render('en', route, true);
      assert.match(neutral, /language-redirect/);
      assert.doesNotMatch(neutral, /ym\(113828609, 'init'/);
    }
  }
  const files = discoveryFiles(pages, docs, journal);
  for (const { path } of pages) assert.ok(files['sitemap.xml'].includes(siteOrigin + '/' + path.replace('index.html', '')));
  for (const { route, title } of entries(journal.en)) {
    assert.ok(files['llms.txt'].includes(siteOrigin + '/en/' + route));
    assert.ok(files['llms-full.txt'].includes(title));
  }
});
