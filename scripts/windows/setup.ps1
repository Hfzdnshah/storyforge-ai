# StoryForge AI - Windows setup check.
# Checks Node.js 22+, FFmpeg/ffprobe with libx264 and aac, then runs `npm ci` and the doctor.
# It does NOT install Node.js or FFmpeg. Missing prerequisites are reported and the script exits 1.
# Compatible with Windows PowerShell 5.1 and PowerShell 7.
# UNVERIFIED: not yet run on Windows.

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location -LiteralPath $repo

# Run a native command without PowerShell turning its stderr into a terminating error.
function Invoke-Native {
    param([string]$Exe, [string[]]$Arguments)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $Exe @Arguments 2>&1 | Out-String
        return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $out }
    }
    finally { $ErrorActionPreference = $prev }
}

$problems = New-Object System.Collections.Generic.List[string]

# 1. Node.js 22 or newer
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    $problems.Add('Node.js not found on PATH. Install Node.js 22 LTS from https://nodejs.org/ and open a new PowerShell window.')
}
else {
    $nv = (Invoke-Native 'node' @('-p', 'process.versions.node')).Output.Trim()
    $major = 0
    [void][int]::TryParse(($nv.Split('.')[0]), [ref]$major)
    if ($major -lt 22) { $problems.Add("Node.js $nv found. Version 22 or newer is required.") }
    else { Write-Host "[ok] Node.js $nv" }
}

# 2. FFmpeg and ffprobe with libx264 and aac encoders
$ff = Get-Command ffmpeg -ErrorAction SilentlyContinue
$fp = Get-Command ffprobe -ErrorAction SilentlyContinue
if (-not $ff) { $problems.Add('ffmpeg not found on PATH. Install a build with libx264 and aac (for example from https://www.gyan.dev/ffmpeg/ or https://ffmpeg.org/download.html), add its bin folder to PATH, and reopen PowerShell.') }
else {
    $enc = (Invoke-Native 'ffmpeg' @('-hide_banner', '-encoders')).Output
    if ($enc -notmatch '\slibx264\s') { $problems.Add('ffmpeg is present but has no libx264 encoder. Use a build that includes libx264.') }
    else { Write-Host '[ok] ffmpeg libx264 encoder' }
    if ($enc -notmatch '\saac\s') { $problems.Add('ffmpeg is present but has no native aac encoder.') }
    else { Write-Host '[ok] ffmpeg aac encoder' }
}
if (-not $fp) { $problems.Add('ffprobe not found on PATH (it is normally shipped with ffmpeg).') }
else { Write-Host '[ok] ffprobe found' }

if ($problems.Count -gt 0) {
    Write-Host ''
    Write-Host 'Prerequisites are missing:' -ForegroundColor Yellow
    foreach ($p in $problems) { Write-Host (' - ' + $p) }
    Write-Host 'Fix the items above, then run this script again.'
    exit 1
}

# 3. Locked dependency install
if (-not (Test-Path -LiteralPath (Join-Path $repo 'package-lock.json'))) {
    Write-Host 'package-lock.json is missing; refusing to install unlocked dependencies.' -ForegroundColor Red
    exit 1
}
Write-Host 'Running npm ci (uses package-lock.json)...'
$ci = Invoke-Native 'npm' @('ci')
if ($ci.ExitCode -ne 0) {
    Write-Host $ci.Output
    Write-Host "npm ci failed (exit $($ci.ExitCode))." -ForegroundColor Red
    exit $ci.ExitCode
}
Write-Host '[ok] npm ci'

# 4. Doctor (read-only report; ComfyUI and Zernio are reported, not required)
Write-Host ''
Write-Host 'Running doctor...'
$doc = Invoke-Native 'npm' @('run', 'sf', '--', 'doctor')
Write-Host $doc.Output
if ($doc.ExitCode -ne 0) {
    Write-Host "doctor exited with $($doc.ExitCode)." -ForegroundColor Red
    exit $doc.ExitCode
}
Write-Host 'Setup check finished. Next: scripts\windows\run-api.ps1 or npm run sf -- workflow run --file tests\fixtures\m1-render.workflow.json'
exit 0
