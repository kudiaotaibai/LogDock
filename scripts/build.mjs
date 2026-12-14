import { build } from 'esbuild';
import { readFile, mkdir, writeFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
const page = await readFile('src/index.html', 'utf8');
const header = await readFile('src/header.html', 'utf8');
await writeFile('dist/index.html', page.replace('<!-- header -->', header));
await build({
  entryPoints: ['src/main.ts', 'src/main.css'], outdir: 'dist', target: 'es2022',
  bundle: true, minify: true, legalComments: 'eof', charset: 'utf8',
});
