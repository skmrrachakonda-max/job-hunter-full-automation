<#
.SYNOPSIS
  Registers or validates the Windows Scheduled Task for Career-Ops
.PARAMETER ValidateOnly
  Validates XML schema and paths without registering with schtasks (default: $true).
.PARAMETER ForceRegister
  Registers the task with Windows Task Scheduler (only run when explicitly confirmed).
#>
param(
  [switch]$ValidateOnly = $true,
  [switch]$ForceRegister
)

$ErrorActionPreference = 'Stop'
$TaskName = "CareerOpsDailyTask"
$XmlPath  = "C:\career-ops\scripts\CareerOpsDailyTask.xml"
$PsScript = "C:\career-ops\scripts\run-daily-agents.ps1"

Write-Host "Validating Windows Task Scheduler specification..."
if (-not (Test-Path $XmlPath)) {
  throw "Missing Task Scheduler XML specification at $XmlPath"
}
if (-not (Test-Path $PsScript)) {
  throw "Missing orchestrator PowerShell script at $PsScript"
}

# Parse XML to validate structure
[xml]$taskXml = Get-Content -Path $XmlPath
$trigger = $taskXml.Task.Triggers.CalendarTrigger
$settings = $taskXml.Task.Settings
$action = $taskXml.Task.Actions.Exec

Write-Host "  Task XML Schema: OK"
Write-Host "  StartBoundary:   $($trigger.StartBoundary)"
Write-Host "  Batteries Policy: DisallowStartIfOnBatteries=$($settings.DisallowStartIfOnBatteries)"
Write-Host "  Time Limit:      $($settings.ExecutionTimeLimit)"
Write-Host "  Instance Policy: $($settings.MultipleInstancesPolicy)"
Write-Host "  Action Command:  $($action.Command) $($action.Arguments)"

if ($ForceRegister) {
  Write-Host "`nRegistering task '$TaskName' with schtasks.exe..."
  & schtasks.exe /Create /TN "$TaskName" /XML "$XmlPath" /F
  if ($LASTEXITCODE -ne 0) {
    throw "schtasks.exe failed with exit code $LASTEXITCODE (try running from an Administrator PowerShell if modifying existing scheduled tasks)."
  }
  Write-Host "Task '$TaskName' successfully registered!"
} else {
  Write-Host "`nValidation PASSED. Task is ready for registration (use -ForceRegister when approved)."
}
