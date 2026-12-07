<#
.SYNOPSIS
  Installs or updates the MoTRI Project Management Portal on Windows Server behind IIS.

.DESCRIPTION
  Run from the unpacked package folder in an elevated PowerShell:

    Set-ExecutionPolicy -Scope Process Bypass -Force
    .\install.ps1 -HostName pmp.motri.gov.et -AdminEmail admin@motri.gov.et

  Re-running it from a newer package updates the app in place and keeps C:\pmp\pmp.env.
  See README.md for every option.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = "C:\pmp",
  [string]$HostName = "",
  [int]$Port = 3000,
  [string]$SiteName = "PMP",
  [string]$CertThumbprint = "",
  [string]$DatabaseUrl = "",
  [string]$PgHost = "localhost",
  [int]$PgPort = 5432,
  [string]$PgSuperUser = "postgres",
  [SecureString]$PgSuperPassword,
  [string]$AdminEmail = "",
  [string]$AdminFirst = "System",
  [string]$AdminLast = "Administrator",
  [switch]$SkipIis,
  [switch]$ConfigOnly
)

Set-StrictMode -Version 2
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Log([string]$message) { Write-Host "==> $message" -ForegroundColor Cyan }
function Warn([string]$message) { Write-Host "WARNING: $message" -ForegroundColor Yellow }
function Die([string]$message) { Write-Host "ERROR: $message" -ForegroundColor Red; exit 1 }

function New-Secret([int]$bytes) {
  $buffer = New-Object byte[] $bytes
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $rng.GetBytes($buffer)
  $rng.Dispose()
  return (($buffer | ForEach-Object { $_.ToString("x2") }) -join "")
}

function ConvertTo-Plain([SecureString]$secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Read-EnvFile([string]$path) {
  $values = @{}
  if (Test-Path $path) {
    foreach ($line in Get-Content $path) {
      $trimmed = $line.Trim()
      if ($trimmed -eq "" -or $trimmed.StartsWith("#")) { continue }
      $eq = $trimmed.IndexOf("=")
      if ($eq -gt 0) { $values[$trimmed.Substring(0, $eq).Trim()] = $trimmed.Substring($eq + 1).Trim() }
    }
  }
  return $values
}

function Set-EnvValue([string]$path, [string]$key, [string]$value) {
  $lines = @(Get-Content $path)
  $found = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match "^\s*$([regex]::Escape($key))=") { $lines[$i] = "$key=$value"; $found = $true }
  }
  if (-not $found) { $lines += "$key=$value" }
  Set-Content -Path $path -Value $lines -Encoding ASCII
}

function Invoke-Node([string[]]$arguments, [hashtable]$extraEnv = @{}) {
  $saved = @{}
  foreach ($key in $extraEnv.Keys) {
    $saved[$key] = [Environment]::GetEnvironmentVariable($key, "Process")
    [Environment]::SetEnvironmentVariable($key, $extraEnv[$key], "Process")
  }
  # Windows PowerShell 5.1 turns native stderr into terminating errors under "Stop".
  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $output = & $script:NodeExe @arguments 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousPreference
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key, $saved[$key], "Process") }
  }
  $text = ($output | ForEach-Object { "$_" }) -join "`n"
  if ($code -ne 0) { Die "node $($arguments -join ' ') failed:`n$text" }
  return $text
}

function Stop-Portal {
  $task = Get-ScheduledTask -TaskName "PMP" -ErrorAction SilentlyContinue
  if ($task) { Stop-ScheduledTask -TaskName "PMP" -ErrorAction SilentlyContinue }
  # Stopping the task ends cmd.exe only; the start.cjs supervisor and its server keep running until killed.
  Get-WmiObject Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*pmp-tools*start.cjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  foreach ($listener in $listeners) {
    $process = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
    if ($process -and $process.ProcessName -eq "node") {
      Stop-Process -Id $process.Id -Force
    } elseif ($process) {
      Die "Port $Port is used by $($process.ProcessName) (PID $($process.Id)). Pick another with -Port."
    }
  }
  Start-Sleep -Seconds 1
}

function Find-PgDump {
  $candidates = @(Get-ChildItem "$env:ProgramFiles\PostgreSQL\*\bin\pg_dump.exe" -ErrorAction SilentlyContinue | Sort-Object FullName -Descending)
  if ($candidates.Count -gt 0) { return $candidates[0].FullName }
  $command = Get-Command pg_dump.exe -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  return ""
}

function Get-PrimaryIp {
  $address = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
    Sort-Object InterfaceMetric | Select-Object -First 1
  if ($address) { return $address.IPAddress }
  return "localhost"
}

# ---------------------------------------------------------------------------------------------

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Die "Run this script from an elevated PowerShell (Run as administrator)."
}

# Node.js 24 exits on anything older than Windows 10 / Server 2016 (e.g. Server 2012 R2) unless told to
# skip its platform check; its binary only needs APIs that 2012 R2 has.
$env:NODE_SKIP_PLATFORM_CHECK = "1"

$PackageDir = $PSScriptRoot
if (-not (Test-Path (Join-Path $PackageDir "app\server.js"))) { Die "app\server.js not found next to install.ps1. Run it from the unpacked package." }
$nodeSource = Get-ChildItem (Join-Path $PackageDir "node") -Filter node.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeSource) { Die "node\node.exe not found in the package." }

$AppDir = Join-Path $InstallDir "app"
$NodeDir = Join-Path $InstallDir "node"
$LogDir = Join-Path $InstallDir "logs"
$IisDir = Join-Path $InstallDir "iis"
$EnvFile = Join-Path $InstallDir "pmp.env"
$script:NodeExe = Join-Path $NodeDir "node.exe"
$FirstInstall = -not (Test-Path $EnvFile)
$CreateDatabase = $false

New-Item -ItemType Directory -Force -Path $InstallDir, $LogDir, $IisDir | Out-Null

# --- configuration -----------------------------------------------------------------------------

if ($FirstInstall) {
  Log "Writing $EnvFile"
  if ($HostName) { $appUrl = "https://$HostName" } else { $appUrl = "https://$(Get-PrimaryIp)" }

  if (-not $DatabaseUrl) {
    if (-not $PgSuperPassword) {
      $PgSuperPassword = Read-Host -AsSecureString "Password of the PostgreSQL '$PgSuperUser' user on ${PgHost}:$PgPort"
    }
    $dbPassword = New-Secret 24
    $CreateDatabase = $true
    $DatabaseUrl = "postgresql://pmp:$dbPassword@${PgHost}:$PgPort/pmp"
  }

  $emailProvider = "smtp"
  if ($env:RESEND_API_KEY -and -not $env:SMTP_HOST) { $emailProvider = "resend" }
  $smtpPort = "587"
  if ($env:SMTP_PORT) { $smtpPort = $env:SMTP_PORT }

  $content = @"
# MoTRI Project Management Portal. Format: KEY=value, no quotes.
# After editing, run restart.ps1 in this folder from an elevated PowerShell.
NODE_ENV=production
NEXT_TELEMETRY_DISABLED=1
PORT=$Port
NEXT_PUBLIC_APP_URL=$appUrl

DATABASE_URL=$DatabaseUrl
SESSION_SECRET=$(New-Secret 32)
CRON_SECRET=$(New-Secret 24)

# E-mail: first sign-in codes, notifications and donor invitations depend on it.
EMAIL_PROVIDER=$emailProvider
FROM_EMAIL=$env:FROM_EMAIL
SMTP_HOST=$env:SMTP_HOST
SMTP_PORT=$smtpPort
SMTP_USER=$env:SMTP_USER
SMTP_PASS=$env:SMTP_PASS
RESEND_API_KEY=$env:RESEND_API_KEY

# Document storage (Cloudflare R2). Uploads fail until these are set.
R2_ACCOUNT_ID=$env:R2_ACCOUNT_ID
R2_ACCESS_KEY_ID=$env:R2_ACCESS_KEY_ID
R2_SECRET_ACCESS_KEY=$env:R2_SECRET_ACCESS_KEY
R2_BUCKET_NAME=$env:R2_BUCKET_NAME
R2_PUBLIC_URL=$env:R2_PUBLIC_URL
MAX_UPLOAD_BYTES=26214400

# Birr per 1 USD / 1 EUR, used only when the live daily rate service can't be reached.
# Leave empty so users enter foreign-currency amounts in ETB instead of using a stale rate.
EXCHANGE_RATE_USD_ETB=
EXCHANGE_RATE_EUR_ETB=

# Used by the nightly backup task.
PG_DUMP_PATH=$(Find-PgDump)
"@
  Set-Content -Path $EnvFile -Value $content -Encoding ASCII
  & icacls $EnvFile /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" | Out-Null
} else {
  Log "Keeping existing $EnvFile"
  if ($DatabaseUrl) { Set-EnvValue $EnvFile "DATABASE_URL" $DatabaseUrl }
  if ($HostName) { Set-EnvValue $EnvFile "NEXT_PUBLIC_APP_URL" "https://$HostName" }
  Set-EnvValue $EnvFile "PORT" "$Port"
}

if ($ConfigOnly) {
  Write-Host "Wrote $EnvFile. Fill in mail and storage, then run install.ps1 again without -ConfigOnly."
  exit 0
}

$envValues = Read-EnvFile $EnvFile
if (-not $HostName) {
  $configuredHost = ($envValues["NEXT_PUBLIC_APP_URL"] -replace "^https?://", "") -replace "/.*$", ""
  if ($configuredHost -and $configuredHost -notmatch "^[0-9.]+$") { $HostName = $configuredHost }
}

# --- application files -------------------------------------------------------------------------

Log "Stopping the running portal (if any)"
Stop-Portal

Log "Copying the application to $InstallDir"
# rmdir removes junctions without following them into their targets.
if (Test-Path $AppDir) { & cmd.exe /c "rmdir /s /q `"$AppDir`"" }
if (Test-Path $AppDir) { Die "Could not remove the old $AppDir; close programs using it and retry." }
Copy-Item -Recurse -Path (Join-Path $PackageDir "app") -Destination $AppDir

# The portal's node_modules relies on directory links that a zip can't hold; recreate them as junctions.
$links = Get-Content (Join-Path $AppDir "links.json") -Raw | ConvertFrom-Json
foreach ($link in $links) {
  $linkPath = Join-Path $AppDir ($link.path -replace "/", "\")
  $targetPath = [IO.Path]::GetFullPath((Join-Path (Split-Path $linkPath -Parent) ($link.target -replace "/", "\")))
  if (-not (Test-Path $targetPath)) { Die "Package is incomplete: $targetPath is missing." }
  New-Item -ItemType Directory -Force -Path (Split-Path $linkPath -Parent) | Out-Null
  # mklink rather than New-Item -ItemType Junction, which PowerShell 4 (Server 2012 R2) lacks.
  & cmd.exe /c "mklink /J `"$linkPath`" `"$targetPath`"" | Out-Null
  if ($LASTEXITCODE -ne 0) { Die "Could not create the junction $linkPath." }
}
if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
Copy-Item -Recurse -Path $nodeSource.Directory.FullName -Destination $NodeDir
Copy-Item -Force -Path (Join-Path $PackageDir "restart.ps1") -Destination (Join-Path $InstallDir "restart.ps1")
& $script:NodeExe --version | Out-Null

# --- database ----------------------------------------------------------------------------------

if ($CreateDatabase) {
  Log "Creating the PostgreSQL role and database 'pmp'"
  $superPassword = [Uri]::EscapeDataString((ConvertTo-Plain $PgSuperPassword))
  $superUser = [Uri]::EscapeDataString($PgSuperUser)
  $out = Invoke-Node @((Join-Path $AppDir "pmp-tools\init-db.cjs"), "--create-database") @{
    PG_SUPER_URL = "postgresql://${superUser}:$superPassword@${PgHost}:$PgPort/postgres"
    PMP_DB_PASSWORD = $dbPassword
  }
  Write-Host $out
}

Log "Creating or updating the database schema"
Write-Host (Invoke-Node @((Join-Path $AppDir "pmp-tools\init-db.cjs")))

$AdminPassword = ""
if ($AdminEmail) {
  $result = Invoke-Node @((Join-Path $AppDir "pmp-tools\create-admin.cjs")) @{
    ADMIN_EMAIL = $AdminEmail; ADMIN_FIRST = $AdminFirst; ADMIN_LAST = $AdminLast
  }
  if ($result -match "^created (\S+)") { $AdminPassword = $Matches[1] }
  else { Write-Host "Users already exist; no administrator was created." }
}

# --- scheduled tasks ---------------------------------------------------------------------------

Log "Registering the PMP scheduled tasks"
$system = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$forever = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$short = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Hours 1) -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -StartWhenAvailable

$nodeLauncher = "set NODE_SKIP_PLATFORM_CHECK=1&& `"$script:NodeExe`""
$startAction = New-ScheduledTaskAction -Execute "cmd.exe" -WorkingDirectory $AppDir `
  -Argument "/c `"$nodeLauncher `"$AppDir\pmp-tools\start.cjs`"`""
Register-ScheduledTask -TaskName "PMP" -Description "MoTRI Project Management Portal" -Action $startAction `
  -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $system -Settings $forever -Force | Out-Null

$notifyAction = New-ScheduledTaskAction -Execute "cmd.exe" -WorkingDirectory $AppDir `
  -Argument "/c `"$nodeLauncher `"$AppDir\pmp-tools\run-task.cjs`" notifications >> `"$LogDir\notifications.log`" 2>&1`""
Register-ScheduledTask -TaskName "PMP Notifications" -Description "MoTRI PMP deadline and approval reminders" `
  -Action $notifyAction -Trigger (New-ScheduledTaskTrigger -Daily -At "07:00") -Principal $system -Settings $short -Force | Out-Null

if ((Read-EnvFile $EnvFile)["PG_DUMP_PATH"]) {
  $backupAction = New-ScheduledTaskAction -Execute "cmd.exe" -WorkingDirectory $AppDir `
    -Argument "/c `"$nodeLauncher `"$AppDir\pmp-tools\run-task.cjs`" backup >> `"$LogDir\backup.log`" 2>&1`""
  Register-ScheduledTask -TaskName "PMP Backup" -Description "MoTRI PMP nightly database backup" `
    -Action $backupAction -Trigger (New-ScheduledTaskTrigger -Daily -At "02:30") -Principal $system -Settings $short -Force | Out-Null
} else {
  Warn "pg_dump.exe not found, so no nightly backup task was registered. Set PG_DUMP_PATH in pmp.env and re-run."
}

Start-ScheduledTask -TaskName "PMP"

Log "Waiting for the portal on 127.0.0.1:$Port"
$up = $false
for ($i = 0; $i -lt 60; $i++) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri "http://127.0.0.1:$Port/login"
    if ($response.StatusCode -eq 200) { $up = $true; break }
  } catch { }
  Start-Sleep -Seconds 2
}
if (-not $up) { Die "The portal did not start. See $LogDir\app.log." }

# --- IIS ---------------------------------------------------------------------------------------

if (-not $SkipIis) {
  Log "Configuring IIS"
  if (Get-Command Install-WindowsFeature -ErrorAction SilentlyContinue) {
    $feature = Get-WindowsFeature Web-Server
    if (-not $feature.Installed) { Install-WindowsFeature Web-Server -IncludeManagementTools | Out-Null }
  } else {
    $feature = Get-WindowsOptionalFeature -Online -FeatureName IIS-WebServerRole
    if ($feature.State -ne "Enabled") {
      Enable-WindowsOptionalFeature -Online -All -NoRestart -FeatureName IIS-WebServerRole, IIS-WebServer, IIS-ManagementConsole | Out-Null
    }
  }

  $inetsrv = Join-Path $env:windir "System32\inetsrv"
  $prereqs = Join-Path $PackageDir "prereqs"
  if (-not (Test-Path (Join-Path $inetsrv "rewrite.dll"))) {
    Log "Installing IIS URL Rewrite"
    $p = Start-Process msiexec.exe -Wait -PassThru -ArgumentList "/i `"$prereqs\rewrite_amd64_en-US.msi`" /qn /norestart"
    if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { Die "URL Rewrite install failed ($($p.ExitCode))." }
  }
  if (-not (Test-Path (Join-Path $inetsrv "requestRouter.dll"))) {
    Log "Installing IIS Application Request Routing"
    $p = Start-Process msiexec.exe -Wait -PassThru -ArgumentList "/i `"$prereqs\requestRouter_amd64.msi`" /qn /norestart"
    if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { Die "ARR install failed ($($p.ExitCode))." }
  }

  $appcmd = Join-Path $inetsrv "appcmd.exe"
  & $appcmd set config -section:system.webServer/proxy /enabled:"True" /preserveHostHeader:"True" `
    /reverseRewriteHostInResponseHeaders:"False" /timeout:"00:05:00" /commit:apphost | Out-Null
  if ($LASTEXITCODE -ne 0) { Die "Could not enable the ARR proxy." }
  & $appcmd set config -section:system.webServer/proxy /xForwardedForHeaderName:"X-Forwarded-For" /includePortInXForwardedFor:"False" /commit:apphost | Out-Null
  if ($LASTEXITCODE -ne 0) { Warn "Could not set the X-Forwarded-For header; sign-in rate limits will treat all users as one address." }

  $webConfig = (Get-Content (Join-Path $PackageDir "web.config.template") -Raw) -replace "__PORT__", "$Port"
  Set-Content -Path (Join-Path $IisDir "web.config") -Value $webConfig -Encoding UTF8

  Import-Module WebAdministration
  if (-not (Test-Path "IIS:\AppPools\$SiteName")) {
    New-WebAppPool -Name $SiteName | Out-Null
    Set-ItemProperty "IIS:\AppPools\$SiteName" -Name managedRuntimeVersion -Value ""
  }

  $site = Get-Website -Name $SiteName -ErrorAction SilentlyContinue
  if (-not $site) {
    $clash = Get-WebBinding | Where-Object {
      ($_.bindingInformation -eq "*:80:$HostName") -or ($_.bindingInformation -eq "*:443:$HostName")
    }
    if ($clash) {
      $owner = ($clash | Select-Object -First 1).ItemXPath -replace ".*name='([^']+)'.*", '$1'
      Die "IIS site '$owner' already uses port 80/443 for host '$HostName'. Pass -HostName with this portal's DNS name, or stop that site."
    }
    New-Website -Name $SiteName -PhysicalPath $IisDir -ApplicationPool $SiteName -Port 80 -HostHeader $HostName | Out-Null
  } else {
    Set-ItemProperty "IIS:\Sites\$SiteName" -Name physicalPath -Value $IisDir
  }

  if (-not $CertThumbprint) {
    $existing = Get-WebBinding -Name $SiteName -Protocol https -ErrorAction SilentlyContinue
    if (-not $existing) {
      $dnsName = $HostName
      if (-not $dnsName) { $dnsName = Get-PrimaryIp }
      Warn "No -CertThumbprint given; creating a self-signed certificate for $dnsName. Browsers will warn until a real certificate is bound."
      if ((Get-Command New-SelfSignedCertificate).Parameters.ContainsKey("NotAfter")) {
        $cert = New-SelfSignedCertificate -DnsName $dnsName -CertStoreLocation "Cert:\LocalMachine\My" -NotAfter (Get-Date).AddYears(3)
      } else {
        $cert = New-SelfSignedCertificate -DnsName $dnsName -CertStoreLocation "Cert:\LocalMachine\My"
      }
      $CertThumbprint = $cert.Thumbprint
    }
  }
  if ($CertThumbprint) {
    $sslFlags = 0
    if ($HostName) { $sslFlags = 1 }
    $httpsBinding = Get-WebBinding -Name $SiteName -Protocol https -ErrorAction SilentlyContinue
    if (-not $httpsBinding) {
      New-WebBinding -Name $SiteName -Protocol https -Port 443 -HostHeader $HostName -SslFlags $sslFlags
      $httpsBinding = Get-WebBinding -Name $SiteName -Protocol https
    }
    try { $httpsBinding.RemoveSslCertificate() } catch { }
    $httpsBinding.AddSslCertificate($CertThumbprint, "My")
  }

  Start-Website -Name $SiteName -ErrorAction SilentlyContinue

  foreach ($rule in @(@{ Name = "PMP HTTP"; Port = 80 }, @{ Name = "PMP HTTPS"; Port = 443 })) {
    if (-not (Get-NetFirewallRule -DisplayName $rule.Name -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName $rule.Name -Direction Inbound -Protocol TCP -LocalPort $rule.Port -Action Allow | Out-Null
    }
  }
}

# --- summary -----------------------------------------------------------------------------------

$finalEnv = Read-EnvFile $EnvFile
Write-Host ""
Write-Host "MoTRI PMP is running." -ForegroundColor Green
Write-Host "  URL:        $($finalEnv['NEXT_PUBLIC_APP_URL'])"
Write-Host "  Settings:   $EnvFile   (after editing run $InstallDir\restart.ps1)"
Write-Host "  Logs:       $LogDir"
if ($AdminPassword) {
  Write-Host "  Admin:      $AdminEmail"
  Write-Host "  Password:   $AdminPassword   (shown once; a new one is required at first sign-in)" -ForegroundColor Yellow
}
$missing = @("SMTP_HOST", "R2_ACCOUNT_ID") | Where-Object { -not $finalEnv[$_] -and -not ($_ -eq "SMTP_HOST" -and $finalEnv["RESEND_API_KEY"]) }
if ($missing) { Warn "Not configured yet in pmp.env: $($missing -join ', '). E-mail sign-in codes and uploads won't work until they are set." }
