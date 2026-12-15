import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runtime } from './runtime.js';

const origin = 'http://127.0.0.1:47862';
const path = '/likes/building-buffera';

function send(api, route = path, cookie = '', count, source = origin) {
  const write = count !== undefined;
  return api.dispatchFetch('http://127.0.0.1' + route + (write ? '?count=' + count : ''), {
    method: write ? 'POST' : 'GET', headers: { Origin: source, Cookie: cookie },
  });
}

async function visit(api, route) {
  const response = await send(api, route);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  const cookie = response.headers.get('Set-Cookie');
  assert.ok(cookie.includes('HttpOnly') && cookie.includes('Path=' + route + ';'));
  return cookie.split(';')[0];
}

test('one shared total, independent caps, concurrent retries and restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'buffera-test-'));
  let api = runtime({ resourcePersistencePath: dir });
  t.after(async () => {
    await api.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const a = await visit(api, path);
  const b = await visit(api, path);
  assert.notEqual(a, b);
  const results = await Promise.all([16, 4, 1, 16, 8, 8].map(n => send(api, path, a, n)).concat(send(api, path, b, 7)));
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(await (await send(api, path, a)).json(), { total: 23, mine: 16 });
  assert.deepEqual(await (await send(api, '/likes/buffera-1-5')).json(), { total: 0, mine: 0 });
  await api.dispose();
  api = runtime({ resourcePersistencePath: dir });
  assert.deepEqual(await (await send(api, path, b)).json(), { total: 23, mine: 7 });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await (await send(api, path, a, 'reset')).json(), { total: 7, mine: 0 });
  }
  assert.deepEqual(await (await send(api, path, b)).json(), { total: 7, mine: 7 });
  assert.deepEqual(await (await send(api, path, a, 1)).json(), { total: 8, mine: 1 });
});

test('only published slugs, site origin and valid scores are accepted', async t => {
  const api = runtime();
  t.after(() => api.dispose());
  const journal = JSON.parse(await readFile(new URL('../src/locales/journal/en.json', import.meta.url)));
  for (const post of Object.keys({ ...journal.blog, ...journal.guides })) await visit(api, '/likes/' + post);
  const cookie = await visit(api, path);
  for (const count of [0, -1, 2.5, 'invalid', 17]) assert.equal((await send(api, path, cookie, count)).status, 400);
  assert.equal((await send(api, path, '', 1)).status, 401);
  assert.equal((await send(api, path, cookie, 1, 'https://example.org')).status, 403);
  assert.equal((await send(api, '/likes/other')).status, 404);
  assert.deepEqual(await (await send(api, path, cookie)).json(), { total: 0, mine: 0 });
});

test('production accepts only the site and sets secure reader cookies', async t => {
  const api = runtime({ local: false });
  t.after(() => api.dispose());
  const site = 'https://buffera.app';
  assert.equal((await send(api)).status, 403);
  const response = await send(api, path, '', undefined, site);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), site);
  const cookie = response.headers.get('Set-Cookie');
  assert.match(cookie, /SameSite=Strict; .*Secure/);
  assert.deepEqual(await (await send(api, path, cookie.split(';')[0], 3, site)).json(), { total: 3, mine: 3 });
  assert.equal((await send(api, path, cookie.split(';')[0], 'reset', site)).status, 400);
});
