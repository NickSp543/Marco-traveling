# Restart the Marco FastAPI backend on port 8000 (used by the Stop hook).
# Kills whatever holds port 8000 (plus any stray uvicorn), then relaunches
# uvicorn detached so it survives after this script exits. Fully fail-safe.
$ErrorActionPreference = 'SilentlyContinue'

$root = 'C:\Users\nick\Desktop\Agentic_new\Marco-traveling'
$py   = Join-Path $root '.venv\Scripts\python.exe'
$log  = Join-Path $root 'logs\uvicorn.log'
$err  = Join-Path $root 'logs\uvicorn.err.log'

# 1. Kill the current listener on 8000.
$conns = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
if ($conns) {
    $conns.OwningProcess | Select-Object -Unique | ForEach-Object {
        try { Stop-Process -Id $_ -Force -ErrorAction Stop } catch {}
    }
}
# 2. Belt-and-suspenders: kill any stray uvicorn on 8000.
Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*uvicorn*8000*' } |
    ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }

Start-Sleep -Seconds 1

# 3. Relaunch detached (Start-Process survives this script exiting).
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUTF8 = '1'
Start-Process -FilePath $py `
    -ArgumentList '-m', 'uvicorn', 'src.api.main:app', '--port', '8000' `
    -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput $log -RedirectStandardError $err
