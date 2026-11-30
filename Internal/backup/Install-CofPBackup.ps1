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

    WHICH ACCOUNT THE TASK RUNS AS
      It needs to be an account that is a sysadmin in SQL Express, because the backup
      connects with a trusted connection (-E), exactly as the application does. The
      account you log into the VPS with already qualifies - the node server uses -E
      successfully when you start it. So this installs the task to run as YOU, with
      "run whether the user is logged on or not", and Windows will ask for that
      password once to store it.

      SYSTEM is deliberately not used: on SQL Server 2012 and later it is not a
      sysadmin by default, so the task would install cleanly and then fail every night.
#>

[CmdletBinding()]
param(
    [string] $ScriptPath  = 'C:\app\Internal\backup\Backup-CofP.ps1',
    [string] $BackupRoot  = 'C:\Backups\CofP',
    [string] $TaskName    = 'CofP Nightly Backup',
    [string] $At          = '00:45',
    # The SQL Express service identity. The default is right for a stock instance
    # named SQLEXPRESS; check Services if your instance has a different name.
    [string] $SqlService  = 'NT SERVICE\MSSQL$SQLEXPRESS',
    [string] $RunAsUser   = "$env:USERDOMAIN\$env:USERNAME",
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
$action  = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -BackupRoot "{1}"' -f $ScriptPath, $BackupRoot)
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

Write-Host "  Windows will now ask for $RunAsUser's password, to store it for the task." -ForegroundColor Yellow
$cred = Get-Credential -UserName $RunAsUser -Message 'Password for the account the nightly backup runs as'
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
    -RunLevel Highest -User $cred.UserName -Password $cred.GetNetworkCredential().Password `
    -Description 'Nightly verified backup of CofPMillstadt and the document folders. See Internal/backup/Backup-CofP.ps1.' | Out-Null
Write-Host "  registered '$TaskName' daily at $At as $($cred.UserName)"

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
