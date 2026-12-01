<#
.SYNOPSIS
  Starts the local Career-Ops UK Visual Tracking Dashboard on 127.0.0.1:4173.
  Uses Start-Process with a hidden window and log file so it survives PowerShell
  session exit.  Call with -Stop to kill any running instance.

.PARAMETER Port
  Local port to bind (default 4173).

.PARAMETER Stop
  Kill any existing dashboard process and exit.

.PARAMETER LogFile
  Where to append stdout+stderr from the Node process.
  Defaults to C:\CareerOpsData\logs\dashboard.log
#>
[CmdletBinding()]
param(
  [int]$Port       = 4173,
  [switch]$Stop,
  [string]$LogFile = 'C:\CareerOpsData\logs\dashboard.log'
)

$ErrorActionPreference = 'Stop'
$NodeExe  = 'C:\Users\Admin\AppData\Roaming\Antigravity\bin\agy-node.cmd'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot  = Split-Path -Parent $ScriptDir
$ServerJs  = Join-Path $RepoRoot 'dashboard\server.mjs'
$PidFile   = 'C:\CareerOpsData\data\dashboard.pid'

# ── Helper: kill existing dashboard ──────────────────────────────────────────
function Stop-Dashboard {
  if (Test-Path $PidFile) {
    $existingPid = [int](Get-Content $PidFile -ErrorAction SilentlyContinue)
    if ($existingPid -gt 0) {
      $proc = Get-Process -Id $existingPid -ErrorAction SilentlyContinue
      if ($proc) {
        Stop-Process -Id $existingPid -Force -ErrorAction SilentlyContinue
        Write-Host "Stopped dashboard (pid=$existingPid)"
      }
    }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
  }
  # Also kill any stray process on port 4173
  $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  if ($conn) {
    $ownPid = ($conn | Select-Object -First 1).OwningProcess
    Stop-Process -Id $ownPid -Force -ErrorAction SilentlyContinue
    Write-Host "Killed stray process on port $Port (pid=$ownPid)"
    Start-Sleep -Seconds 1
  }
}

if ($Stop) {
  Stop-Dashboard
  Write-Host 'Dashboard stopped.'
  exit 0
}

# ── Ensure log directory exists ───────────────────────────────────────────────
$logDir = Split-Path -Parent $LogFile
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

# ── Stop any old instance first ───────────────────────────────────────────────
Stop-Dashboard

# ── Launch in background, independent of this session ────────────────────────
$env:PORT             = "$Port"
$env:CAREER_OPS_ROOT  = 'C:\CareerOpsData'

# Start-Process with -WindowStyle Hidden spawns an independent process detached from caller terminal.
$proc = Start-Process `
  -FilePath    $NodeExe `
  -ArgumentList $ServerJs `
  -WindowStyle Hidden `
  -RedirectStandardOutput $LogFile `
  -RedirectStandardError  ($LogFile -replace '\.log$', '-err.log') `
  -PassThru

$proc.Id | Out-File $PidFile -Force -Encoding ascii
Write-Host "Career-Ops Dashboard started on http://127.0.0.1:$Port (pid=$($proc.Id))"
Write-Host "Logs: $LogFile"
Write-Host "To stop: .\scripts\start-dashboard.ps1 -Stop"

# Quick health-check
Start-Sleep -Seconds 3
try {
  $r = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/applications" -TimeoutSec 4
  Write-Host "Health check OK — KPIs: $($r.kpis | ConvertTo-Json -Compress)"
} catch {
  Write-Warning "Dashboard may not be ready yet — check $LogFile for errors."
}
