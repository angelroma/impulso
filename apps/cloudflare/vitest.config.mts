import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // Tests run as a local server with the development sign-in, never Cloudflare Access.
        bindings: {
          PUBLIC_URL: 'http://localhost:8787',
          DEV_USER_EMAIL: 'dev@impulso.test',
        },
      },
    }),
  ],
  // The first call in a file starts the runtime, which is slow on a busy machine.
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000 },
});
