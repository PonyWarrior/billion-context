# Runs scripts/bench-proxy-request.ts against a FRESH copy of the bench sessions dir, every root hermetic.
# Usage: powershell -NoProfile -File scripts/bench-proxy.ps1 -Label before -Turns 8 [-Repo E:\dev\bili-perf] [-UpPort 18911 -ProxyPort 18920]
# Result: E:\dev\bench\runs\<Label>\result.json (local ms per request + sha of every upstream body); bodies in ...\dump\up-N.json
param([string]$Label = "run", [int]$Turns = 8, [string]$Repo = "E:\dev\bili-perf",
      [string]$Src = "E:\dev\bench\sessions", [string]$Body = "E:\dev\bench\req\b0c62b65.json",
      [string]$Sid = "b0c62b65-1aa7-4070-96d9-da1f0c3445b0", [int]$UpPort = 18911, [int]$ProxyPort = 18920, [string]$RunsDir = "E:\dev\bench\runs")
$ErrorActionPreference = "Stop"
$root = "$RunsDir\$Label"  # pass an SSD -RunsDir: on E: (HDD) cold index-page reads inflate SQL time ~35ms/insert
if (Test-Path $root) { Remove-Item -Recurse -Force $root }
foreach ($d in "sessions","data","state","cache","config\billion-context","dump") { New-Item -ItemType Directory -Force "$root\$d" | Out-Null }
Copy-Item "$Src\index.db" "$root\sessions\index.db"
$cfg = '{"providers":{"http://127.0.0.1:' + $UpPort + '":{"models":{"claude-opus-5-5":{"context":1000000,"compress":{"maxContextLimit":"20%"}}}}},"compress":{"cacheLedgerLinesMax":512},"autoUpdate":false,"advisoryCheck":false}'
[IO.File]::WriteAllText("$root\config\billion-context\billion-context.json", $cfg, (New-Object Text.UTF8Encoding($false)))
$env:BILI_SESSIONS_DIR = "$root\sessions"
$env:XDG_DATA_HOME = "$root\data"; $env:XDG_STATE_HOME = "$root\state"; $env:XDG_CACHE_HOME = "$root\cache"; $env:XDG_CONFIG_HOME = "$root\config"
Remove-Item Env:BILI_CONFIG_FILE -ErrorAction SilentlyContinue
$env:ACP_AUTO_UPDATE = "0"; $env:BILI_MESSAGE_TIMESTAMPS = "0"  # wall-clock stamps would make outbound bytes differ run to run
$env:BENCH_DUMP_DIR = "$root\dump"; $env:BENCH_UPSTREAM_PORT = "$UpPort"; $env:BENCH_PROXY_PORT = "$ProxyPort"
Push-Location $Repo
$ErrorActionPreference = "Continue"  # bili logs to stderr
try { node --max-old-space-size=16384 --import tsx scripts/bench-proxy-request.ts $Body $Sid $Turns "$root\result.json" 2>"$root\stderr.log" }
finally { Pop-Location }
