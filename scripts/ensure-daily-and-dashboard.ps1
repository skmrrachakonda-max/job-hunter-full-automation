<#
.SYNOPSIS
  Startup helper invoked on Windows user logon (zero UAC required).
  1) Starts the local Career-Ops Dashboard on 127.0.0.1:4173 if not listening.
  2) Runs run-daily-agents.ps1 once per calendar day if today's run has not completed yet.
#>
$ErrorActionPreference = 'Continue'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot  = Split-Path -Parent $ScriptDir
$DataRoot  = 'C:\CareerOpsData'
$LogsDir   = Join-Path $DataRoot 'logs'
if (-not (Test-Path $LogsDir)) { New-Item -ItemType Directory -Path $LogsDir -Force | Out-Null }

# 1. Start dashboard if port 4173 is not listening
$listening = Get-NetTCPConnection -LocalPort 4173 -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
  $nodeExe    = 'C:\Users\Admin\AppData\Roaming\Antigravity\bin\agy-node.cmd'
  $serverJs   = Join-Path $RepoRoot 'dashboard\server.mjs'
  $dashOutLog = Join-Path $LogsDir 'dashboard.log'
  $dashErrLog = Join-Path $LogsDir 'dashboard-err.log'
  $env:PORT = '4173'
  $env:CAREER_OPS_ROOT = $DataRoot
  Start-Process -FilePath $nodeExe -ArgumentList $serverJs -WindowStyle Hidden -RedirectStandardOutput $dashOutLog -RedirectStandardError $dashErrLog | Out-Null
}

# 2. Run daily orchestrator if today has not yet completed STAGE_4_BRIEF
$todayIso = (Get-Date).ToString('yyyy-MM-dd')
$dailyLog = Join-Path $LogsDir "daily-$todayIso.jsonl"
$alreadyRanToday = $false
if (Test-Path $dailyLog) {
  $raw = Get-Content $dailyLog -Raw -ErrorAction SilentlyContinue
  if ($raw -and ($raw -match '"stage":"STAGE_4_BRIEF".*"status":"COMPLETED"')) {
    $alreadyRanToday = $true
  }
}

if (-not $alreadyRanToday) {
  # Give Wi-Fi a short moment to reconnect after laptop wake/logon
  Start-Sleep -Seconds 15
  & (Join-Path $ScriptDir 'run-daily-agents.ps1')
}
