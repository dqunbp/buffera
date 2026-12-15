import { runtime } from './runtime.js';

const api = runtime({ port: 47863, resourcePersistencePath: '.cloudflare/local' });
console.log('Local reactions:', (await api.ready).origin);
