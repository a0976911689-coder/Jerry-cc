---
name: meeting
description: 召開團隊會議（會產生 Claude 使用費，一定要先讓老闆確認）。
disable-model-invocation: true
---

# /meeting

1. 從老闆的話整理：主題、要討論的問題、與會員工（2–6 位，用 `list_agents` 確認名稱存在）、做決議的技術總監。
2. 先呼叫 `call_meeting`（不帶 confirm）取得費用預估，把預估金額告訴老闆並等他明確同意。
3. 老闆同意後才以 confirm=true 再呼叫一次。老闆沒同意就不要開會。

所有回答用繁體中文；資料一律以 AI Agency Office 資料庫為準。
