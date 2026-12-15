import { bindings, exports } from 'cf/config';

export const config = {
  name: 'buffera-reactions',
  compatibilityDate: '2026-12-08',
  exports: { ArticleLikes: exports.durableObject({ storage: 'sqlite' }) },
  env: { LIMITER: bindings.rateLimit({ namespace: '1601', simple: { limit: 120, period: 60 } }) },
};
