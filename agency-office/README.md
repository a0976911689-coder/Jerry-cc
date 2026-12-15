# AI Agency Office

把 `.claude/agents/` 裡的每一位子代理當成公司員工，用真實執行紀錄呈現「誰在工作、做了什麼、交付了什麼」。

目前完成：**第一階段，讀取子代理名冊 + 真實狀態監控**。3D 辦公室在第二階段，見 `docs/開發路線圖.md`。

## 啟動

需要 Node.js 22.13 以上（使用內建的 `node:sqlite`，不需要安裝任何套件）。

```bash
cd agency-office
npm start          # http://127.0.0.1:8787
npm test           # 執行全部測試
npm run scan       # 掃描一次，輸出盤點結果（JSON）
```

可用環境變數：

| 變數 | 預設 | 用途 |
|---|---|---|
| `AGENCY_PORT` | 8787 | 伺服器埠號 |
| `AGENCY_HOST` | 127.0.0.1 | 只聽本機；要給其他裝置看才改 |
| `AGENCY_ALLOWED_HOSTS` | localhost,127.0.0.1,[::1] | 允許的網址主機名稱；改 `AGENCY_HOST` 時要一起加上 |
| `AGENCY_AGENTS_DIR` | `../.claude/agents` | 員工名冊 |
| `AGENCY_PROJECTS_DIR` | `~/.claude/projects` | Claude Code 對話紀錄 |
| `AGENCY_DB` | `.data/office.db` | 工作紀錄資料庫 |
| `AGENCY_SCAN_MS` | 5000 | 同步間隔（毫秒） |
| `AGENCY_STALE_MS` | 900000 | 執行中的任務多久沒活動就改標「狀態未知」 |

## 狀態怎麼來的

| 狀態 | 判斷依據 |
|---|---|
| 執行中 | 紀錄裡有派工（Agent 工具呼叫），還沒有結果，且最近 15 分鐘內有活動 |
| 今日已交付 | 最近一次任務已完成，完成時間是台灣時間今天 |
| 異常 | 最近一次任務失敗或被中斷 |
| 狀態未知 | 有派工、沒有結果、而且超過 15 分鐘沒有任何活動 |
| 待命 | 沒有進行中的任務 |

「離線」「等待批准」「今日成本」目前沒有資料來源，畫面上顯示「尚未串接」，不顯示假數字。

## 程式結構

```
server/
  config.js       設定
  registry.js     讀取 .claude/agents/*.md → 員工名冊、部門
  transcripts.js  解析對話紀錄 → 每次派工的真實狀態
  status.js       員工狀態與公司總覽（台灣時區）
  db.js           SQLite：runs、狀態變化 events、每次掃描 scans
  monitor.js      定時掃描、寫入資料庫、通知前端
  app.js          REST API + SSE 即時推送 + 靜態檔案
  index.js        啟動入口
  cli-scan.js     單次盤點
web/              監控儀表板（第一階段為 2D，第二階段換 3D 辦公室）
test/             測試（假資料涵蓋完成、失敗、背景執行、逾時、壞資料）
docs/             階段驗收報告與路線圖
```

## API（第一階段全部唯讀）

| 路徑 | 內容 |
|---|---|
| `GET /api/summary` | 公司總覽數字 |
| `GET /api/agents` | 所有員工與狀態 |
| `GET /api/agents/:id` | 單一員工詳情與執行紀錄 |
| `GET /api/runs` | 最近 200 筆派工紀錄 |
| `GET /api/events` | 最近 50 筆狀態變化 |
| `GET /api/stream` | SSE 即時推送（`snapshot`、`changes`） |
| `GET /api/health` | 健康檢查 |

## 隱私

對話紀錄可能有私人內容。伺服器預設只聽本機（127.0.0.1）；只保存任務說明和最多 160 字的交付摘要，不保存完整提示詞。`.data/` 已列入 `.gitignore`，資料庫不會進版本庫。
