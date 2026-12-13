import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const source = new URL('../', import.meta.url);
const output = new URL('dist/', source);
const rawUrl = process.env.DRYWISE_THINQ_URL?.trim();
let workerUrl = '';
if (rawUrl) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('DRYWISE_THINQ_URL must be a bare HTTPS origin.');
  }
  workerUrl = url.origin;
}

await mkdir(output, { recursive: true });
const files = ['app.mjs', 'planner.mjs', 'styles.css', 'thinq.mjs', 'thinq-tracking.mjs', 'weather.mjs'];
await Promise.all(files.map((file) => copyFile(new URL(file, source), new URL(file, output))));
const html = await readFile(new URL('index.html', source), 'utf8');
await writeFile(new URL('index.html', output), html.replace('data-worker-url=""', 'data-worker-url="' + workerUrl + '"'));
