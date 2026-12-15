import { DurableObject } from 'cloudflare:workers';

// One instance per article, shared across translations. Only readers who voted get rows.
export class ArticleLikes extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS readers (id TEXT PRIMARY KEY, score INTEGER NOT NULL CHECK(score BETWEEN 1 AND 16))');
    this.sql.exec('CREATE TABLE IF NOT EXISTS tally (id INTEGER PRIMARY KEY, total INTEGER NOT NULL)');
    this.sql.exec('INSERT OR IGNORE INTO tally VALUES (1, 0)');
  }

  record(reader, target, reset) {
    // Absolute targets make repeated and out-of-order writes idempotent.
    return this.ctx.storage.transactionSync(() => {
      const old = this.sql.exec('SELECT score FROM readers WHERE id = ?', reader).toArray()[0]?.score ?? 0;
      if (reset && this.env.LOCAL === 'true') {
        this.sql.exec('DELETE FROM readers WHERE id = ?', reader);
        this.sql.exec('UPDATE tally SET total = total - ? WHERE id = 1', old);
      } else if (target > old) {
        this.sql.exec('INSERT OR REPLACE INTO readers VALUES (?, ?)', reader, target);
        this.sql.exec('UPDATE tally SET total = total + ? WHERE id = 1', target - old);
      }
      const { total } = this.sql.exec('SELECT total FROM tally WHERE id = 1').one();
      return { total, mine: reset ? 0 : Math.max(old, target) };
    });
  }
}

const posts = new Set([
  'building-buffera', 'buffera-1-5', 'clipboard-history-mac', 'find-old-copies',
  'screenshot-text', 'semantic-search', 'clipboard-mcp', 'local-models', 'paste-alternative',
]);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const slug = url.pathname.slice('/likes/'.length);
    if (!url.pathname.startsWith('/likes/') || !posts.has(slug)) return new Response(null, { status: 404 });
    const origin = request.headers.get('Origin');
    const local = env.LOCAL === 'true';
    const allowed = local ? /^http:\/\/(127\.0\.0\.1|localhost):(4173|47862)$/.test(origin) : origin === 'https://buffera.app';
    if (!allowed) return new Response(null, { status: 403 });
    const headers = new Headers({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Cache-Control': 'private, no-store',
      'Vary': 'Origin',
    });
    const fail = status => new Response(null, { status, headers });
    if (!['GET', 'POST'].includes(request.method)) return fail(405);
    const write = request.method === 'POST';
    const value = url.searchParams.get('count');
    const reset = local && write && value === 'reset';
    const score = write && !reset ? Number(value) : 0;
    if (write && !reset && (!Number.isInteger(score) || score < 1 || score > 16)) return fail(400);

    // A host-only, per-post cookie avoids storing IP addresses or linking articles.
    const cookie = request.headers.get('Cookie') || '';
    const id = cookie.match(/(?:^|; *)buffera_reader=([a-f0-9-]{36})(?:;|$)/)?.[1];
    if (write && !id) return fail(401);
    if (!local && (write || !id)) {
      const key = request.headers.get('CF-Connecting-IP') || 'unknown';
      if (!(await env.LIMITER.limit({ key })).success) return fail(429);
    }
    if (!id) {
      headers.set('Set-Cookie', `buffera_reader=${crypto.randomUUID()}; Path=${url.pathname}; HttpOnly; SameSite=Strict; Max-Age=31536000${local ? '' : '; Secure'}`);
    }
    const article = ctx.exports.ArticleLikes.getByName(slug);
    const result = await article.record(id || '', score, reset);
    return Response.json(result, { headers });
  },
};
