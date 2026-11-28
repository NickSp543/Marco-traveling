# Live, colour-coded view of logs/travel_agent.log — shows what happens in every
# LangGraph node while a request runs. Read-only: it only tails the log file.
#
#   .\scripts\watch_logs.ps1           demo view: one line per meaningful event
#   .\scripts\watch_logs.ps1 -All      everything, including DEBUG (vector guard scores, tool calls)
#   .\scripts\watch_logs.ps1 -History 200   also replay the last 200 lines first
param(
    [switch]$All,
    [int]$History = 0
)

$root = Split-Path -Parent $PSScriptRoot
$log  = Join-Path $root 'logs\travel_agent.log'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8; $Host.UI.RawUI.WindowTitle = 'Marco Logs' } catch {}
if (-not (Test-Path $log)) { New-Item -ItemType File -Path $log | Out-Null }

# logger name -> group tag
$groups = [ordered]@{
    'PIPELINE' = @('nodes', 'master_orchestrator')
    'SECURITY' = @('validator', 'cyber_agent', 'vector_guard', 'security_scorecard', 'web_supervisor', 'secure_tools', 'api_auth')
    'CACHE'    = @('cache_checker', 'semantic_cache', 'cache_store', 'cache_compression')
    'PLANNER'  = @('planner', 'context_enricher', 'plan_enricher', 'db_supervisor', 'replanning_agent', 'planner_tools',
                   'preferences_memory_agent', 'researcher_agent', 'hitl_feedback_parser')
    'AGENT'    = @('transport_agent', 'stay_agent', 'experience_agent', 'transport_web_agent', 'stay_web_agent',
                   'experience_web_agent', 'manager_web_agent')
    'QUALITY'  = @('critic', 'itinerary', 'routing')
    'LLM'      = @('token_tracker')
}
$colors = @{
    'PIPELINE' = 'Cyan'; 'SECURITY' = 'Magenta'; 'CACHE' = 'Yellow'; 'PLANNER' = 'Green'
    'AGENT' = 'DarkGreen'; 'QUALITY' = 'DarkCyan'; 'LLM' = 'DarkYellow'; 'OTHER' = 'Gray'
}
$tagOf = @{}
foreach ($g in $groups.Keys) { foreach ($n in $groups[$g]) { $tagOf[$n] = $g } }

# Demo view hides noise; -All shows everything.
$skipLoggers  = @('web_api_tools', 'tools_registry', 'task_registry')
$skipPatterns = @('outbound vetting skipped', '^cache_timing', 'geocode_place')
# Lines that mean "something was stopped" are printed in red.
$redPattern = '(?i)verdict=(?!APPROVED|SAFE)[A-Z_]+|action=block|LLM blocked|quarantin|injection detected|injection flagged|payload-splitting|egress_block|idor_blocked|vector flagged'

function Get-ShortText([string]$text, [int]$max) {
    if ($max -lt 10) { $max = 10 }
    if ($text.Length -le $max) { return $text }
    return $text.Substring(0, $max - 3) + '...'
}

function Write-LogLine([string]$line) {
    $w = 160
    try { if ($Host.UI.RawUI.WindowSize.Width -gt 0) { $w = [Math]::Max(60, $Host.UI.RawUI.WindowSize.Width - 1) } } catch {}
    $p = $line -split ' \| ', 4
    if ($p.Count -ne 4) {
        # tracebacks and other multi-line output
        if ($line.Trim()) { Write-Host (Get-ShortText $line $w) -ForegroundColor DarkGray }
        return
    }
    $time = $p[0]; $level = $p[1].Trim(); $name = $p[2].Trim(); $msg = $p[3]

    if (-not $All) {
        if ($level -eq 'DEBUG') { return }
        if ($skipLoggers -contains $name) { return }
        if ($name -eq 'timing' -and $msg -notmatch '^TIMING (node|request)\.') { return }
        foreach ($rx in $skipPatterns) { if ($msg -match $rx) { return } }
    }

    # "TIMING node.validator  712.8 ms" -> end-of-node marker
    if ($name -eq 'timing' -and $msg -match '^TIMING (\S+)\s+([\d.]+) ms') {
        $what = $Matches[1]; $ms = [double]$Matches[2]
        if ($what -eq 'request.total') {
            $bar = '==== request finished in {0:N1} s ' -f ($ms / 1000)
            Write-Host ($bar + ('=' * [Math]::Max(0, $w - $bar.Length))) -ForegroundColor White
            Write-Host ''
        } else {
            $step = $what -replace '^node\.', ''
            Write-Host ('{0}  ' -f $time) -ForegroundColor DarkGray -NoNewline
            Write-Host ('<< {0}' -f $step) -ForegroundColor White -NoNewline
            Write-Host ('  done in {0:N0} ms' -f $ms) -ForegroundColor DarkGray
        }
        return
    }

    $tag = $tagOf[$name]
    if (-not $tag) { $tag = 'OTHER' }
    $msgColor = 'Gray'
    if ($level -eq 'ERROR' -or $level -eq 'CRITICAL') { $msgColor = 'Red' }
    elseif ($level -eq 'WARNING') { $msgColor = 'Yellow' }
    elseif ($level -eq 'DEBUG') { $msgColor = 'DarkGray' }
    if ($msg -match $redPattern) { $msgColor = 'Red' }

    $prefix = '{0}  {1,-10} {2,-21} ' -f $time, "[$tag]", $name
    Write-Host $prefix -ForegroundColor $colors[$tag] -NoNewline
    Write-Host (Get-ShortText $msg ($w - $prefix.Length)) -ForegroundColor $msgColor
}

$mode = if ($All) { 'ALL lines (incl. DEBUG)' } else { 'demo view (run with -All for everything)' }
Write-Host "Marco live logs - $mode" -ForegroundColor White
Write-Host "File: $log" -ForegroundColor DarkGray
Write-Host 'Colours: ' -NoNewline -ForegroundColor DarkGray
foreach ($g in $groups.Keys) { Write-Host "$g " -NoNewline -ForegroundColor $colors[$g] }
Write-Host ''
Write-Host 'Send a message in the app and watch it flow through the graph. Ctrl+C to stop.' -ForegroundColor DarkGray
Write-Host ''

Get-Content -Path $log -Tail $History -Wait -Encoding UTF8 | ForEach-Object { Write-LogLine $_ }
