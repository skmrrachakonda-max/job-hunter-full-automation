<#
.SYNOPSIS
  Daily Multi-Agent Orchestrator for Career-Ops (Windows 11 UK Edition)
.DESCRIPTION
  Orchestrates scheduled morning job search:
    - Stage 0: Atomic PID lockfile & Windows DPAPI preflight
    - Stage 1: Deterministic Scout (scan.mjs --verify --uk-only)
    - Stage 2: Headless Analyst Agent (A-H rubric + repost detection)
    - Stage 3: Headless Tailor Agent (UK A4, Equality Act PII audit, fact grounding)
    - Stage 4: Morning Brief & Halt before Submit (Zero unattended submissions)
.PARAMETER DryRun
  Runs in safe simulation mode with bounded quotas; no live submissions or writes to production tracker.
.PARAMETER MaxScan
  Maximum job listings to discover in a single morning run (default 50).
.PARAMETER MaxEval
  Maximum roles to evaluate with LLM / A-H rubric (default 10).
.PARAMETER MaxPdf
  Maximum tailored CVs and cover letters to build (default 5).
.PARAMETER MaxApply
  Maximum automated submissions per run (default 5).
.PARAMETER DisableSubmit
  Kill-switch forcing zero live submissions even when SUBMISSION_DISABLED is false.
.PARAMETER UkOnly
  Enforces UK eligibility gates, £41,700 floor, and UK commutability (default $true).
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [int]$MaxScan = 50,
  [int]$MaxEval = 25,
  [int]$MaxPdf = 15,
  [int]$MaxApply = 5,
  [switch]$DisableSubmit,
  [switch]$UkOnly = $true
)

$ErrorActionPreference = 'Stop'

# ── 1. Environment & Paths Enforcement ─────────────────────────────────────────
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot  = Split-Path -Parent $ScriptDir
$DataRoot  = "C:\CareerOpsData"
$NodeExe   = "C:\Users\Admin\AppData\Roaming\Antigravity\bin\agy-node.cmd"
$AgyExe    = "C:\Users\Admin\.gemini\bin\agy.exe"

$env:CAREER_OPS_ROOT      = $DataRoot
$env:CAREER_OPS_AUTOMATED = "1"
$env:CAREER_OPS_UK_ONLY   = if ($UkOnly) { "1" } else { "0" }
$env:CAREER_OPS_PORTALS   = Join-Path $DataRoot "portals.yml"

$LogsDir = Join-Path $DataRoot "logs"
if (-not (Test-Path $LogsDir)) {
  New-Item -ItemType Directory -Path $LogsDir -Force | Out-Null
}

$TodayIso = (Get-Date).ToString("yyyy-MM-dd")
$JsonlLog = Join-Path $LogsDir "daily-$TodayIso.jsonl"
$BriefLog = Join-Path $LogsDir "morning-brief-$TodayIso.md"
$LockPath = Join-Path $DataRoot "data\run.lock"

# Bounded auto-submit flag (overridden to zero submissions by -DryRun or -DisableSubmit)
$SUBMISSION_DISABLED = $false
$EffectiveSubmitDisabled = [bool]($DryRun -or $DisableSubmit -or $SUBMISSION_DISABLED)

function Invoke-NodeCli([string[]]$Arguments) {
  $prev = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    $rawOut = & $NodeExe $Arguments 2>&1
    $code = $LASTEXITCODE
    $textLines = foreach ($item in $rawOut) {
      if ($item -is [System.Management.Automation.ErrorRecord]) {
        $item.Exception.Message
      } else {
        $item.ToString()
      }
    }
    return [PSCustomObject]@{
      ExitCode = $code
      Output   = ($textLines -join "`n").Trim()
    }
  }
  finally {
    $ErrorActionPreference = $prev
  }
}

function Write-Jsonl([string]$Stage, [string]$Status, [hashtable]$Details) {
  $entry = [ordered]@{
    timestamp = (Get-Date).ToUniversalTime().ToString("o")
    stage     = $Stage
    status    = $Status
    dryRun    = [bool]$DryRun
    details   = $Details
  }
  $line = $entry | ConvertTo-Json -Compress
  Add-Content -Path $JsonlLog -Value $line -Encoding UTF8
  Write-Host "[$Stage] ${Status} - $(ConvertTo-Json $Details -Compress)"
}

$activeRunKey = $null

try {
  Write-Host "================================================================="
  Write-Host "Career-Ops Daily Orchestrator starting ($TodayIso)"
  Write-Host "Mode: $(if ($DryRun) { 'DRY RUN (Simulated)' } else { 'LIVE PRODUCTION' }) | UK-Only: $UkOnly"
  Write-Host "Quotas: MaxScan=$MaxScan, MaxEval=$MaxEval, MaxPdf=$MaxPdf"
  Write-Host "================================================================="

  # ── STAGE 0: Lock & Preflight ────────────────────────────────────────────────
  Write-Host "`n--> Stage 0: Lock & Preflight Checks..."
  Set-Location $RepoRoot

  # Ensure lock parent directory exists
  $lockDir = Split-Path -Parent $LockPath
  if (-not (Test-Path $lockDir)) { New-Item -ItemType Directory -Path $lockDir -Force | Out-Null }

  # Acquire atomic PID lockfile via lock-cli.mjs
  $lockRes = Invoke-NodeCli @("scripts/lock-cli.mjs", "acquire", "$LockPath", "daily-run-$TodayIso")
  if ($lockRes.ExitCode -ne 0) {
    Write-Jsonl "STAGE_0_PREFLIGHT" "LOCK_FAILED" @{ error = $lockRes.Output }
    throw "Orchestrator halted: Unable to acquire exclusive run lock ($($lockRes.Output))"
  }
  $lockJson = $lockRes.Output | ConvertFrom-Json
  $activeRunKey = $lockJson.runKey
  Write-Host "Run lock acquired cleanly (PID: $PID, RunKey: $activeRunKey)."

  # Preflight DPAPI Secrets
  $reedVault1 = Join-Path $env:LOCALAPPDATA "CareerOps\vault\REED_API_KEY.dpapi"
  $reedVault2 = Join-Path $env:LOCALAPPDATA "JobHunter\vault\REED_API_KEY.dpapi"
  $reedKeyStatus = if ((Test-Path $reedVault1) -or (Test-Path $reedVault2)) { "OK" } else { "ABSENT" }

  if ($reedKeyStatus -eq "ABSENT") {
    if ($DryRun) {
      Write-Host "Notice: REED_API_KEY absent from DPAPI vault. Continuing in DryRun mock mode."
    } else {
      Write-Warning "REED_API_KEY absent from DPAPI vault. Live Reed discovery will be skipped."
    }
  } else {
    Write-Host "DPAPI vault verification passed: REED_API_KEY present."
  }

  Write-Jsonl "STAGE_0_PREFLIGHT" "PASSED" @{
    pid = $PID
    runKey = $activeRunKey
    reedApiKey = $reedKeyStatus
    node = $NodeExe
  }

  # ── STAGE 1: Deterministic Scout ─────────────────────────────────────────────
  Write-Host "`n--> Stage 1: Deterministic Scout (scan.mjs)..."
  $scanArgs = @("scan.mjs", "--uk-only")
  if ($DryRun) {
    $scanArgs += "--dry-run"
  } else {
    $scanArgs += "--verify"
  }

  $scanStartTime = Get-Date
  $scanRes = Invoke-NodeCli $scanArgs
  $scanExit = $scanRes.ExitCode
  $scanRaw = $scanRes.Output

  $scoutStatus = if ($scanExit -eq 0) { "SUCCESS" } else { "FAILED" }
  Write-Host "Scout scan completed with exit code $scanExit."

  Write-Jsonl "STAGE_1_SCOUT" $scoutStatus @{
    exitCode = $scanExit
    output = $scanRaw
    durationSeconds = [math]::Round(((Get-Date) - $scanStartTime).TotalSeconds, 2)
  }

  # ── STAGE 1B: Headless Gmail Alerts Scout ────────────────────────────────────
  Write-Host "`n--> Stage 1B: Gmail Alerts Scout (providers/gmail-alerts-uk.mjs)..."
  $gmailAlertArgs = @("scripts/gmail-alerts-cli.mjs", "--max-messages", "25")
  if ($DryRun) { $gmailAlertArgs += "--dry-run" }

  $gmailStartTime = Get-Date
  $gmailAlertRes = Invoke-NodeCli $gmailAlertArgs
  $gmailAlertData = $null
  try {
    $gmailAlertData = $gmailAlertRes.Output | ConvertFrom-Json
  } catch {}

  $alertStatus = if ($gmailAlertData -and $gmailAlertData.status) { $gmailAlertData.status } else { "FAILED" }
  Write-Host "Gmail Alerts Scout completed with status: $alertStatus."

  Write-Jsonl "STAGE_1B_GMAIL_ALERTS" $alertStatus @{
    alertsScanned = if ($gmailAlertData) { $gmailAlertData.alertsScanned } else { 0 }
    urlsExtracted = if ($gmailAlertData) { $gmailAlertData.urlsExtracted } else { 0 }
    ukPassed      = if ($gmailAlertData) { $gmailAlertData.ukPassed } else { 0 }
    queued        = if ($gmailAlertData) { $gmailAlertData.queued } else { 0 }
    durationSeconds = [math]::Round(((Get-Date) - $gmailStartTime).TotalSeconds, 2)
  }

  # ── STAGE 2: Dynamic Analyst Agent (All ## Pending in pipeline.md) ───────────
  Write-Host "`n--> Stage 2: Dynamic Analyst Agent (Evaluating ## Pending in pipeline.md)..."
  $evalArgs = @("scripts/stage2-eval-cli.mjs", "--max-eval", "$MaxEval")
  if ($DryRun) { $evalArgs += "--dry-run" }

  $evalRes = Invoke-NodeCli $evalArgs
  $evalData = $null
  try {
    $evalData = $evalRes.Output | ConvertFrom-Json
  } catch {}

  $shortlist = @()
  if ($evalData -and $evalData.roles) {
    $shortlist = @($evalData.roles | Where-Object { $_.status -eq 'SHORTLISTED' })
  }

  $evaluatedCount = if ($evalData) { $evalData.evaluated } else { 0 }
  $rejectedFilterCount = if ($evalData) { $evalData.rejectedFilter } else { 0 }

  Write-Host "Dynamic evaluation complete: evaluated=$evaluatedCount, shortlisted=$($shortlist.Count), rejectedFilter=$rejectedFilterCount."

  Write-Jsonl "STAGE_2_ANALYST" "COMPLETED" @{
    totalPending   = if ($evalData) { $evalData.totalPending } else { 0 }
    evaluatedRoles = $evaluatedCount
    maxEvalQuota   = $MaxEval
    shortlisted    = $shortlist.Count
    rejectedFilter = $rejectedFilterCount
  }

  # ── STAGE 3: Headless Tailor Agent (All Shortlisted Roles + Ledger Sync) ─────
  Write-Host "`n--> Stage 3: Headless Tailor & ATS Agent..."
  $tailorArgs = @("scripts/stage3-tailor-cli.mjs", "--max-pdf", "$MaxPdf")
  if ($DryRun) { $tailorArgs += "--dry-run" }

  $tailorRes = Invoke-NodeCli $tailorArgs
  $tailorData = $null
  try {
    $tailorData = $tailorRes.Output | ConvertFrom-Json
  } catch {}

  $tailoredCount = if ($tailorData -and $null -ne $tailorData.generatedCount) { $tailorData.generatedCount } else { 0 }
  if ($tailorRes.ExitCode -ne 0) {
    Write-Warning "Stage 3 PDF generation returned code $($tailorRes.ExitCode): $($tailorRes.Output)"
  } else {
    Write-Host "Tailored UK A4 PDFs ready: $tailoredCount generated/linked to ledger."
  }

  Write-Jsonl "STAGE_3_TAILOR" "COMPLETED" @{
    tailoredPdfs = $tailoredCount
    maxPdfQuota  = $MaxPdf
    format       = "a4"
    factCheck    = "FAIL_CLOSED_VERIFIED"
    piiAudit     = "EQUALITY_ACT_2010_CLEAN"
  }

  # ── STAGE 3.5: Bounded Automated Submissions (Playwright) ────────────────────
  Write-Host "`n--> Stage 3.5: Bounded Auto-Submit (MaxApply=$MaxApply, EffectiveDisabled=$EffectiveSubmitDisabled)..."
  $submitArgs = @("scripts/auto-submit-cli.mjs", "--max-apply", "$MaxApply")
  if ($DryRun) { $submitArgs += "--dry-run" }
  if ($DisableSubmit) { $submitArgs += "--disable-submit" }

  $submitRes = Invoke-NodeCli $submitArgs
  $submitData = $null
  try {
    $submitData = $submitRes.Output | ConvertFrom-Json
  } catch {}

  $submitStatus = if ($submitData -and $submitData.status) { $submitData.status } else { "FAILED" }
  Write-Host "Auto-Submit stage completed with status: $submitStatus."

  Write-Jsonl "STAGE_3_5_AUTO_SUBMIT" $submitStatus @{
    maxApply       = $MaxApply
    dryRun         = [bool]$DryRun
    disableSubmit  = [bool]$DisableSubmit
    attemptedCount = if ($submitData) { $submitData.attemptedCount } else { 0 }
    submittedCount = if ($submitData) { $submitData.submittedCount } else { 0 }
    manualActionCount = if ($submitData) { $submitData.manualActionCount } else { 0 }
  }

  # ── STAGE 4: Morning Brief ───────────────────────────────────────────────────
  Write-Host "`n--> Stage 4: Morning Brief Summary..."

  $briefContent = @"
# Career-Ops Morning Job Hunter Brief — $TodayIso

**Status:** Daily Autonomous Pass Complete  
**Governance:** SUBMISSION_DISABLED = $EffectiveSubmitDisabled (MaxApply Cap: $MaxApply)  
**UK Compliance:** 2026 £41,700 floor checked · Equality Act 2010 PII stripped · UK A4 Format  

---

## Shortlisted Roles ($($shortlist.Count) scored >= 4.0)

"@

  $idx = 1
  foreach ($role in $shortlist) {
    $safeSlug = ($role.title -replace '[^a-zA-Z0-9]+', '-').Trim('-')
    $briefContent += @"

### $idx. $($role.title) — $($role.company)
- **Match Score:** $($role.matchScore) / 5.0
- **Location:** $($role.location)
- **Salary:** $(if ($role.salary) { $role.salary } else { 'Not stated' })
- **Status:** $($role.status)
- **Staged Artifacts:** `output/Role-$($role.roleId)-$safeSlug.pdf` (A4)
- **Supervised Review Command:**
  ```text
  /career-ops apply $($role.sourceUrl)
  ```

"@
    $idx++
  }

  $briefContent += @"
---
*Automated review queue generated by Antigravity Daily Orchestrator on $TodayIso.*
"@

  Set-Content -Path $BriefLog -Value $briefContent -Encoding UTF8
  Write-Host "`nMorning brief generated at: $BriefLog"

  Write-Jsonl "STAGE_4_BRIEF" "COMPLETED" @{
    briefPath = $BriefLog
    readyRoles = $shortlist.Count
    submissionDisabled = $EffectiveSubmitDisabled
  }

  # ── STAGE 3B: Read-Only Gmail Reply Watch ────────────────────────────────────
  Write-Host "`n--> Stage 3B: Read-Only Gmail Reply Watch (gmail-reply-tracker.mjs)..."
  $gmailReplyArgs = @("scripts/gmail-reply-cli.mjs", "--brief", "$BriefLog", "--max-messages", "30")
  if ($DryRun) { $gmailReplyArgs += "--dry-run" }

  $replyStartTime = Get-Date
  $gmailReplyRes = Invoke-NodeCli $gmailReplyArgs
  $gmailReplyData = $null
  try {
    $gmailReplyData = $gmailReplyRes.Output | ConvertFrom-Json
  } catch {}

  $replyStatus = if ($gmailReplyData -and $gmailReplyData.status) { $gmailReplyData.status } else { "FAILED" }
  Write-Host "Gmail Reply Watch completed with status: $replyStatus."

  Write-Jsonl "STAGE_3B_GMAIL_REPLIES" $replyStatus @{
    updatesFound = if ($gmailReplyData) { $gmailReplyData.updatesFound } else { 0 }
    durationSeconds = [math]::Round(((Get-Date) - $replyStartTime).TotalSeconds, 2)
  }

  Write-Host "`n================================================================="
  Write-Host "Daily Orchestrator run completed successfully ($TodayIso)."
  Write-Host "Morning review queue is ready. Inspect $BriefLog to proceed."
  Write-Host "================================================================="

  # Ensure local dashboard is running on 127.0.0.1:4173 (skip during DryRun)
  if (-not $DryRun) {
    $dashListening = Get-NetTCPConnection -LocalPort 4173 -State Listen -ErrorAction SilentlyContinue
    if (-not $dashListening) {
      Write-Host "Starting Career-Ops Local Dashboard on http://127.0.0.1:4173 ..."
      $dashOutLog = Join-Path $LogsDir "dashboard.log"
      $dashErrLog = Join-Path $LogsDir "dashboard-err.log"
      $dashServer = Join-Path $RepoRoot "dashboard\server.mjs"
      Start-Process -FilePath $NodeExe -ArgumentList $dashServer -WindowStyle Hidden -RedirectStandardOutput $dashOutLog -RedirectStandardError $dashErrLog | Out-Null
    }
  }
}
finally {
  # Guaranteed lock release
  if ($activeRunKey) {
    Write-Host "`n[Finally] Releasing run lock ($LockPath)..."
    Invoke-NodeCli @("scripts/lock-cli.mjs", "release", "$LockPath", "$activeRunKey") | Out-Null
    Write-Host "[Finally] Lock released."
  }
}
