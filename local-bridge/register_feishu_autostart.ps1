# Register a hidden Windows logon Scheduled Task for the Feishu Multi-AI Bridge.
# Pure ASCII paths via $env:USERPROFILE avoid PowerShell 5.1 UTF-8 BOM / CJK encoding issues.
param(
    [string]$TaskName = "AI_Team_Feishu_Bridge",
    [string]$PythonwPath = ""
)

$ErrorActionPreference = "Stop"

if (-not $PythonwPath) {
    $pyCmd = Get-Command pythonw.exe -ErrorAction SilentlyContinue
    if ($pyCmd) {
        $PythonwPath = $pyCmd.Source
    } else {
        throw "pythonw.exe not found on PATH. Pass -PythonwPath 'C:\Path\To\pythonw.exe'."
    }
}

$CcDir = Join-Path $env:USERPROFILE ".cc-connect"
$Script = Join-Path $CcDir "run_cc_connect_daemon.py"
if (-not (Test-Path $Script)) {
    throw "Copy local-bridge\run_cc_connect_daemon.py to $Script before running this installer."
}

$action = New-ScheduledTaskAction -Execute $PythonwPath -Argument "-u run_cc_connect_daemon.py" -WorkingDirectory $CcDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -RestartCount 5 `
    -RestartInterval (New-TimeSpan -Minutes 1)

$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description "Hidden Windows Feishu Multi-AI Team Bridge (cc-connect + Card 2.0 mirror)" `
    -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 6

Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State | Format-List
Get-Content (Join-Path $CcDir "cc_connect.log") -Tail 20 -ErrorAction SilentlyContinue
