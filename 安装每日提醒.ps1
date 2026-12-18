param(
  [string]$Time = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$launcher = Join-Path $root "启动单词复习.cmd"

if (-not (Test-Path -LiteralPath $launcher)) {
  throw "找不到启动脚本：$launcher"
}

if ([string]::IsNullOrWhiteSpace($Time)) {
  $Time = Read-Host "每天几点打开复习？输入 HH:mm，例如 20:00（直接回车 = 20:00）"
  if ([string]::IsNullOrWhiteSpace($Time)) { $Time = "20:00" }
}

if ($Time -notmatch '^\d{1,2}:\d{2}$') {
  throw "时间格式应为 HH:mm，例如 20:00"
}
$parsed = [datetime]::ParseExact($Time, "H:mm", $null)
$Time = $parsed.ToString("HH:mm")

$taskName = "词研-每日复习"
$action = New-ScheduledTaskAction -Execute "cmd.exe" `
  -Argument ('/c ""{0}" --review"' -f $launcher) `
  -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
  -Settings $settings -Description "每天打开四六级单词复习" -Force | Out-Null

Write-Host ""
Write-Host "已创建每日提醒：$taskName" -ForegroundColor Green
Write-Host "每天 $Time 会自动打开浏览器和本地复习服务。"
Write-Host "如需取消，运行：.\卸载每日提醒.ps1"
Write-Host ""
Write-Host "提示：如果到点没有弹出浏览器，请检查 Windows 任务计划程序里的“$taskName”。"
