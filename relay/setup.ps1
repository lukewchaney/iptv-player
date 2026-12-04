# One-time setup for the IPTV home relay. Safe to run again.
#  1. makes config.json with a secret key (kept out of git)
#  2. starts the relay with Windows (hidden, no console window)
#  3. publishes it through Tailscale Funnel (if Tailscale is installed and signed in)
#  4. prints the setup link to open on each device
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$configPath = Join-Path $dir 'config.json'
$port = 8765

if (-not (Test-Path $configPath)) {
    $bytes = New-Object byte[] 24
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $key = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    @{ key = $key; port = $port; host = '127.0.0.1' } | ConvertTo-Json | Out-File -Encoding ascii $configPath
    Write-Host "Made config.json with a new secret key."
}
$config = Get-Content $configPath -Raw | ConvertFrom-Json
$port = $config.port

# FFmpeg converts formats browsers can't play (rtmp, rtsp, raw .ts/.flv). Store its full path: the startup task's PATH may differ.
$ff = Get-Command ffmpeg -ErrorAction SilentlyContinue
if (-not $ff) { Write-Warning "FFmpeg not found (winget install Gyan.FFmpeg). The relay works without it, but can't convert rtmp/rtsp/.ts/.flv channels." }
elseif ($config.ffmpeg -ne $ff.Source) {
    $config | Add-Member -NotePropertyName ffmpeg -NotePropertyValue $ff.Source -Force
    $config | ConvertTo-Json | Out-File -Encoding ascii $configPath
    Write-Host "FFmpeg: $($ff.Source)"
}

# Start with Windows, before log-in (needs one admin "Yes" prompt).
Remove-Item (Join-Path $env:TEMP 'iptv_relay_startup.txt') -ErrorAction SilentlyContinue
Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $dir 'install-startup.ps1')`"", '-User', $env:USERNAME
if (-not (Test-Path (Join-Path $env:TEMP 'iptv_relay_startup.txt'))) { Write-Warning "Startup task wasn't installed (admin prompt declined?)." }
Start-Sleep -Seconds 3
try { Invoke-WebRequest "http://127.0.0.1:$port/health" -UseBasicParsing | Out-Null; Write-Host "Relay is running (starts with Windows)." }
catch { Write-Warning "Relay didn't answer on port $port. Try: node `"$(Join-Path $dir 'relay.js')`" to see the error." }

$ts = Get-Command tailscale -ErrorAction SilentlyContinue
if (-not $ts -and (Test-Path 'C:\Program Files\Tailscale\tailscale.exe')) { $ts = Get-Item 'C:\Program Files\Tailscale\tailscale.exe' }
if (-not $ts) { Write-Warning "Tailscale not found. Install it from https://tailscale.com/download, sign in, then run this again."; exit 1 }
$tsExe = if ($ts.Source) { $ts.Source } else { $ts.FullName }
& $tsExe funnel --bg $port
$dns = ((& $tsExe status --json | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
$relayUrl = "https://$dns"
$link = "https://lukewchaney.github.io/iptv-player/#relay=$([uri]::EscapeDataString($relayUrl))&key=$($config.key)"
Write-Host ""
Write-Host "Relay address: $relayUrl"
Write-Host "Open this link once on each phone/laptop/TV browser (keep it private, it contains your key):"
Write-Host $link
$link | Set-Clipboard
Write-Host "(Link copied to the clipboard.)"
