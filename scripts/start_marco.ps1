# Starts Marco in three windows: backend (8000), frontend (5173) and live logs,
# then opens the browser once the backend answers. Run via run_marco.bat.
param([switch]$NoBrowser)

$root = Split-Path -Parent $PSScriptRoot

function Start-MarcoWindow([string]$title, [string]$dir, [string]$command) {
    # -EncodedCommand avoids every quoting problem with paths and arguments.
    $full = "`$Host.UI.RawUI.WindowTitle = '$title'; Set-Location '$dir'; $command"
    $enc  = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($full))
    Start-Process powershell -ArgumentList '-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc
}

Write-Host 'Stopping old Marco servers on ports 8000 and 5173 (if any)...'
Get-NetTCPConnection -LocalPort 8000, 5173 -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique |
    Where-Object { $_ -gt 4 } |
    ForEach-Object { try { Stop-Process -Id $_ -Force -ErrorAction Stop } catch {} }
Start-Sleep -Seconds 1

Write-Host 'Starting backend, frontend and log windows...'
Start-MarcoWindow 'Marco Backend :8000' $root `
    "`$env:PYTHONIOENCODING = 'utf-8'; `$env:PYTHONUTF8 = '1'; & '.\.venv\Scripts\python.exe' -m uvicorn src.api.main:app --port 8000"
Start-MarcoWindow 'Marco Frontend :5173' (Join-Path $root 'marco-react') 'npm.cmd run dev'
Start-MarcoWindow 'Marco Logs' $root "& '.\scripts\watch_logs.ps1'"

Write-Host 'Waiting for the backend (about 15 s, it loads the embedding model)...'
$ready = $false
for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 2
    try { Invoke-WebRequest 'http://localhost:8000/' -UseBasicParsing -TimeoutSec 2 | Out-Null; $ready = $true; break } catch {}
}

if ($ready) {
    Write-Host 'Backend is up. Open http://localhost:5173' -ForegroundColor Green
    if (-not $NoBrowser) { Start-Process 'http://localhost:5173' }
} else {
    Write-Host 'Backend did not answer after 90 s - check the "Marco Backend" window for the error.' -ForegroundColor Red
}
