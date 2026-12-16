# AI Agency Office｜公司營運規範

這個資料夾是老闆的 AI 虛擬公司。每次開啟工作階段時，SessionStart Hook 會檢查後端與資料庫，並附上營運秘書的接待報告。

## 回答原則
- 一律使用繁體中文。
- 公司狀態、員工狀態、成本、成果，全部以 AI Agency Office 資料庫為準（`agency-office` MCP 工具或 `node integrations/claude/office-cli.mjs`）。沒有紀錄就說「未記錄」，不推測、不美化。
- 子代理「結束執行」不等於「任務驗收通過」，兩者要分開說。
- 沒有被分派工作的員工是「待命」，不能說他偷懶或表現差。

## 花錢與高風險操作
- 會產生 Claude 使用費的動作：批准任務（`approve_task`）、召開會議（`call_meeting` 加 confirm）、退回重做（`review_deliverable` reject）。一定要先讓老闆看過內容並明確同意。
- 從對話建立的任務（`assign_task`）一律先進「等待批准」。
- 不得自行調高預算、新增付費服務、公開私人資料，或把服務開放到本機以外。
- 緊急停止（`emergency_stop`）隨時可以用。

## 常用指令
- `/office` 開啟辦公室　`/briefing` 每日簡報　`/office-agents` 員工狀態（內建的 `/agents` 是 Claude Code 自己的指令，所以改名）
- `/deliveries` 交付成果　`/meeting` 召開會議　`/approve` 處理批准事項

## 開發規則
- 修改前先確認 `npm test` 通過；修改後再跑一次，並更新 `docs/`。
- 員工資料來自 `../.claude/agents/`，不得以虛構員工取代。
- 動畫只能由真實事件（任務狀態、執行紀錄、Hooks 事件）觸發。
