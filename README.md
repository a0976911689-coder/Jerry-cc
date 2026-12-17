# 英仔果子行 水果小店長（網頁版）

這個分支是遊戲上線用的版本，部署在 Cloudflare Workers（專案名稱 `jerry-cc`）。

- 遊戲檔：`public/index.html`
- 部署設定：`wrangler.jsonc`（只放靜態檔案，不需要建置）
- 推送到這個分支後，Cloudflare 會自動重新部署。
