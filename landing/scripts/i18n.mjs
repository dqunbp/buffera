import { readFile } from 'node:fs/promises';
import { renderAnalytics } from './analytics.mjs';

export const localeMetadata = {
  ru: { ogLocale: 'ru_RU' },
  en: { ogLocale: 'en_US' },
  es: { ogLocale: 'es_ES' },
  de: { ogLocale: 'de_DE' },
  fr: { ogLocale: 'fr_FR' },
  'pt-BR': { ogLocale: 'pt_BR' },
  'zh-Hans': { ogLocale: 'zh_CN' },
  ja: { ogLocale: 'ja_JP' },
};
export const languages = Object.keys(localeMetadata);
export const siteOrigin = 'https://buffera.app';
const src = new URL('../src/', import.meta.url);
const placeholders = value => [...value.matchAll(/\{([a-zA-Z]\w*)\}/g)].map(match => match[1]).sort();

export function validateLocale(reference, candidate, path = 'locale') {
  if (typeof reference === 'string') {
    if (typeof candidate !== 'string' || !candidate.trim()) throw new Error(`Missing text: ${path}`);
    if (JSON.stringify(placeholders(reference)) !== JSON.stringify(placeholders(candidate))) {
      throw new Error(`Message placeholders differ: ${path}`);
    }
    return;
  }
  if (reference === null || typeof reference !== 'object') {
    if (reference !== candidate) throw new Error(`Invalid value: ${path}`);
    return;
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(reference) !== Array.isArray(candidate)) {
    throw new Error(`Invalid structure: ${path}`);
  }
  const keys = Object.keys(reference).sort();
  if (JSON.stringify(keys) !== JSON.stringify(Object.keys(candidate).sort())) {
    throw new Error(`Translation keys differ: ${path}`);
  }
  for (const key of keys) validateLocale(reference[key], candidate[key], `${path}.${key}`);
}

export async function loadLocales() {
  const locales = Object.fromEntries(await Promise.all(languages.map(async lang => [
    lang, JSON.parse(await readFile(new URL(`locales/${lang}.json`, src), 'utf8')),
  ])));
  for (const lang of languages) {
    const locale = locales[lang];
    validateLocale(locales.ru, locale, lang);
    locale.runtime.samples.forEach((sample, index) => {
      const reference = locales.ru.runtime.samples[index];
      if (sample.id !== reference.id || sample.kind !== reference.kind) {
        throw new Error(`Demo identity differs: ${lang}.samples.${index}`);
      }
    });
  }
  return locales;
}

export const escapeHtml = value => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

// Only language-neutral routes redirect; explicit locale URLs never redirect.
function redirectToPreferredLanguage(supported, route = '') {
  if (location.pathname !== `/${route}`) return;
  const preferences = Array.isArray(navigator.languages) && navigator.languages.length
    ? navigator.languages : [navigator.language];
  const language = preferences
    .map(value => {
      if (typeof value !== 'string') return undefined;
      const tag = value.toLowerCase().replace(/_/g, '-');
      const parts = tag.split('-');
      const base = parts[0];
      // This release includes Simplified Chinese only; retain the user's script preference.
      if (base === 'zh' && (parts.includes('hant') ||
          (!parts.includes('hans') && parts.some(part => ['tw', 'hk', 'mo'].includes(part))))) return undefined;
      return supported.find(candidate => candidate.toLowerCase() === tag) ||
        supported.find(candidate => candidate.toLowerCase().split('-')[0] === base);
    })
    .find(Boolean) || 'en';
  location.replace(`/${language}/${route}${location.search}${location.hash}`);
}

export function renderPage(template, locale, lang, assetVersion = 'local', { isRoot = false, route = '', fragments = {}, schema = {} } = {}) {
  if (!languages.includes(lang)) throw new Error(`Unsupported locale: ${lang}`);
  if (isRoot && lang !== 'en') throw new Error('The root page must use the English fallback');
  const values = {
    lang,
    assetVersion,
    supportUrl: 'https://web.tribute.tg/d/SHI',
    assetPrefix: route ? '/' : isRoot ? './' : '../',
    homeUrl: `/${lang}/`,
    docsUrl: `/${lang}/docs/`,
    mcpDocsUrl: `/${lang}/docs/agents/`,
    canonical: `${siteOrigin}/${lang}/${route}`,
    defaultUrl: `${siteOrigin}/${route}`,
    ogLocale: localeMetadata[lang].ogLocale,
    ogImage: `${siteOrigin}/og/${lang}.png`,
  };
  return template.replace(/\{\{([\w.]+)\}\}/g, (_, key) => {
    if (key === 'structuredData') {
      const entity = {
        '@context': 'https://schema.org',
        '@type': !route ? 'SoftwareApplication' : route === 'docs/' ? 'CollectionPage' : 'TechArticle',
        name: route ? locale.page.html_content_2 : 'Buffera',
        description: locale.page.html_content,
        url: values.canonical,
        image: values.ogImage,
        inLanguage: lang,
        ...(route ? { headline: locale.page.html_content_2 } : {
          applicationCategory: 'UtilitiesApplication',
          operatingSystem: 'macOS 14+',
          processorRequirements: 'Apple silicon',
          isAccessibleForFree: true,
          offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
          sameAs: 'https://github.com/dqunbp/buffera',
        }),
        ...schema,
      };
      return JSON.stringify(entity).replaceAll('<', '\\u003c');
    }
    if (key === 'soundButton') return `<button type="button" class="site-sound" hidden aria-label="${escapeHtml(locale.page.site_sound)}" title="${escapeHtml(locale.page.site_sound)}">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
          stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
          <path d="M3 9H7L12 5V19L7 15H3Z"/>
          <path class="waves" d="M16 9Q19 12 16 15M19 6Q25 12 19 18"/>
          <path class="silent" d="M16 10l5 5m0 -5l-5 5"/>
        </svg>
      </button>`;
    if (key === 'analytics') return renderAnalytics({ isRoot });
    if (key === 'languageAlternates') {
      return languages.map(other => `<link rel="alternate" hreflang="${other}" href="${siteOrigin}/${other}/${route}">`).join('\n  ');
    }
    if (key === 'ogAlternates') {
      return languages.filter(other => other !== lang)
        .map(other => `<meta property="og:locale:alternate" content="${localeMetadata[other].ogLocale}">`).join('\n  ');
    }
    if (Object.hasOwn(fragments, key)) return fragments[key];
    if (key === 'languageRedirect') {
      return isRoot
        ? `<script id="language-redirect">(${redirectToPreferredLanguage.toString()})(${JSON.stringify(languages)},${JSON.stringify(route)});</script>`
        : '';
    }
    if (key === 'runtimeJson') {
      // Keep translated demo text inert, including a literal closing script tag.
      return JSON.stringify(locale.runtime).replace(/[<>&\u2028\u2029]/g, char =>
        `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
    }
    const value = key.startsWith('page.') ? locale.page[key.slice(5)] : values[key];
    if (typeof value !== 'string' || !value) throw new Error(`Unresolved template key: ${key} (${lang})`);
    return escapeHtml(value);
  });
}
