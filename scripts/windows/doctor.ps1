# StoryForge AI - run the local doctor report (read-only).
# Prints the JSON from `npm run sf -- doctor` and returns its exit code.
# UNVERIFIED: not yet run on Windows.

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location -LiteralPath $repo

if (-not (Test-Path -LiteralPath (Join-Path $repo 'node_modules'))) {
    Write-Host 'node_modules is missing. Run scripts\windows\setup.ps1 first.' -ForegroundColor Red
    exit 1
}

$prev = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    & npm run sf -- doctor
    $code = $LASTEXITCODE
}
finally { $ErrorActionPreference = $prev }
exit $code
