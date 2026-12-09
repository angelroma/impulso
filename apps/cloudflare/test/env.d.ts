import type { Env as WorkerEnv } from '../src/index.ts';

declare module 'cloudflare:workers' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface ProvidedEnv extends WorkerEnv {}
}
