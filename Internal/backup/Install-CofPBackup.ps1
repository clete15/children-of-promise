<#
    Install the Children of Promise nightly backup. RUN ON THE VPS, AS ADMINISTRATOR.

        powershell -ExecutionPolicy Bypass -File C:\app\Internal\backup\Install-CofPBackup.ps1

    It does four things, and the second is the one that makes or breaks a job like
    this:

      1. Creates C:\Backups\CofP (db, files, logs).

      2. Grants the SQL Server Express SERVICE ACCOUNT write access to the db folder.
         BACKUP DATABASE is carried out by the SQL Server service, not by whoever runs
         the script, so without this the backup fails with "Operating system error 5
         (Access is denied)" no matter how much of an administrator you are. This is
         the most common reason a hand-rolled SQL backup job quietly never works.

      3. Registers a Scheduled Task to run Backup-CofP.ps1 every night.

      4. Runs it once, immediately, so you find out now rather than in six months.

    WHICH ACCOUNT THE TASK RUNS AS, AND WHY NO PASSWORD IS ASKED FOR
      The backup connects to SQL with a trusted connection (-E), exactly as the
      application does, so it has to run as an identity SQL trusts.

      It does NOT ask for a password. The first version did, and that failed outright:
      the VPS administrator account has no password, and Windows refuses to register a
      "run whether the user is logged on or not" task with an empty one
      ("0x8007052e", logon failure). Three identities are tried in order, and the
      first two need no password at all:

        1. S4U ("service for user") as the account running this script. Windows issues
           the task a local token without storing a credential. Enough for local disk
           and a local SQL connection, which is all this needs. Preferred, because it
           keeps the same identity that already works.
        2. NT AUTHORITY\SYSTEM. Also passwordless. SYSTEM is not necessarily a SQL
           sysadmin on SQL Server 2012+, so step 3b checks and prints the exact GRANT
           to run if it is short of rights - db_backupoperator on this one database,
           which is the least it can be given.
        3. A stored password, only if you pass -StorePassword.
#>

[CmdletBinding()]
param(
    [string] $ScriptPath  = 'C:\app\Internal\backup\Backup-CofP.ps1',
    [string] $BackupRoot  = 'C:\Backups\CofP',
    [string] $TaskName    = 'CofP Nightly Backup',
    [string] $At          = '00:45',
    # The SQL Express service identity. The default is right for a stock instance
    # named SQLEXPRESS; check Services if your instance has a different name.
    <# Passed through to the nightly run. Mirror is right once the document folders are
       big: the library measured 1.76 GB and zipped to 1.6 GB, so 14 nightly zips would
       be ~22 GB of near-identical copies. Mirror copies only what changed into one
       folder and never deletes from it, so a file removed by mistake is still there. #>
    [ValidateSet('Zip','Mirror')]
    [string] $FilesMode = 'Mirror',
    [string] $SqlService  = 'NT SERVICE\MSSQL$SQLEXPRESS',
    [string] $RunAsUser   = "$env:USERDOMAIN\$env:USERNAME",
    [string] $SqlInstance = 'localhost\SQLEXPRESS',
    [string] $Database    = 'CofPMillstadt',
    <# Run the task as NT AUTHORITY\SYSTEM. USE THIS IF THE ACCOUNT HAS NO PASSWORD.
       Windows ships with "Accounts: limit local account use of blank passwords to
       console logon only" ENABLED, which blocks every non-console logon for a
       blank-password account - including a scheduled task, S4U or stored-password
       alike. S4U may still REGISTER and then fail to run each night with a logon
       error, which looks like a working install. SYSTEM is a built-in service
       identity that policy does not apply to, so it sidesteps the whole problem. #>
    [switch] $UseSystem,
    # Ask for a password and store it with the task. Only useful if the account
    # actually has one.
    [switch] $StorePassword,
    [switch] $SkipFirstRun
)

$ErrorActionPreference = 'Stop'

function Require-Admin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this in an elevated PowerShell (right-click > Run as administrator).'
    }
}
Require-Admin

if (-not (Test-Path $ScriptPath)) {
    throw "Backup-CofP.ps1 not found at $ScriptPath. Deploy first (git pull in C:\app), or pass -ScriptPath."
}

Write-Host "`n== 1. Folders ==" -ForegroundColor Cyan
$dbDir = Join-Path $BackupRoot 'db'
foreach ($d in @($BackupRoot, $dbDir, (Join-Path $BackupRoot 'files'), (Join-Path $BackupRoot 'logs'))) {
    if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null; Write-Host "  created $d" }
    else { Write-Host "  exists  $d" }
}

Write-Host "`n== 2. Let the SQL Server service write its backups ==" -ForegroundColor Cyan
# (OI)(CI)M = inherited by files and subfolders, Modify rights. Scoped to the db folder
# only, not the whole backup root, so the service account gets the least it needs.
$icacls = & icacls "$dbDir" /grant "${SqlService}:(OI)(CI)M" 2>&1
$icacls | ForEach-Object { Write-Host "  $_" }
if ($LASTEXITCODE -ne 0) {
    Write-Warning ("Could not grant access to '$SqlService'. If your SQL instance is not named " +
        "SQLEXPRESS, find its service in services.msc and re-run with -SqlService 'NT SERVICE\<name>'. " +
        "Until this works the database backup will fail with 'Operating system error 5'.")
}

Write-Host "`n== 3. Scheduled task ==" -ForegroundColor Cyan
<# Absolute path to powershell.exe, and an explicit working directory.

   Both matter. Launched bare as 'powershell.exe' with no working directory, the first
   run on the VPS failed with 0xC0000142 (STATUS_DLL_INIT_FAILED) - the process never
   initialised, so the script did not run at all and wrote no status.json. A task
   running as SYSTEM in session 0 does not resolve a program name or inherit a current
   directory the way an interactive shell does, and naming both removes the guesswork. #>
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $psExe `
    -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -BackupRoot "{1}" -FilesMode {2}' -f $ScriptPath, $BackupRoot, $FilesMode) `
    -WorkingDirectory (Split-Path -Parent $ScriptPath)
$trigger = New-ScheduledTaskTrigger -Daily -At $At
# StartWhenAvailable: if the server was off or busy at 00:45, run late rather than skip
# the night entirely. A missed night is a night with no backup.
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable `
    -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 3) `
    -RestartCount 2 -RestartInterval (New-TimeSpan -Minutes 10)

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "  replaced the existing task"
}

$desc = 'Nightly verified backup of CofPMillstadt and the document folders. See Internal/backup/Backup-CofP.ps1.'
$registeredAs = $null

function Try-Register([string] $label, $principal) {
    try {
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
            -Settings $settings -Principal $principal -Description $desc -ErrorAction Stop | Out-Null
        Write-Host "  registered as $label" -ForegroundColor Green
        return $true
    } catch {
        Write-Host "  $label refused: $($_.Exception.Message)" -ForegroundColor DarkYellow
        return $false
    }
}

if ($StorePassword) {
    # Only on request, and only useful if the account HAS a password.
    $cred = Get-Credential -UserName $RunAsUser -Message 'Password for the account the nightly backup runs as'
    if (-not $cred -or [string]::IsNullOrEmpty($cred.GetNetworkCredential().Password)) {
        throw 'No password supplied. Re-run without -StorePassword to use a passwordless identity instead.'
    }
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
        -RunLevel Highest -User $cred.UserName -Password $cred.GetNetworkCredential().Password `
        -Description $desc | Out-Null
    $registeredAs = $cred.UserName
    Write-Host "  registered with a stored password as $registeredAs" -ForegroundColor Green
}
elseif ($UseSystem) {
    $p = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    if (Try-Register 'NT AUTHORITY\SYSTEM (no password stored)' $p) { $registeredAs = 'NT AUTHORITY\SYSTEM' }
    else { throw 'Could not register the task as SYSTEM. Is this PowerShell elevated?' }
}
else {
    # 1. S4U: the same identity, no stored credential. Enough for local disk + local SQL.
    $p1 = New-ScheduledTaskPrincipal -UserId $RunAsUser -LogonType S4U -RunLevel Highest
    if (Try-Register "$RunAsUser (no password stored)" $p1) { $registeredAs = $RunAsUser }
    else {
        # 2. SYSTEM: also passwordless. Step 3b checks its SQL rights.
        $p2 = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
        if (Try-Register 'NT AUTHORITY\SYSTEM (no password stored)' $p2) { $registeredAs = 'NT AUTHORITY\SYSTEM' }
        else { throw 'Could not register the task passwordlessly. Re-run with -StorePassword, using an account that has a password.' }
    }
}
Write-Host "  '$TaskName' runs daily at $At as $registeredAs"

Write-Host "`n== 3b. Does that identity have rights to back up the database? ==" -ForegroundColor Cyan
<# Checked BEFORE the first run, because this is the one failure that would otherwise
   look like a working install. Asked of SQL itself rather than assumed: SYSTEM is a
   sysadmin on some SQL Express installs and not on others, and guessing either way
   produces a job that installs cleanly and fails every night. #>
if ($registeredAs -eq 'NT AUTHORITY\SYSTEM') {
    $probe = Join-Path $env:TEMP 'cofp_rights.sql'
    Set-Content -Path $probe -Encoding UTF8 -Value @"
SET NOCOUNT ON;
SELECT CASE
    WHEN SUSER_ID(N'NT AUTHORITY\SYSTEM') IS NULL THEN 'NO_LOGIN'
    WHEN ISNULL(IS_SRVROLEMEMBER(N'sysadmin', N'NT AUTHORITY\SYSTEM'), 0) = 1 THEN 'SYSADMIN'
    ELSE 'LOGIN_ONLY' END;
"@
    $r = (& $env:ComSpec /c "`"C:\Program Files\Microsoft SQL Server\Client SDK\ODBC\170\Tools\Binn\sqlcmd.exe`" -S $SqlInstance -E -h -1 -W -i `"$probe`"" 2>&1) -join "`n"
    Remove-Item $probe -ErrorAction SilentlyContinue

    if ($r -match 'SYSADMIN') { Write-Host '  SYSTEM is already a SQL sysadmin - nothing to grant.' -ForegroundColor Green }
    else {
        Write-Host '  SYSTEM cannot back up the database yet. Run this ONCE in SSMS (or the portal SQL box):' -ForegroundColor Yellow
        Write-Host ""
        if ($r -match 'NO_LOGIN') { Write-Host "    CREATE LOGIN [NT AUTHORITY\SYSTEM] FROM WINDOWS;" -ForegroundColor White }
        Write-Host "    USE [$Database];" -ForegroundColor White
        Write-Host "    IF USER_ID(N'NT AUTHORITY\SYSTEM') IS NULL CREATE USER [NT AUTHORITY\SYSTEM] FOR LOGIN [NT AUTHORITY\SYSTEM];" -ForegroundColor White
        Write-Host "    ALTER ROLE db_backupoperator ADD MEMBER [NT AUTHORITY\SYSTEM];" -ForegroundColor White
        Write-Host ""
        Write-Host '  That grants the right to back up THIS database and nothing else - not sysadmin.' -ForegroundColor Yellow
        Write-Host '  The first run below will fail until it is done; re-run the task afterwards.' -ForegroundColor Yellow
    }
}
else {
    Write-Host "  Running as $registeredAs, the same account whose trusted connection the"
    Write-Host "  application already uses, so the rights it needs are the rights it has."
}

if ($SkipFirstRun) {
    Write-Host "`nFirst run skipped. Start it by hand with: Start-ScheduledTask -TaskName '$TaskName'" -ForegroundColor Yellow
    return
}

Write-Host "`n== 4. First run (now, so a problem surfaces today) ==" -ForegroundColor Cyan
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 5
$spin = 0
while ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running' -and $spin -lt 120) {
    Start-Sleep -Seconds 5; $spin++; Write-Host '.' -NoNewline
}
Write-Host ''

<# Report what Task Scheduler itself thinks happened, BEFORE looking at status.json.
   A task that could not log on never runs the script at all, so status.json would be
   missing or stale and the real reason - a logon failure - would go unnamed. These are
   the codes that actually come up. #>
$info = Get-ScheduledTaskInfo -TaskName $TaskName
$codes = @{
    0           = 'success'
    267009      = 'still running'
    267011      = 'has not run yet'
    267014      = 'the last run was stopped by the user'
    2147943726  = 'LOGON FAILURE: that identity cannot log on non-interactively. If the account has a blank password this is expected - re-run this installer with -UseSystem.'
    2147942667  = 'the script path or working directory could not be found'
    3221225794  = 'THE PROCESS COULD NOT START (0xC0000142, STATUS_DLL_INIT_FAILED). PowerShell never initialised, so the backup did not run and wrote no status.json. The task now names powershell.exe absolutely and sets a working directory, which is the usual cause under SYSTEM in session 0. If it persists, run Backup-CofP.ps1 by hand to confirm the script itself is fine, then see the note this installer prints at the end.'
    1           = 'the script ran and reported a failure - see status.json and the logs folder'
}
$u = [uint32] $info.LastTaskResult
$meaning = if ($codes.ContainsKey([int64]$u)) { $codes[[int64]$u] } else { "see Task Scheduler (0x{0:X8})" -f $u }
Write-Host ("  Task Scheduler result: 0x{0:X8} - {1}" -f $u, $meaning)

$statusFile = Join-Path $BackupRoot 'status.json'
if (Test-Path $statusFile) {
    $s = Get-Content $statusFile -Raw | ConvertFrom-Json
    if ($s.ok) {
        Write-Host "  BACKUP OK - finished $($s.finishedAt) in $($s.durationSec)s" -ForegroundColor Green
        if ($s.detail.database) { Write-Host "  database: $($s.detail.database.rawMB) MB -> $($s.detail.database.zipMB) MB zipped" }
        if ($s.detail.files) {
            $s.detail.files.PSObject.Properties | ForEach-Object {
                Write-Host ("  {0}: {1} files, {2} MB" -f $_.Name, $_.Value.files, $_.Value.sourceMB)
            }
        }
    } else {
        Write-Host "  BACKUP FAILED:" -ForegroundColor Red
        $s.problems | ForEach-Object { Write-Host "    - $_" -ForegroundColor Red }
        Write-Host "  Full log: $(Join-Path $BackupRoot 'logs')"
    }
} else {
    Write-Warning "No status.json in $BackupRoot. Check the task's Last Run Result in Task Scheduler and the logs folder."
}

Write-Host @"

NEXT, AND IT IS NOT OPTIONAL
  These copies are on the same server as the data. That covers a deleted file or a bad
  update, but not losing the machine or the hosting account. Decide where an off-server
  copy goes - pulling it down to acp-client is the safest direction, since the VPS then
  holds no credential that could be used to delete it - and do ONE full restore from a
  copy before trusting any of this.

IF THE TASK STILL WILL NOT START
  Run the script by hand first - that separates "the backup is broken" from "the task
  cannot launch it", and gives you a real backup today either way:
      powershell -ExecutionPolicy Bypass -File $ScriptPath
  If the script works by hand but the task keeps failing to start, the remaining
  options, cheapest first:
    - give the account a real password and re-run this installer with -StorePassword
      (worth doing anyway on an internet-facing server);
    - let the node server schedule it. The server runs continuously as an account that
      already satisfies both requirements - a console logon, so the blank-password
      policy does not apply, and a SQL sysadmin. A daily timer in server.js would take
      Task Scheduler out of the picture entirely.

TO CHECK IT LATER
  Get-ScheduledTaskInfo -TaskName '$TaskName'        # when it last ran, and the result
  Get-Content '$(Join-Path $BackupRoot 'status.json')'
  Get-ChildItem '$(Join-Path $BackupRoot 'db')'      # dated database copies

TO RESTORE ONE DOCUMENT
  Unzip the dated file in $(Join-Path $BackupRoot 'files') and copy the file back.

TO RESTORE THE DATABASE (destructive - it replaces the live one)
  Unzip the .bak, then in SSMS:
    RESTORE DATABASE [CofPMillstadt] FROM DISK = N'<path>\CofPMillstadt_<stamp>.bak'
      WITH REPLACE, RECOVERY;
  Stop the node server first, and take a fresh backup before overwriting anything.
"@ -ForegroundColor Cyan
