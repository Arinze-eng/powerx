// Worker-only build; no frontend packages are needed at worker runtime.
import { build } from 'esbuild';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
if (process.argv.length !== 3) throw new Error('Usage: node scripts/build-analog-worker.mjs OUTPUT_DIRECTORY');
const out = resolve(process.argv[2]);
await mkdir(out, { recursive: true });
await build({
  absWorkingDir: root, entryPoints: ['src/offline/analogSnapshot.ts'], bundle: true,
  platform: 'node', target: 'node24', format: 'esm', outfile: resolve(out, 'analogSnapshot.mjs'),
  define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
});
await build({
  absWorkingDir: root, entryPoints: ['src/offline/unoResistiveCosim.ts'], bundle: true,
  platform: 'node', target: 'node24', format: 'esm', outfile: resolve(out, 'unoResistiveCosim.mjs'),
  define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
});
await build({
  absWorkingDir: root, entryPoints: ['src/offline/savedUnoCosim.ts'], bundle: true,
  platform: 'node', target: 'node24', format: 'esm', outfile: resolve(out, 'savedUnoCosim.mjs'),
  define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
});
await cp(resolve(root, 'public/wasm/ngspice-interactive'), resolve(out, 'ngspice'), { recursive: true });
const { components } = JSON.parse(await readFile(resolve(root, 'public/components-metadata.json'), 'utf8'));
await writeFile(resolve(out, 'ratings.json'), JSON.stringify(Object.fromEntries(
  components.filter((part) => part.ratings).map(({ id, name, ratings }) => [id, { name, ratings }]),
)));
