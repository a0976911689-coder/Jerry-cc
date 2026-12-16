#!/usr/bin/env node
// 把 3D 辦公室打包成單一 HTML（three.js、辦公室程式、樣式全部內嵌），給 MCP Apps 在 Claude 對話中顯示。
// MCP Apps 的沙箱預設不允許載入外部檔案，所以必須是單一檔案。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = await build({
  entryPoints: [path.join(APP, 'web', 'app', 'mcp-app.js')],
  bundle: true, format: 'iife', minify: true, write: false, target: 'es2022', legalComments: 'none',
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const css = fs.readFileSync(path.join(APP, 'web', 'styles.css'), 'utf8');
const html = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI Agency Office</title>
<style>${css}
html,body{margin:0;height:100%;background:#eef1f5;font-family:system-ui,"Noto Sans TC","Microsoft JhengHei",sans-serif;color:#1e2633}
.app{display:flex;flex-direction:column;height:640px;position:relative}
.bar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:8px 10px;background:#fff;border-bottom:1px solid #dde2ea;font-size:13px}
.bar button{border:1px solid #c9d1dd;background:#fff;border-radius:8px;padding:4px 10px;cursor:pointer;font-size:13px}
.bar button.on{background:#2f6fe0;color:#fff;border-color:#2f6fe0}
.bar .grow{flex:1}.muted{color:#6b7280;font-size:12px}
#stage{position:relative;flex:1;min-height:360px}
#welcome{background:#fff;border-bottom:1px solid #dde2ea;padding:8px 12px;max-height:260px;overflow:auto;font-size:13px}
#welcome h2{font-size:15px;margin:4px 0 8px}#welcome h3{font-size:13px;margin:6px 0 2px}
#welcome .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:4px 14px}#welcome .wide{grid-column:1/-1}
#welcome ul,#welcome ol{margin:0;padding-left:18px}
#agent{position:absolute;right:10px;top:60px;width:min(320px,80vw);background:#fff;border:1px solid #dde2ea;border-radius:12px;padding:10px 12px;z-index:5;box-shadow:0 6px 20px rgba(0,0,0,.12);font-size:13px;max-height:70%;overflow:auto}
#agent h3{margin:0 0 4px}#agent .x{float:right;border:0;background:none;font-size:18px;cursor:pointer}
.qs{display:flex;flex-wrap:wrap;gap:4px;margin:6px 0}.qs button{border:1px solid #c9d1dd;background:#f6f8fb;border-radius:14px;padding:3px 8px;font-size:12px;cursor:pointer}
.answer ul{padding-left:18px;margin:4px 0}.fallback{padding:12px;overflow:auto;height:100%}
</style></head>
<body><div class="app">
<div class="bar"><b>AI Agency Office</b>
<button data-floor="0">全部</button><button data-floor="1" class="on">1F 大廳</button><button data-floor="2">2F 研發</button><button data-floor="3">3F 商務</button>
<span class="grow"></span><span id="stats" class="muted"></span>
<button id="toggleWelcome">接待報告</button><button id="openFull">開啟完整辦公室</button></div>
<div id="welcome"></div>
<div id="stage" class="stage"></div><div id="agent" hidden></div>
<div class="bar"><span id="status" class="muted">連線中…</span></div>
</div><script>${js}</script></body></html>`;
fs.mkdirSync(path.join(APP, 'dist'), { recursive: true });
fs.writeFileSync(path.join(APP, 'dist', 'office-app.html'), html);
console.log(`已建置 dist/office-app.html（${Math.round(html.length / 1024)} KB）`);
