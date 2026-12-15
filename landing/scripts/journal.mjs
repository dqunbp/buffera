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

function illustration(lang, key, alt) {
  if (!['ru', 'en'].includes(lang) && !['02-nearby', '09-setup'].includes(key)) return '';
  const src = `/journal/${lang}/${key}.webp`;
  const [width, height] = {
    '01-history': [1280, 1168], '02-nearby': [1280, 1120], '03-favorites': [1280, 770],
    '04-copy-as-file': [1280, 970], '05-image-file': [1280, 940], '06-history-settings': [1960, 1450],
    '07-assistant': [1520, 1100], '08-hidden-password': [1280, 850], '09-setup': [1360, 1400],
  }[key];
  const image = `<img width="${width}" height="${height}" src="${src}" alt="${e(alt)}" loading="lazy">`;
  return `<figure><a href="${src}">${image}</a><figcaption>${e(alt)}</figcaption></figure>`;
}

function cover(slug, priority = false) {
  if (!['building-buffera', 'buffera-1-5', 'semantic-search'].includes(slug)) return '';
  return `<div class="cover"><img src="/covers/${slug}.webp" alt="" ${priority ? 'fetchpriority="high"' : 'loading="lazy"'}></div>`;
}

function reactions(slug, ui) {
  return `<div class="reactions" data-post="${e(slug)}" hidden>
    <div class="reaction-controls">
      <button type="button" class="like" aria-label="${e(ui.like)}" aria-describedby="score"
        data-limit-reached="${e(ui.limitReached)}" data-retry="${e(ui.retry)}">
        <svg width="64" height="58" viewBox="0 0 64 58" aria-hidden="true">
          <defs>
            <path id="heart" d="M32 54C25 54 3 35 3 20C3 3 22 -2 32 11C42 -2 61 3 61 20C61 35 39 54 32 54Z"/>
            <linearGradient id="shell" x2=".25" y2="1">
              <stop stop-color="#efe2ff"/><stop offset=".55" stop-color="#c9a4fa"/><stop offset="1" stop-color="#9760d4"/>
            </linearGradient>
            <linearGradient id="berry" x2=".25" y2="1">
              <stop stop-color="#ff4769"/><stop offset=".58" stop-color="#ff224e"/><stop offset="1" stop-color="#df0854"/>
            </linearGradient>
            <clipPath id="heart-mask"><use href="#heart"/></clipPath>
          </defs>
          <use href="#heart" fill="url(#shell)"/>
          <g clip-path="url(#heart-mask)">
            <path class="juice" fill="url(#berry)" d="M0 3 Q16 -2 32 3T64 3V64H0Z"/>
          </g>
          <path d="M10 18Q12 10 20 10M43 10L46 10" stroke="white" opacity=".76" stroke-width="4" stroke-linecap="round" fill="none"/>
          <g class="face" fill="#382044">
            <g class="eyes"><ellipse cx="21" cy="25" rx="2.5" ry="3.4"/><ellipse cx="43" cy="25" rx="2.5" ry="3.4"/></g>
            <path class="happy" d="M17 26q4 -7 8 0m14 0q4 -7 8 0" fill="none" stroke="#382044" stroke-width="3" stroke-linecap="round"/>
            <path d="M26 31Q32 35 38 31Q32 45 26 31"/>
            <path d="M16 31h3m26 0h3" stroke="#ffb9c9" stroke-width="4" stroke-linecap="round"/>
          </g>
        </svg>
        <span class="like-tally">
          <span id="score" role="status"></span>
          <span class="like-delta" aria-hidden="true">+1</span>
          <span class="like-limit" aria-hidden="true">MAX</span>
        </span>
      </button>
      <button type="button" class="like-reset" hidden title="${e(ui.resetLikes)}" aria-label="${e(ui.resetLikes)}">↺</button>
    </div>
  </div>`;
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
  const artwork = cover(post.slug, true);
  return `<article>
    <div class="${artwork ? 'lead' : 'article-heading'}"><div>
      <h1>${e(post.title)}</h1>
      <p class="intro">${e(post.description)}</p>
      <div class="byline"><a href="${post.doc ? '/' + lang + '/' : 'https://github.com/dqunbp'}">${post.doc ? 'Buffera' : e(ui.author)}</a><time datetime="${published}">${date}</time>${credit}</div>
    </div>${artwork}</div>
    ${reactions(post.slug, ui)}
    <div class="prose" id="like">${content.join('\n')}
      ${post.doc ? '' : `<p class="caption">${e(ui.demo)}</p>`}
    </div>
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
  const search = guides.find(item => item.slug === 'semantic-search');
  const remaining = guides.filter(item => item !== search);
  const arrow = '<span aria-hidden="true">→</span>';
  let content;
  if (post) {
    const related = post.doc ? [post.slug === 'paste-alternative' ? update : first] : [post === first ? update : first];
    const guide = post.doc ? guides[(guides.indexOf(post) + 1) % guides.length]
      : guides.find(item => item.slug === (post === first ? 'find-old-copies' : 'clipboard-history-mac'));
    related.unshift(guide);
    content = story(post, lang, ui) + `<section class="index"><h2>${e(ui.more)}</h2>${list(related)}</section>`;
  } else if (kind === 'blog') {
    const highlights = [update, search].map(item => `<a class="highlight" href="${home}${item.route}">
      ${cover(item.slug)}<h3>${e(item.title)}</h3><p>${e(item.description)}</p></a>`).join('');
    content = `<section class="lead"><div><h1>${e(first.title)}</h1><p class="intro">${e(first.description)}</p>
      <a class="button button-dark" href="${home}${first.route}">${e(ui.read)} ${arrow}</a></div>
      ${cover(first.slug, true)}</section>
      <section class="index"><h2>${e(ui.more)}</h2><div class="highlights">${highlights}</div>${list(posts.filter(item => item !== update))}</section>
      <section class="index"><h2><a href="${home}guides/">${e(ui.guides)} ${arrow}</a></h2>${list(remaining)}</section>`;
  } else {
    content = `<section class="lead"><div><h1>${e(title)}</h1><p class="intro">${e(description)}</p>
      <a class="text-link" href="${home}${search.route}">${e(search.title)} ${arrow}</a></div>
      ${cover(search.slug, true)}</section>
      <div class="index">${list(remaining)}</div>`;
  }
  const page = { ...locale.page, html_content: description, html_content_2: title.includes('Buffera') ? title : `${title} | Buffera`, html_content_3: description };
  return renderPage(template, { ...locale, page }, lang, version, {
    route, isRoot, schema: post ? {
      '@type': post.doc ? 'TechArticle' : 'BlogPosting', headline: title, datePublished: published,
      author: post.doc ? { '@type': 'Organization', name: 'Buffera' } : { '@type': 'Person', name: ui.author, url: 'https://github.com/dqunbp' },
    } : { '@type': 'CollectionPage' },
    fragments: {
      content,
      reactionScript: post && !isRoot ? `<script type="module" src="/likes.js?v=${e(version)}"></script>` : '',
      ogType: post ? 'article' : 'website',
      journalNav: ['blog', 'guides'].map(k => `<a href="${home}${k}/"${kind === k ? ' aria-current="location"' : ''}>${e(ui[k])}</a>`).join(''),
      languageLinks: languages.map(l => `<a lang="${l}" hreflang="${l}" href="/${l}/${route}"${l === lang ? ' aria-current="page"' : ''}>${names[l]}</a>`).join(''),
      download: e(docs.ui.download),
    },
  });
}
