import { entries } from './journal.mjs';
import { languages, siteOrigin } from './i18n.mjs';

function guideText(article) {
  const blocks = [`## ${article.title}`, article.description];
  for (const section of article.sections) {
    blocks.push(`### ${section.title}`);
    for (const block of section.blocks) {
      switch (block.type) {
        case 'code': blocks.push(['```json', block.text, '```'].join('\n')); break;
        case 'table':
          blocks.push([block.headers, ...block.rows].map(row => row.join(' — ')).join('\n'));
          break;
        case 'steps':
        case 'list':
          blocks.push(block.items.map((item, i) => `${block.type === 'steps' ? (i + 1) + '.' : '-'} ${item}`).join('\n'));
          break;
        default: blocks.push(block.text);
      }
    }
  }
  return blocks.join('\n\n');
}

export function discoveryFiles(pages, docs, journal) {
  const posts = journal ? entries(journal.en) : [];
  const urls = pages.filter(({ path }) => languages.includes(path.split('/')[0]))
    .map(({ path }) => siteOrigin + '/' + path.replace(/index\.html$/, ''));
  const introduction = '# Buffera\n\n> A clipboard manager for Apple silicon Macs running macOS 14 or later. History stays on the Mac. Semantic search and chat use optional local models. MCP access is opt-in and read-only.';
  return {
    'robots.txt': `User-agent: *\nAllow: /\n\nSitemap: ${siteOrigin}/sitemap.xml\n`,
    'sitemap.xml': [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      ...urls.map(url => `  <url><loc>${url}</loc></url>`),
      '</urlset>', '',
    ].join('\n'),
    'llms.txt': [
      introduction, '', '## Product', '',
      `- [Buffera for Mac](${siteOrigin}/en/)`,
      '- [Source code](https://github.com/dqunbp/buffera)',
      '- [Latest release](https://github.com/dqunbp/buffera/releases/latest)',
      '', '## Guides', '',
      ...docs.en.articles.map(a => `- [${a.title}](${siteOrigin}/en/docs/${a.id}/): ${a.description}`),
      `- [Complete English guide](${siteOrigin}/llms-full.txt)`,
      '', '## Journal and practical guides', '',
      ...posts.map(p => `- [${p.title}](${siteOrigin}/en/${p.route}): ${p.description}`),
      '', '## Optional', '',
      ...languages.map(lang => `- [${lang} RSS](${siteOrigin}/${lang}/rss.xml)`),
      ...languages.map(lang => `- [${docs[lang].ui.title} (${lang})](${siteOrigin}/${lang}/docs/)`), '',
    ].join('\n'),
    'llms-full.txt': [introduction, ...docs.en.articles.map(guideText),
      ...posts.map(p => [`## ${p.title}`, p.description, `${siteOrigin}/en/${p.route}`,
        ...p.sections.flatMap(s => [`### ${s.title}`, ...s.paragraphs.flat()])].join('\n\n')),
    ].join('\n\n') + '\n',
  };
}
