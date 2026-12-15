import { readFile } from 'node:fs/promises';
import { escapeHtml as e, languages, renderPage, siteOrigin, validateLocale } from './i18n.mjs';

const published = '2026-12-15';
const names = { ru: 'Русский', en: 'English', es: 'Español', de: 'Deutsch', fr: 'Français', 'pt-BR': 'Português', 'zh-Hans': '简体中文', ja: '日本語' };
const originals = { 'building-buffera': '1104138', 'buffera-1-5': '1111926' };
const extraCaptions = {
  ru: {
    '01-history': 'Телефон, почта и адрес уже в истории.',
    '03-favorites': 'Подписи помогают различать телефоны в избранном.',
    '04-copy-as-file': 'Для текста можно выбрать формат файла.',
    '05-image-file': 'Скопированную картинку можно открыть в Finder.',
    '06-history-settings': 'Лимиты хранения и сброс состояния окна настраиваются отдельно.',
    '07-assistant': 'Из ответа помощника можно перейти к исходной записи.',
    '08-hidden-password': 'Пароль скрыт, подпись остаётся видимой.',
  },
  en: {
    '01-history': 'A phone number, email and address ready to paste.',
    '03-favorites': 'Labels distinguish saved numbers in Favorites.',
    '04-copy-as-file': 'Choose a file format for the copied text.',
    '05-image-file': 'Open the copied image in Finder.',
    '06-history-settings': 'Storage limits and window reset have separate controls.',
    '07-assistant': 'Follow the assistant’s answer back to the original clip.',
    '08-hidden-password': 'The password is hidden and the label remains visible.',
  },
};
const figures = {
  'building-buffera': [[], ['01-history'], ['02-nearby'], ['03-favorites'], ['04-copy-as-file', '05-image-file'], ['06-history-settings'], ['07-assistant'], ['08-hidden-password']],
  'buffera-1-5': [[], [], [], [], ['09-setup']],
};

// Keep instructions shared with the documentation while giving each guide its own example.
const topics = {
  'clipboard-history-mac': ['getting-started', 'first-copy'],
  'find-old-copies': ['history', 'neighbors'],
  'screenshot-text': ['search', 'words'],
  'semantic-search': ['search', 'meaning'],
  'clipboard-mcp': ['agents', 'connect'],
  'local-models': ['assistant', 'enable'],
  'paste-alternative': ['shortcuts', 'customize'],
};

export async function loadJournal(docs) {
  const texts = {};
  for (const lang of languages) {
    texts[lang] = JSON.parse(await readFile(new URL(`../src/locales/journal/${lang}.json`, import.meta.url), 'utf8'));
  }
  for (const lang of languages) validateLocale(texts.ru, texts[lang], `journal.${lang}`);
  for (const lang of languages) {
    const { blog, guides } = texts[lang];
    for (const [slug, guide] of Object.entries(guides)) {
      const [id, anchor] = topics[slug];
      const article = docs[lang].articles.find(a => a.id === id);
      const section = article.sections.find(s => s.id === anchor);
      guide.doc = { title: article.title, path: `/${lang}/docs/${id}/#${anchor}` };
      guide.sections = [{ title: section.title, paragraphs: [guide.start, ...section.blocks.map(block => {
        if (block.type === 'steps') return block.items;
        if (!block.text) throw new Error(`Unsupported guide block: ${slug}`);
        return block.text;
      }), guide.end] }];
    }
    for (const [slug, post] of Object.entries(blog)) {
      if (post.sections.length !== figures[slug].length) throw new Error(`Missing section: ${slug}`);
    }
  }
  return texts;
}

export function entries(journal) {
  return ['blog', 'guides'].flatMap(kind => Object.entries(journal[kind]).map(([slug, post]) =>
    ({ ...post, kind, slug, route: `${kind}/${slug}/` })));
}

export function feed(journal, lang) {
  const home = `${siteOrigin}/${lang}/`;
  const items = entries(journal).map(post => {
    const url = home + post.route;
    return `<item><title>${e(post.title)}</title><description>${e(post.description)}</description><link>${url}</link><guid>${url}</guid><pubDate>${new Date(published).toUTCString()}</pubDate></item>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
<title>Buffera — ${e(journal.ui.blog)}</title><link>${home}blog/</link>
<atom:link href="${home}rss.xml" rel="self" type="application/rss+xml"/>
<language>${lang}</language><description>${e(journal.ui.about)}</description>
${items.join('\n')}
</channel></rss>\n`;
}

function illustration(lang, key, alt, hero = false) {
  if (!['ru', 'en'].includes(lang) && !['02-nearby', '09-setup'].includes(key)) return '';
  const src = `/journal/${lang}/${key}.webp`;
  const [width, height] = {
    '01-history': [1280, 1168], '02-nearby': [1280, 1120], '03-favorites': [1280, 770],
    '04-copy-as-file': [1280, 970], '05-image-file': [1280, 940], '06-history-settings': [1960, 1450],
    '07-assistant': [1520, 1100], '08-hidden-password': [1280, 850], '09-setup': [1360, 1400],
  }[key];
  const image = `<img width="${width}" height="${height}" src="${src}" alt="${e(alt)}" ${hero ? 'fetchpriority="high"' : 'loading="lazy"'}>`;
  return hero ? image : `<figure><a href="${src}">${image}</a><figcaption>${e(alt)}</figcaption></figure>`;
}

function story(post, lang, ui) {
  const content = post.sections.map((section, i) => {
    const images = figures[post.slug]?.[i] || (post.slug === 'find-old-copies' ? ['02-nearby'] : []);
    const captions = { ...extraCaptions[lang], '02-nearby': ui.nearby, '09-setup': ui.setup };
    const paragraphs = section.paragraphs.map((p, j) => {
      const body = Array.isArray(p) ? `<ol>${p.map(t => `<li>${e(t)}</li>`).join('')}</ol>` : `<p>${e(p)}</p>`;
      const image = images[j - (section.paragraphs.length - images.length)];
      return body + (image ? illustration(lang, image, captions[image] || section.title) : '');
    });
    return `<section><h2>${e(section.title)}</h2>${paragraphs.join('')}</section>`;
  });
  const date = new Intl.DateTimeFormat(lang, { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(published));
  const credit = post.doc ? `<a href="${post.doc.path}">${e(post.doc.title)}</a>` :
    `<a href="https://habr.com/ru/articles/${originals[post.slug]}/" hreflang="ru">${e(ui.source)} (Habr)</a>`;
  return `<article><h1>${e(post.title)}</h1>
    <p class="intro">${e(post.description)}</p>
    <div class="byline"><a href="${post.doc ? '/' + lang + '/' : 'https://github.com/dqunbp'}">${post.doc ? 'Buffera' : e(ui.author)}</a><time datetime="${published}">${date}</time>${credit}</div>
    ${content.join('\n')}
    ${post.doc ? '' : `<p class="caption">${e(ui.demo)}</p>`}
  </article>`;
}

export function renderJournal(template, journal, locale, docs, lang, route, version, isRoot = false) {
  const { ui } = journal;
  const all = entries(journal);
  const kind = route.split('/')[0];
  const post = all.find(item => item.route === route);
  const home = `/${lang}/`;
  const title = post?.title || ui[kind];
  const description = post?.description || (kind === 'blog' ? ui.about : ui.help);
  const heading = !post && kind === 'guides' ? 'h2' : 'h3';
  const list = items => items.map(item => `<a class="row" href="${home}${item.route}"><${heading}>${e(item.title)}</${heading}><p>${e(item.description)}</p></a>`).join('');
  const first = all.find(item => item.slug === 'building-buffera');
  const posts = all.filter(item => item.kind === 'blog' && item !== first);
  const update = all.find(item => item.slug === 'buffera-1-5');
  const guides = all.filter(item => item.kind === 'guides');
  let content;
  if (post) {
    const related = post.doc ? [post.slug === 'paste-alternative' ? update : first] : [post === first ? update : first];
    const guide = post.doc ? guides[(guides.indexOf(post) + 1) % guides.length]
      : guides.find(item => item.slug === (post === first ? 'find-old-copies' : 'clipboard-history-mac'));
    related.unshift(guide);
    content = story(post, lang, ui) + `<section class="index"><h2>${e(ui.more)}</h2>${list(related)}</section>`;
  } else if (kind === 'blog') {
    content = `<section class="lead"><div><h1>${e(first.title)}</h1><p>${e(first.description)}</p>
      <a class="read" href="${home}${first.route}">${e(ui.read)}</a></div>
      ${illustration(lang, '02-nearby', ui.nearby, true)}</section>
      <section class="index"><h2>${e(ui.blog)}</h2>${list(posts)}</section>
      <section class="index"><h2><a href="${home}guides/">${e(ui.guides)}</a></h2>${list(guides)}</section>`;
  } else {
    content = `<section class="index"><h1>${e(title)}</h1><p class="intro">${e(description)}</p>${list(guides)}</section>`;
  }
  const page = { ...locale.page, html_content: description, html_content_2: title.includes('Buffera') ? title : `${title} | Buffera`, html_content_3: description };
  return renderPage(template, { ...locale, page }, lang, version, {
    route, isRoot, schema: post ? {
      '@type': post.doc ? 'TechArticle' : 'BlogPosting', headline: title, datePublished: published,
      author: post.doc ? { '@type': 'Organization', name: 'Buffera' } : { '@type': 'Person', name: ui.author, url: 'https://github.com/dqunbp' },
    } : { '@type': 'CollectionPage' },
    fragments: {
      content,
      ogType: post ? 'article' : 'website',
      journalNav: ['blog', 'guides'].map(k => `<a href="${home}${k}/"${kind === k ? ' aria-current="location"' : ''}>${e(ui[k])}</a>`).join(''),
      languageLinks: languages.map(l => `<a lang="${l}" hreflang="${l}" href="/${l}/${route}"${l === lang ? ' aria-current="page"' : ''}>${names[l]}</a>`).join(''),
      download: e(docs.ui.download),
    },
  });
}
