<#
.SYNOPSIS
  One-Time OAuth2 Setup for Read-Only Gmail Ingestion (Career-Ops UK)
.DESCRIPTION
  Guides candidate through authorizing read-only access (https://www.googleapis.com/auth/gmail.readonly).
  All credentials (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN) are stored
  directly into the Windows DPAPI encrypted vault with zero plaintext disk exposure.
#>
[CmdletBinding()]
param(
  [string]$ClientId,
  [string]$ClientSecret,
  [string]$RefreshToken
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$DpapiScript = Join-Path $ScriptDir "dpapi-secrets.ps1"
$Scope = "https://www.googleapis.com/auth/gmail.readonly"
$RedirectUri = "http://127.0.0.1:8085"

function Read-MaskedInput([string]$PromptText) {
  $sec = Read-Host -Prompt $PromptText -AsSecureString
  if ($null -eq $sec) { return "" }
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
}

function Set-VaultSecret([string]$Name, [string]$Value) {
  Write-Host "Storing $Name in DPAPI vault (via masked stdin, zero CLI args)..."
  $Value | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $DpapiScript -Action set -Name $Name | Out-Null
  Write-Host "  -> $Name securely encrypted in DPAPI vault."
}

Write-Host "================================================================="
Write-Host "Career-Ops: Read-Only Gmail OAuth2 Setup (DPAPI Encrypted)"
Write-Host "Scope: $Scope (READ-ONLY ONLY - Send/Write Disabled)"
Write-Host "=================================================================`n"

# 1. Client ID
if (-not $ClientId) {
  $ClientId = Read-MaskedInput "1. Enter Google OAuth Client ID (masked)"
}
if ([string]::IsNullOrWhiteSpace($ClientId)) { throw "Client ID is required." }
Set-VaultSecret "GMAIL_CLIENT_ID" $ClientId.Trim()

# 2. Client Secret
if (-not $ClientSecret) {
  $ClientSecret = Read-MaskedInput "2. Enter Google OAuth Client Secret (masked)"
}
if ([string]::IsNullOrWhiteSpace($ClientSecret)) { throw "Client Secret is required." }
Set-VaultSecret "GMAIL_CLIENT_SECRET" $ClientSecret.Trim()

# 3. Refresh Token
if ($RefreshToken) {
  Set-VaultSecret "GMAIL_REFRESH_TOKEN" $RefreshToken.Trim()
  Write-Host "`nSetup completed successfully! Gmail credentials are configured in DPAPI."
  exit 0
}

Write-Host "`n-----------------------------------------------------------------"
Write-Host "Do you have an existing Refresh Token, or would you like to authorize via browser?"
Write-Host "1. Paste existing Refresh Token"
Write-Host "2. Launch Browser OAuth Flow"
$choice = Read-Host "Choose option (1 or 2)"

if ($choice -eq "1") {
  $rt = Read-MaskedInput "Paste GMAIL_REFRESH_TOKEN (masked)"
  if ([string]::IsNullOrWhiteSpace($rt)) { throw "Refresh token cannot be empty." }
  Set-VaultSecret "GMAIL_REFRESH_TOKEN" $rt.Trim()
} else {
  $authUrl = "https://accounts.google.com/o/oauth2/v2/auth?" +
    "client_id=" + [System.Uri]::EscapeDataString($ClientId.Trim()) +
    "&redirect_uri=" + [System.Uri]::EscapeDataString($RedirectUri) +
    "&response_type=code" +
    "&scope=" + [System.Uri]::EscapeDataString($Scope) +
    "&access_type=offline" +
    "&prompt=consent"

  Write-Host "`nStarting local loopback listener on $RedirectUri..."
  $listener = New-Object System.Net.HttpListener
  $listener.Prefixes.Add("$RedirectUri/")
  $listener.Start()

  Write-Host "Opening browser for authorization:`n$authUrl`n"
  Start-Process $authUrl

  Write-Host "Waiting for authorization response..."
  $context = $listener.GetContext()
  $code = $context.Request.QueryString["code"]
  
  $response = $context.Response
  $html = "<html><body><h2>Career-Ops: Authorization Received!</h2><p>You may close this tab and return to your terminal.</p></body></html>"
  $buffer = [System.Text.Encoding]::UTF8.GetBytes($html)
  $response.ContentLength64 = $buffer.Length
  $response.OutputStream.Write($buffer, 0, $buffer.Length)
  $response.OutputStream.Close()
  $listener.Stop()

  if (-not $code) { throw "Authorization failed: no code received." }
  Write-Host "Authorization code received. Exchanging for refresh token via oauth2.googleapis.com/token..."

  $tokenBody = @{
    code          = $code
    client_id     = $ClientId.Trim()
    client_secret = $ClientSecret.Trim()
    redirect_uri  = $RedirectUri
    grant_type    = "authorization_code"
  }

  $tokenRes = Invoke-RestMethod -Uri "https://oauth2.googleapis.com/token" -Method Post -Body $tokenBody
  if (-not $tokenRes.refresh_token) {
    throw "OAuth exchange failed: No refresh_token returned. Ensure prompt=consent and access_type=offline."
  }

  Set-VaultSecret "GMAIL_REFRESH_TOKEN" $tokenRes.refresh_token.Trim()
}

Write-Host "`n================================================================="
Write-Host "SUCCESS: Gmail read-only credentials are fully configured in DPAPI!"
Write-Host "Zero plaintext files stored on disk. Daily runner can now ingest alerts."
Write-Host "================================================================="
