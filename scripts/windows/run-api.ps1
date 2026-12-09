# StoryForge AI - start the local API (loopback only: 127.0.0.1).
# Usage: scripts\windows\run-api.ps1 [-Port 4317] [-DataDir <path>]
# Stop with Ctrl+C. The API does not bind to any non-loopback interface.
# UNVERIFIED: not yet run on Windows.

param(
    [int]$Port = 4317,
    [string]$DataDir
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location -LiteralPath $repo

if (-not (Test-Path -LiteralPath (Join-Path $repo 'node_modules'))) {
    Write-Host 'node_modules is missing. Run scripts\windows\setup.ps1 first.' -ForegroundColor Red
    exit 1
}
if ($Port -lt 1024 -or $Port -gt 65535) {
    Write-Host "Port must be between 1024 and 65535 (got $Port)." -ForegroundColor Red
    exit 1
}

# Settings apply only to this PowerShell process.
$env:STORYFORGE_PORT = [string]$Port
if ($DataDir) { $env:STORYFORGE_DATA = $DataDir }

Write-Host "Starting API on http://127.0.0.1:$Port (data: $(if ($env:STORYFORGE_DATA) { $env:STORYFORGE_DATA } else { 'data' }))"
$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    & npm run api
    $code = $LASTEXITCODE
}
finally { $ErrorActionPreference = $prev }
exit $code
