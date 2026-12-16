---
name: office
description: 開啟 AI Agency Office 3D 虛擬辦公室，並顯示營運秘書的接待報告。
---

# /office

1. 呼叫 agency-office MCP 的 `open_office` 工具。支援 MCP Apps 的介面會直接顯示 3D 辦公室。
2. 如果沒有 MCP 工具，改執行 `node integrations/claude/office-cli.mjs open`（會在背景啟動後端並嘗試開瀏覽器）。
3. 把接待報告原文呈現給老闆，最後附上辦公室網址。不要自行補充沒有紀錄的內容。

所有回答用繁體中文；資料一律以 AI Agency Office 資料庫為準。
