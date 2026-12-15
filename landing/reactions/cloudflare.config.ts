import { defineConfig } from 'cf/config';
import * as entrypoint from './worker.js' with { type: 'cf-worker' };
import { config } from './config.js';

export default defineConfig({
  worker: { ...config, entrypoint, domains: ['likes.buffera.app'] },
});
