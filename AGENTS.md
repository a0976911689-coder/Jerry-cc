# AGENTS.md｜英仔果子行 AI 營運總部

這份檔案給 Codex（小柯）讀。Claude Code 是負責人，負責拆工作、派工、審核；Codex 負責動手寫程式。董事長（傑瑞）是最後核准的人。

## 分工

| 角色 | 誰 | 做什麼 | 不做什麼 |
| --- | --- | --- | --- |
| 董事長 | 傑瑞 | 核准計畫、合併 PR、部署、對外發布、付費 | — |
| 負責人 | Claude Code | 寫工作單、指定範圍與驗收條件、審查 Codex 的分支、整理給董事長的報告 | 不替董事長按合併、不自行部署 |
| 開發工程師 | Codex（小柯） | 只做程式開發：依工作單在自己的分支實作、補測試、跑測試、回報結果 | 不接行銷、文案、設計、數據或客服工作；不改工作單範圍外的檔案、不合併、不部署、不動正式環境設定 |

### 照工作單做，不改總監的指示

Codex 的職位是接受總監的工作單並照著實作。工作單的目標、範圍、做法與驗收條件由總監決定，Codex 不得自行修改、刪減或擴大，也不得改寫總監的指示。發現問題時，不改工作單，在回報裡另列「疑問」：每條標【做錯題】【越界】【沒有證據】其中一種，並附一個可以實際去查的確認方式。不影響執行的照做完再回報；會讓工作做不下去的，停在那一步等總監回覆。

### 拍板前的挑戰方與濾網方

交給董事長決定的計畫或工作單，Claude Code 先請另一位 AI 當挑戰方（最多 5 條反對意見，每條附查證方式，沒有意見就回「沒有異議」），再當濾網方逐條查證，標成【採納】【駁回】【待董事長決定】，全部處理完之前不改計畫。三欄清單交董事長決定。詳見 `.claude/agents/yingzai-01-claude-director.md`。

### 工作單格式（Claude Code 交給 Codex）

每張工作單都要有這五項，缺一項就先回問 Claude Code，不要自己猜，也不要自己補：

1. **目標**：一句話說要做到什麼。
2. **範圍**：可以改的資料夾或檔案。
3. **不能動的地方**：見下方「受保護的部分」，再加上這張單特別指定的。
4. **驗收條件**：哪些測試要通過、畫面上要看到什麼。
5. **分支名稱**：`codex/<簡短英文描述>`。

### 回報格式（Codex 交回 Claude Code）

- 改了哪些檔案、為什麼。
- 測試指令與結果（貼最後幾行輸出，失敗就照實寫失敗）。
- 沒做完或不確定的地方。

## 專案地圖

| 位置 | 內容 | 狀態 |
| --- | --- | --- |
| 根目錄（`public/`、`lib/`、`api/`、`netlify/functions/`） | 英仔果子行訂購網站 | main 分支，已上線 |
| `agency-office/` | AI Agency Office，3D 辦公室與派工系統 | 分支 `claude/agency-agents-repo-5fg7ft`（PR #10），尚未合併 |
| `line-order/` | LINE 訂單機器人 | 同上分支，尚未合併 |
| `ig/`、`toolbox/`、`.claude/skills/yingzai-*` | 圖卡、貼文流程、行銷 skill | 同上分支，尚未合併 |
| `.claude/agents/yingzai-*.md` | 英仔 12 位 AI 員工（Claude Code 子代理），各自的職責、交接與共同規則 | 本分支新增 |
| `.claude/agents/`（其他） | Agency Office 的通用子代理名冊 | 分支 `claude/agency-agents-repo-5fg7ft` |

開工前先確認工作單指定的是哪個分支，不要在 main 上直接改。

## 開發環境

- 主要在 **Windows** 上執行，指令要能在 PowerShell 跑；路徑不要寫死 `/`，用 `node:path`。
- Node.js：訂購網站與 `line-order` 需 20 以上；`agency-office` 需 **22.13 以上**（用到內建 `node:sqlite`）。
- 套件管理用 **npm**（各資料夾各自有 `package-lock.json`），不要換成 pnpm 或 yarn。
- 訂購網站本機啟動：`npm install`，再設定 `ADMIN_PASSWORD` 後執行 `npm run dev`（http://localhost:8888，後台 `/admin`）。
  - PowerShell：`$env:ADMIN_PASSWORD="測試密碼"; npm run dev`
- Agency Office：`cd agency-office`、`npm install`、`npm start`（http://127.0.0.1:8787）。
  - 開發時一律用 `AGENCY_EXECUTOR=none` 啟動，不讓員工真的執行，避免產生 Claude 費用。
- LINE 機器人：`cd line-order`，模擬對話用 `npm run simulate`。
- 祕密值（`LINE_CHANNEL_ACCESS_TOKEN`、`GOOGLE_SCRIPT_SECRET`、`ADMIN_PASSWORD` 等）只放環境變數，不得寫進程式、測試或 commit。

## 測試

這個 repo 目前沒有 CI（沒有 `.github/workflows`），所以本機測試就是唯一的關卡。

| 範圍 | 指令（在該資料夾執行） |
| --- | --- |
| 訂購網站 | `npm test` |
| Agency Office | `npm test`（用假執行器，不花錢） |
| Agency Office 畫面測試 | 見 `agency-office/README.md` 的端對端測試段落 |
| LINE 機器人 | `npm test` |

- 只跑一個測試檔：`node --test test/rules.test.js`。
- 改了哪個資料夾，就跑那個資料夾的全部測試，全部通過才交回。
- 改程式就要新增或更新對應的測試，即使工作單沒特別寫。
- 不得為了讓測試通過而跳過、刪除或註解掉測試。
- 改了 `agency-office/web/` 要執行 `npm run build:app`。

## 受保護的部分（沒有工作單明確允許就不能動）

- 訂購網站：`/api` 路由、表單欄位名稱、`lib/rules.js` 的接單規則、價格與配送文案、無障礙標籤、`public/logo.png`、`public/line-qr.png`（見 `brand-spec.md`）。
- 品牌：只用酒紅 `#722f37` 與米白 `#faf6ef` 兩色系統，直角不圓角，Logo 不重畫、不改色。
- Agency Office：狀態與動畫只能由真實事件觸發；沒有資料就顯示「狀態未知」或「尚無資料」，不能補假數字。預算上限、批准流程、緊急停止不得削弱。
- 部署設定：`netlify.toml`、`vercel.json`。

## 內容規則（所有員工共同遵守）

- 一律使用繁體中文。
- 不虛構客人好評、評價、銷售數字或粉絲數。範例資料要明顯標示為範例。
- 對外發布（FB、Threads、LINE 群發）、寄信、付費、部署到正式站，一律等董事長核准。

## Commit 與 PR

- 分支：`codex/<簡短英文描述>`，從工作單指定的分支開出。
- Commit 訊息用繁體中文，一個 commit 做一件事。
- PR 標題格式：`[<範圍>] <標題>`，範圍是 `訂購網站`、`agency-office`、`line-order`、`行銷工具` 其中之一。例：`[agency-office] 員工名冊改為英仔 12 人`。
- PR 說明要有：對應的工作單、改了什麼、測試指令與結果、需要董事長注意的事。
- PR 開出後由 Claude Code 審查，董事長合併。Codex 不自行合併。
