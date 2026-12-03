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

$node = (Get-Command node -ErrorAction Stop).Source
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$node`" `"$(Join-Path $dir 'relay.js')`"" -WorkingDirectory $dir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName 'IPTV Relay' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Stop-ScheduledTask -TaskName 'IPTV Relay' -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName 'IPTV Relay'
Start-Sleep -Seconds 2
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
