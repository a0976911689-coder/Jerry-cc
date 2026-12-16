# AI Agency Office：設定 Windows 登入後自動在背景啟動（工作排程器，不需要系統管理員權限）。
# 用法（PowerShell）：powershell -ExecutionPolicy Bypass -File scripts\windows\install-autostart.ps1
# 移除：powershell -ExecutionPolicy Bypass -File scripts\windows\install-autostart.ps1 -Uninstall
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$TaskName = 'AI Agency Office'
$App = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "已移除排程工作「$TaskName」。目前正在跑的後端不會被關掉。"
  exit 0
}

$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Node) { throw '找不到 node，請先安裝 Node.js 22.13 以上版本（https://nodejs.org）' }
$ver = (& $Node -p "process.versions.node").Trim()
if ([version]$ver -lt [version]'22.13.0') { throw "Node.js 版本 $ver 太舊，需要 22.13 以上" }

$LogDir = Join-Path $env:LOCALAPPDATA 'agency-office\logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$Log = Join-Path $LogDir 'server.log'
# 用 cmd 轉向輸出到紀錄檔；視窗隱藏
$Arg = "/c `"`"$Node`" --no-warnings `"$App\server\index.js`" >> `"$Log`" 2>&1`""
$Action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument $Arg -WorkingDirectory $App
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
# 掛掉後每分鐘重試，最多 999 次；不限制執行時間；筆電用電池也照跑
$Settings = New-ScheduledTaskSettingsSet -RestartInterval (New-TimeSpan -Minutes 1) -RestartCount 999 -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Hidden
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description 'AI Agency Office 背景服務（任務佇列、排程、每日簡報）' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Write-Host "已設定：每次登入 Windows 自動在背景啟動 AI Agency Office。"
Write-Host "紀錄檔：$Log"
Write-Host "辦公室網址：http://127.0.0.1:8787/"
Write-Host "注意：電腦關機或睡眠時任務不會執行；開機登入後會自動恢復，中斷的任務會安全重新排隊。"
