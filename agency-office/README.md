# AI Agency Office

把 `.claude/agents/` 裡的每一位子代理當成公司員工，放進一棟 3D 辦公大樓：你看得到誰在工作、做了什麼、交了什麼，也可以直接派工、開會、驗收。

畫面上的狀態、進度、花費都來自真實紀錄。沒有資料的地方顯示「狀態未知」或「尚未評估」，不會補假數字。

第一到第七階段已完成，驗收內容見 `docs/第二至七階段驗收報告.md`。部署方式和目前做不到的事見 `docs/部署與限制.md`。

## 啟動

需要 Node.js 22.13 以上（使用內建的 `node:sqlite`），以及已登入的 Claude Code 命令列 `claude`（員工實際工作靠它）。

```bash
cd agency-office
npm install        # 只會安裝 three（3D 引擎）
npm start          # http://127.0.0.1:8787
npm test           # 單元與整合測試（不花錢，用假執行器）
npm run scan       # 掃描一次，輸出盤點結果（JSON）
```

只想看畫面、不讓員工真的工作（不花錢）：`AGENCY_EXECUTOR=none npm start`

端對端畫面測試（Playwright，用假執行器，不花錢）：

```bash
E2E_TASK_MS=12000 node --no-warnings test/e2e/fake-server.mjs &   # 預設埠 8790
NODE_PATH=$(npm root -g) node test/e2e/ui.e2e.cjs docs/evidence/phase2-7
```

## V2：接到 Claude（固定入口、對話內 3D、執行長派工）

驗收結果見 `docs/V2驗收報告.md`。

**最快的用法（Claude Code）**：在 `agency-office` 資料夾開 Claude Code，就會自動：
- 執行 SessionStart Hook：沒開的後端會自動在背景啟動，並附上營運秘書的接待報告與辦公室網址。
- 載入 `.mcp.json` 的 `agency-office` 連接器（16 個工具：open_office、assign_task、approve_task、emergency_stop…）。
- 可用 Skills：`/office`、`/briefing`、`/office-agents`、`/deliveries`、`/meeting`、`/approve`。

**任何資料夾、Claude Desktop 都要能用**：

```bash
node scripts/install-claude.mjs          # 先預覽會改哪些設定（不寫入）
node scripts/install-claude.mjs --apply  # 寫入（每個檔案先備份成 .bak-時間）
node scripts/install-claude.mjs --uninstall --apply   # 移除
```

這會加上：使用者層 Hooks、`claude mcp add --scope user agency-office`、Claude Desktop 的連接器設定，以及個人 Skills。Claude Desktop 支援 MCP Apps，`open_office` 會在對話框裡顯示 3D 辦公室；Claude Code 終端機只顯示文字報告與網址。claude.ai 網頁版只能接「遠端 HTTPS」連接器，要把辦公室開放到網路上，需要老闆另外決定，目前沒有做。

**Windows**：
- 一鍵開啟：雙擊 `scripts\windows\開啟辦公室.cmd`。
- 登入後自動在背景啟動：`powershell -ExecutionPolicy Bypass -File scripts\windows\install-autostart.ps1`（移除加 `-Uninstall`）。

**執行長派工**：
- 排程「執行長每日派工」每天 07:43 由執行長（Studio Producer）讀過去 24 小時的成果，交出 `plan.json`，系統依清單建立任務。
- 標 `"plan": true` 的項目（例如各部門互相批判後的「執行長裁決」）交付後會再接下一輪，最多 4 輪；交出空清單代表全部完成。
- 每日排程派出的任務預設要老闆批准；老闆親自交辦、並授權「直接開始」的那一批不用逐件批准。
- 每日與單件預算上限照常生效。

**重新建置對話框內的介面**（改了 `web/` 之後）：`npm run build:app`

## 環境變數

| 變數 | 預設 | 用途 |
|---|---|---|
| `AGENCY_PORT` | 8787 | 伺服器埠號 |
| `AGENCY_HOST` | 127.0.0.1 | 只聽本機；要給其他裝置看才改 |
| `AGENCY_ALLOWED_HOSTS` | localhost,127.0.0.1,[::1] | 允許的網址主機名稱；改 `AGENCY_HOST` 時要一起加上 |
| `AGENCY_REPO_ROOT` | 上一層資料夾 | 儲存庫根目錄 |
| `AGENCY_AGENTS_DIR` | `../.claude/agents` | 員工名冊 |
| `AGENCY_PROJECTS_DIR` | `~/.claude/projects` | Claude Code 對話紀錄 |
| `AGENCY_DB` | `.data/office.db` | 資料庫 |
| `AGENCY_DATA_HOME` | `~/.local/share/agency-office` | 工作資料夾與私有檔的根目錄（刻意放在專案外，員工讀不到專案設定） |
| `AGENCY_WORKSPACES` | `$AGENCY_DATA_HOME/workspaces` | 每個任務的工作資料夾（交付物放這裡）；舊版 `.data/workspaces` 會在啟動時自動搬過來 |
| `AGENCY_TOKEN` | （不設） | 通行碼。設了以後要用終端機印出的網址開啟；`AGENCY_HOST` 不是本機時一定要設，否則拒絕啟動 |
| `AGENCY_SCAN_MS` | 5000 | 對話紀錄同步間隔（毫秒） |
| `AGENCY_STALE_MS` | 900000 | 執行中多久沒活動就改標「狀態未知」 |
| `AGENCY_TICK_MS` | 3000 | 調度器檢查佇列的間隔 |
| `AGENCY_EXECUTOR` | claude | `none` 代表不執行任何任務 |
| `AGENCY_CLAUDE_BIN` | claude | Claude Code 命令列路徑 |
| `AGENCY_EXECUTOR_MODEL` | （不指定） | 指定員工使用的模型 |

預算、並行數、逾時、重試次數在網頁的「設定」分頁調整，存在資料庫裡。

## 畫面

- **3D 辦公大樓**：三層樓，有接待、CEO 室、各部門、專案管理中心、會議室、休息區、伺服器機房、成果展示區。可以旋轉、縮放、平移、切換樓層、點人物、跟隨員工。每位已註冊員工都有一個 3D 人物。
- **人物動作跟著真實狀態走**：執行中（再細分搜尋資料中、撰寫中，依實際呼叫的工具判斷）、開會（搭電梯走到會議室）、等待批准、等待、完成、錯誤、待命、離線、狀態未知。
- **每日簡報**（台灣時間）：回答十個問題，並列出上次登入後的新成果，每項成果附檔案與 SHA-256。
- **員工面板**：技能、狀態、任務、歷程、錯誤、花費；可派工、下指令、要求回報、改優先順序、重跑、暫停、開會、驗收、警告、轉派。
- **任務、交付物、會議、排程、績效、通知、設定**各一個分頁。

## 狀態怎麼來的

| 來源 | 內容 |
|---|---|
| 系統派的任務 | 調度器用 `claude -p --agent <名稱>` 執行，串流輸出裡的工具呼叫決定「搜尋／撰寫」，最後一行的 `total_cost_usd` 是實際花費 |
| 對話派工 | 讀 Claude Code 對話紀錄裡的 Agent 工具呼叫與結果 |
| 交付 | 工作資料夾裡要有成果檔案才算交付；只回一段文字不算 |
| 績效 | 完成率、準時率、驗收通過率、重工、效率、協作；不看動畫、上線時間或 token。資料不足標「尚未評估」，沒有任務不代表表現差 |

## 程式結構

```
server/
  config.js       設定與環境變數
  registry.js     讀取 .claude/agents/*.md → 員工名冊、部門
  transcripts.js  解析對話紀錄 → 對話派工的狀態與最近使用的工具
  status.js       員工狀態、細分動作、公司總覽（台灣時區）
  db.js           SQLite 資料表與設定
  tasks.js        任務、交付物、通知、老闆指令
  executor.js     執行器：呼叫 claude -p，解析串流與花費
  scheduler.js    24 小時調度器：佇列、依賴、重試、預算、緊急停止、排程
  meetings.js     自動會議：觀點 → 交叉檢查 → 技術總監裁決 → 建立待批准任務
  report.js       每日簡報、績效
  monitor.js      定時同步、整合快照、通知前端
  app.js          REST API、SSE 即時推送、靜態檔案、寫入保護
  index.js        啟動入口
web/
  index.html, styles.css
  js/office3d.js  3D 辦公室（Three.js，InstancedMesh 繪製人物）
  js/layout.js    樓層、區域、座位配置
  js/main.js      各分頁、員工面板、簡報、操作
  js/api.js       API 與即時推送
test/             單元、整合、端對端測試；假執行器不花錢
docs/             驗收報告、部署與限制、截圖證據
```

## API

讀取：`GET /api/health`、`/api/snapshot`、`/api/summary`、`/api/agents`、`/api/agents/:id`、`/api/runs`、`/api/events`、`/api/tasks`、`/api/tasks/:id`、`/api/deliverables`、`/api/deliverables/:id/file`、`/api/meetings`、`/api/meetings/:id`、`/api/schedules`、`/api/report`、`/api/performance?period=day|week|month`、`/api/notifications`、`/api/settings`、`/api/stream`（SSE）。

寫入（都要帶 `X-Agency-Request: 1` 標頭，並檢查來源網址）：

| 路徑 | 動作 |
|---|---|
| `POST /api/tasks` | 派工 |
| `POST /api/tasks/:id/{approve,cancel,pause,resume,retry,priority,edit,reassign,review}` | 批准、取消、暫停、繼續、重跑、優先順序、修改、轉派、驗收 |
| `POST /api/agents/:id/{command,report,warn}` | 下指令、要求回報、警告 |
| `POST /api/meetings`、`/api/meetings/:id/cancel` | 開會、取消會議 |
| `POST /api/schedules`、`/:id/toggle`、`/:id/delete` | 排程（間隔至少 15 分鐘、每日固定時間、交付後接續） |
| `POST /api/visit`、`/api/notifications/read` | 記錄登入時間、已讀通知 |
| `POST /api/settings` | 設定（白名單驗證） |
| `POST /api/emergency-stop` | 緊急停止／解除 |

## 安全與隱私

- 預設只聽本機。要給其他裝置用，必須設 `AGENCY_TOKEN`（通行碼），否則拒絕啟動。不要直接開放到網際網路。
- 員工用 Claude Code 的限制模式（`--restricted`）執行：只有 Read、Write、Edit、Glob、Grep，檔案工具只能碰自己的工作資料夾，不能執行命令或連網，也不讀使用者與專案的設定檔。任務內容從標準輸入傳入，環境變數只給執行必要的幾個。
- 前置任務的成果以「副本」放進工作資料夾的 `_前置成果/`，下游員工改不到上游的原檔。
- 排程和會議產生的任務預設要老闆批准才執行；會議決議產生的任務**一律**要批准。批准畫面會攤開完整內容。
- 「交付後接續」排程最多接 3 層，同一件任務只觸發一次，避免排程互相觸發無限花錢。
- 網頁加了防 iframe 嵌入的標頭；寫入請求要帶自訂標頭，來源網址（含埠號）要和本站完全相同。
- 交付物一律以純文字顯示，不在本站執行。
- `.data/` 已列入 `.gitignore`，資料庫和工作資料夾不會進版本庫。
