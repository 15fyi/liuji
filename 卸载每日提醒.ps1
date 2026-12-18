$ErrorActionPreference = "Stop"
$taskName = "词研-每日复习"

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host "没有找到每日提醒任务：$taskName"
  exit 0
}

Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
Write-Host "已取消每日提醒：$taskName" -ForegroundColor Green
