// 把 index.html 的動畫逐格截圖，交給 ffmpeg 輸出成 MP4（1080×1920、30fps）。
// 用法：cd video/baibai-basket && npm install && node render.mjs [輸出檔名] [--frames=N]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
// 用 require 讀取 playwright，這樣全域安裝（NODE_PATH）或本資料夾安裝都找得到
const { chromium } = createRequire(import.meta.url)('playwright');

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
const OUT = args.find(a => !a.startsWith('--')) || join(ROOT, 'output', '拜拜禮籃去哪找.mp4');
const maxFrames = Number((args.find(a => a.startsWith('--frames=')) || '').split('=')[1]) || Infinity;

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.woff': 'font/woff' };
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  try {
    const body = await readFile(join(ROOT, path === '/' ? 'index.html' : path));
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
}).listen(0);
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
await page.goto(`http://127.0.0.1:${port}/index.html?render`, { waitUntil: 'networkidle' });
await page.evaluate(() => document.fonts.ready);
const { FPS, DURATION } = await page.evaluate(() => window.VIDEO);
const total = Math.min(Math.round(FPS * DURATION), maxFrames);

await import('node:fs').then(fs => fs.mkdirSync(join(OUT, '..'), { recursive: true }));
const ff = spawn('ffmpeg', [
  '-y', '-loglevel', 'error',
  '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'png', '-i', '-',
  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
  '-map', '0:v', '-map', '1:a', '-shortest',
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-profile:v', 'high',
  '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', OUT,
], { stdio: ['pipe', 'inherit', 'inherit'] });
const done = new Promise((ok, bad) => ff.on('close', c => (c === 0 ? ok() : bad(new Error('ffmpeg exit ' + c)))));

const started = Date.now();
for (let i = 0; i < total; i++) {
  await page.evaluate(t => window.seek(t), i / FPS);
  const png = await page.screenshot({ type: 'png' });
  if (!ff.stdin.write(png)) await new Promise(r => ff.stdin.once('drain', r));
  if (i % 150 === 0) console.log(`第 ${i}/${total} 格（${((Date.now() - started) / 1000).toFixed(0)} 秒）`);
}
ff.stdin.end();
await done;
await browser.close();
server.close();
console.log('完成：' + OUT);
