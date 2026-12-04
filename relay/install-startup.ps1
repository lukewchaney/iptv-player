# Registers the "IPTV Relay" task to run from Windows startup, even before anyone logs in.
# Runs as your own user account (not SYSTEM), without storing a password ("S4U"). Needs admin; setup.ps1 calls it elevated.
param([string]$User = $env:USERNAME)
$ErrorActionPreference = 'Stop'
$dir = $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$(Join-Path $dir 'relay.js')`"" -WorkingDirectory $dir
$triggers = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -AtLogOn -User $User)   # also start it on log-on, in case it was stopped
)
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -StartWhenAvailable
Stop-ScheduledTask -TaskName 'IPTV Relay' -ErrorAction SilentlyContinue
# Stop any relay still running from the old log-on task (it holds the port).
$relayJs = Join-Path $dir 'relay.js'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*$relayJs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Register-ScheduledTask -TaskName 'IPTV Relay' -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'IPTV Relay'
"done" | Out-File -Encoding ascii (Join-Path $env:TEMP 'iptv_relay_startup.txt')
