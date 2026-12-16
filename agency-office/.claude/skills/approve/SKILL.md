---
name: approve
description: 處理等待批准的任務：逐件讓老闆看完整內容後決定批准或取消。
disable-model-invocation: true
---

# /approve

1. 用 `get_daily_briefing` 或 `list_agents` 找出等待批准的任務，再用 `get_task_progress` 取得每件的完整說明。
2. 逐件把標題、負責員工、說明、驗收標準給老闆看，標示「批准後會開始執行並產生費用」。
3. 只有老闆明確說批准的任務才呼叫 `approve_task`。不要一次全部批准。

所有回答用繁體中文；資料一律以 AI Agency Office 資料庫為準。
