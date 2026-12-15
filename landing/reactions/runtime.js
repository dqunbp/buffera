import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { bindings } from 'cf/config';
import { config } from './config.js';

export function runtime({ local = true, ...options } = {}) {
  const contents = readFileSync(new URL('worker.js', import.meta.url), 'utf8');
  return new Miniflare({
    workers: [{ config: {
      ...config,
      env: local ? { ...config.env, LOCAL: bindings.text('true') } : config.env,
      manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents } } },
    } }],
    host: '127.0.0.1',
    cf: false,
    telemetry: { enabled: false },
    ...options,
  });
}
