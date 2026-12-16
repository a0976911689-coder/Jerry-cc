---
name: office-agents
description: 查看公司員工（子代理）狀態。內建的 /agents 指令是 Claude Code 的子代理設定，這個是辦公室的員工狀態。
argument-hint: "[狀態或關鍵字]"
---

# /office-agents

1. 呼叫 `list_agents`（可帶 status 或 query：$ARGUMENTS）；沒有 MCP 工具時執行 `node integrations/claude/office-cli.mjs agents $ARGUMENTS`。
2. 先列正在工作、遇到問題的員工，再寫待命人數。沒有任務的員工是待命，不代表表現差。

所有回答用繁體中文；資料一律以 AI Agency Office 資料庫為準。
