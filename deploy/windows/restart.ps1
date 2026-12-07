# Restarts the portal after editing pmp.env. Run in an elevated PowerShell.
$ErrorActionPreference = "Stop"
$envFile = Join-Path $PSScriptRoot "pmp.env"
$port = 3000
foreach ($line in Get-Content $envFile) {
  if ($line -match "^\s*PORT=(\d+)") { $port = [int]$Matches[1] }
}

Stop-ScheduledTask -TaskName "PMP" -ErrorAction SilentlyContinue
Get-WmiObject Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*pmp-tools*start.cjs*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
foreach ($listener in @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)) {
  $process = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
  if ($process -and $process.ProcessName -eq "node") { Stop-Process -Id $process.Id -Force }
}
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName "PMP"

for ($i = 0; $i -lt 60; $i++) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "http://127.0.0.1:$port/login"
    if ($response.StatusCode -eq 200) { Write-Host "Portal restarted." -ForegroundColor Green; exit 0 }
  } catch { }
  Start-Sleep -Seconds 2
}
Write-Host "The portal did not come back. See $(Join-Path $PSScriptRoot 'logs\app.log')." -ForegroundColor Red
exit 1
