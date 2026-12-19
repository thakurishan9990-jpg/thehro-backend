// Bundles src/edge.ts (+ all deps) into one ESM file Supabase Edge Functions can run.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/edge.ts'],
  outfile: 'supabase/functions/api/index.js',
  bundle: true,
  platform: 'node', // Deno provides node: built-ins (crypto, net, tls) used by postgres.js
  format: 'esm',
  target: 'es2022',
  minify: false,
  sourcemap: false,
  // Lets bundled CommonJS packages call require() for node built-ins under Deno.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'info',
});
