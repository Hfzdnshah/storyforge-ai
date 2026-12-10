# StoryForge AI - OPTIONAL read-only live checks.
#
# Only two requests are ever made, both GET:
#   1. ComfyUI:  GET {COMFY_URL}/system_stats      (runs only if STORYFORGE_COMFY_LIVE=1)
#   2. Zernio:   GET {ZERNIO_BASE_URL}/accounts    (runs only if STORYFORGE_ZERNIO_LIVE=1)
#
# Nothing is posted, uploaded, cancelled, interrupted or scheduled.
# Secrets come only from environment variables (ZERNIO_API_KEY). The token is never printed,
# and it is redacted from any error text. No .env file is read.
#
# Usage (PowerShell, same session):
#   $env:STORYFORGE_COMFY_LIVE = '1'
#   $env:STORYFORGE_ZERNIO_LIVE = '1'
#   $env:ZERNIO_API_KEY = '<your key>'      # set it here only; do not save it in a file
#   scripts\windows\live-checks.ps1
#
# Exit code: 0 if every enabled check passed (or nothing was enabled), 1 otherwise.
# UNVERIFIED: not yet run on Windows.

$ErrorActionPreference = 'Stop'

# Windows PowerShell 5.1 may default to older TLS. Add TLS 1.2 (does not disable certificate checks).
if ($PSVersionTable.PSVersion.Major -lt 6) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

$script:failed = $false
$script:ranAny = $false

function Write-Check {
    param([string]$Name, [string]$Status, [string]$Detail)
    if ($Status -eq 'FAIL') { $script:failed = $true }
    Write-Host ('[{0}] {1}: {2}' -f $Status, $Name, $Detail)
}

# Replace a secret value in text with a placeholder, so it never reaches the console.
function Remove-Secret {
    param([string]$Text, [string]$Secret)
    if ([string]::IsNullOrEmpty($Text) -or [string]::IsNullOrEmpty($Secret)) { return $Text }
    return $Text.Replace($Secret, '[redacted]')
}

function Test-LoopbackOrAllowed {
    param([System.Uri]$Uri)
    $loopback = @('127.0.0.1', 'localhost', '::1', '[::1]')
    if ($loopback -contains $Uri.Host) { return $true }
    $extra = @()
    if ($env:COMFY_ALLOW_HOSTS) {
        $extra = @($env:COMFY_ALLOW_HOSTS.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    }
    return ($extra -contains $Uri.Host)
}

# ---- 1. ComfyUI (read-only) ------------------------------------------------
if ($env:STORYFORGE_COMFY_LIVE -ne '1') {
    Write-Check 'comfyui' 'SKIP' 'set STORYFORGE_COMFY_LIVE=1 to enable'
}
else {
    $script:ranAny = $true
    $comfyBase = 'http://127.0.0.1:8188'
    if ($env:COMFY_URL) { $comfyBase = $env:COMFY_URL }
    $comfyBase = $comfyBase.TrimEnd('/')
    try {
        $cu = [System.Uri]$comfyBase
        if ($cu.Scheme -ne 'http' -and $cu.Scheme -ne 'https') { throw 'COMFY_URL must be http or https.' }
        if (-not (Test-LoopbackOrAllowed $cu)) {
            Write-Check 'comfyui' 'FAIL' 'host is not loopback and is not in COMFY_ALLOW_HOSTS; refusing to call it'
        }
        else {
            $stats = Invoke-RestMethod -Method Get -Uri ($comfyBase + '/system_stats') -TimeoutSec 5
            $ver = 'unknown'
            if ($stats.system -and $stats.system.comfyui_version) { $ver = [string]$stats.system.comfyui_version }
            Write-Check 'comfyui' 'PASS' ("reachable at {0}; comfyui_version={1}" -f $cu.Authority, $ver)
        }
    }
    catch {
        Write-Check 'comfyui' 'FAIL' (Remove-Secret $_.Exception.Message $env:ZERNIO_API_KEY)
    }
}

# ---- 2. Zernio account listing (read-only) ----------------------------------
if ($env:STORYFORGE_ZERNIO_LIVE -ne '1') {
    Write-Check 'zernio-accounts' 'SKIP' 'set STORYFORGE_ZERNIO_LIVE=1 to enable'
}
elseif ([string]::IsNullOrEmpty($env:ZERNIO_API_KEY)) {
    $script:ranAny = $true
    Write-Check 'zernio-accounts' 'FAIL' 'ZERNIO_API_KEY is not set in this session'
}
else {
    $script:ranAny = $true
    $zBase = 'https://api.zernio.com/v2'
    if ($env:ZERNIO_BASE_URL) { $zBase = $env:ZERNIO_BASE_URL }
    $zBase = $zBase.TrimEnd('/')
    try {
        $zu = [System.Uri]$zBase
        if ($zu.Scheme -ne 'https') {
            Write-Check 'zernio-accounts' 'FAIL' 'ZERNIO_BASE_URL must use https; refusing to send the token'
        }
        else {
            $headers = @{ Authorization = ('Bearer ' + $env:ZERNIO_API_KEY) }
            $resp = Invoke-RestMethod -Method Get -Uri ($zBase + '/accounts') -Headers $headers -TimeoutSec 20
            $accts = @($resp.data)  # v2 list envelope: { data, pagination }
            # Print counts per platform only: no usernames, no account IDs.
            $byPlatform = @($accts | Group-Object -Property platform | ForEach-Object { '{0}={1}' -f $_.Name, $_.Count })
            $summary = 'connected accounts={0}' -f $accts.Count
            if ($byPlatform.Count -gt 0) { $summary += ' (' + ($byPlatform -join ', ') + ')' }
            Write-Check 'zernio-accounts' 'PASS' $summary
        }
    }
    catch {
        $msg = Remove-Secret $_.Exception.Message $env:ZERNIO_API_KEY
        $code = ''
        try { if ($_.Exception.Response) { $code = ' HTTP ' + [int]$_.Exception.Response.StatusCode } } catch { $code = '' }
        Write-Check 'zernio-accounts' 'FAIL' ('request failed;' + $code + ' ' + $msg)
    }
}

if (-not $script:ranAny) { Write-Host 'No live checks were enabled. Nothing was called.' }
if ($script:failed) { exit 1 }
exit 0
