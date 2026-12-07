import { copyFile, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

await mkdir('dist',{recursive:true});
await copyFile('public/index.html','dist/index.html');
await build({
  entryPoints:['web/app.tsx'],
  bundle:true,
  outfile:'dist/app.js',
  loader:{'.woff2':'file','.woff':'file'},
  define:{__HOSTED_PREVIEW__:'true','process.env.NODE_ENV':'"production"'}
});
