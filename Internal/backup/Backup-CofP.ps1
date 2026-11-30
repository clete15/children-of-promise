<#
    Children of Promise - nightly backup of the database and the document folders.
    Runs ON THE VPS. Install it with Install-CofPBackup.ps1 (same folder).

    WHAT THIS IS, AND WHAT IT IS NOT
    --------------------------------
    This writes verified copies to a LOCAL folder on the same server. That protects
    against the things that actually happen most often: a file deleted by accident, a
    document overwritten, a table emptied by a bad UPDATE. Before this existed there
    was no way back from any of them.

    It does NOT protect against losing the machine or the hosting account, because the
    copies live on the machine. Ransomware that reaches C:\ reaches these too. An
    off-server copy is still needed and is deliberately a separate step - see
    "STEP 2" at the bottom of this file.

    WHAT IS COPIED
      1. The database, CofPMillstadt. The one irreplaceable thing: every ISBE record,
         screening score, parent interview, CCAP date and staff credential. The scans
         could be re-made from the paper in the filing cabinets; this could not.
      2. The document library (the Operations tree), found the same way the server
         finds it, so this cannot drift from what the app actually reads.
      3. C:\app\Internal\documents  - uploaded and generated PDFs.
      4. C:\app\uploads             - proof-of-income uploads.
      5. C:\app\Internal\report-cards.

    The application CODE is not copied: C:\app is a git clone and GitHub has it.

    RECOVERY POINT
      One full backup a night, so up to 24 hours of database changes could be lost.
      For a centre that enters data during office hours that is usually acceptable. If
      it is not, the next step is FULL recovery model plus hourly log backups - ask
      before changing the recovery model, because it changes how the log grows.

    EXIT CODE
      0 = everything succeeded. Non-zero = something failed, and Task Scheduler will
      show it as failed. Every run also writes status.json, which is the thing to
      watch: a backup that silently stops is the normal way backups fail.
#>

[CmdletBinding()]
param(
    # Where the copies go. A separate VOLUME is better than a separate folder if the
    # server has one (D:\Backups\CofP), because a failing C: takes its own backups.
    [string] $BackupRoot = 'C:\Backups\CofP',

    [string] $SqlInstance = 'localhost\SQLEXPRESS',
    [string] $Database    = 'CofPMillstadt',

    # Dated copies to keep. Daily covers "someone deleted it last week"; monthly covers
    # "this has been wrong since the autumn".
    [int] $KeepDailyDays   = 14,
    [int] $KeepMonthlySets = 6,

    # Zip  = a complete point-in-time copy each night. Simplest to restore and it keeps
    #        genuine versions. Right answer while the folders are modest.
    # Mirror = copy only what changed into one growing folder, and NEVER delete from it
    #        (no /PURGE), so a file deleted by mistake survives. Use this if the nightly
    #        zips get big - the log prints the sizes so you can tell.
    [ValidateSet('Zip','Mirror')]
    [string] $FilesMode = 'Zip',

    [switch] $SkipDatabase,
    [switch] $SkipFiles
)

$ErrorActionPreference = 'Stop'
$started  = Get-Date
$stamp    = $started.ToString('yyyy-MM-dd_HHmmss')
$problems = New-Object System.Collections.Generic.List[string]
$report   = [ordered]@{}

# sqlcmd at the same path the application uses, so this works in the same environment
# the server already works in.
$SqlCmd = 'C:\Program Files\Microsoft SQL Server\Client SDK\ODBC\170\Tools\Binn\sqlcmd.exe'

$dbDir    = Join-Path $BackupRoot 'db'
$filesDir = Join-Path $BackupRoot 'files'
$logDir   = Join-Path $BackupRoot 'logs'
foreach ($d in @($BackupRoot, $dbDir, $filesDir, $logDir)) {
    if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
}

$logFile = Join-Path $logDir "backup_$stamp.log"
function Say([string] $msg) {
    $line = '{0}  {1}' -f (Get-Date).ToString('HH:mm:ss'), $msg
    Write-Output $line
    Add-Content -Path $logFile -Value $line -Encoding UTF8
}
function Fail([string] $msg) { $problems.Add($msg) | Out-Null; Say "FAILED: $msg" }
function SizeMB($bytes) { [math]::Round($bytes / 1MB, 1) }

Say "Children of Promise backup starting. Root: $BackupRoot"

# ─────────────────────────────────────────────────────────────────────────────────
# 1. The database
# ─────────────────────────────────────────────────────────────────────────────────
if ($SkipDatabase) { Say 'Database: skipped by request.' }
elseif (-not (Test-Path $SqlCmd)) {
    Fail "sqlcmd not found at $SqlCmd - cannot back up the database."
}
else {
    $bak = Join-Path $dbDir ("{0}_{1}.bak" -f $Database, $stamp)
    <# BACKUP is executed by the SQL Server SERVICE, not by whoever runs this script,
       so the service account must be able to write to $dbDir. Install-CofPBackup.ps1
       grants that. Getting this wrong produces "Operating system error 5 (Access is
       denied)" and is the single most common reason a backup job like this fails.

       No WITH COMPRESSION: backup compression is not available in SQL Server Express,
       and asking for it fails the whole statement. The .bak is zipped afterwards
       instead.

       CHECKSUM on both the backup and the verify means a copy that cannot be restored
       is reported tonight, rather than discovered on the day it is needed. #>
    $sql = @"
SET NOCOUNT ON;
BACKUP DATABASE [$Database] TO DISK = N'$bak'
    WITH INIT, CHECKSUM, STATS = 25, NAME = N'CofP nightly $stamp';
RESTORE VERIFYONLY FROM DISK = N'$bak' WITH CHECKSUM;
"@
    $sqlFile = Join-Path $env:TEMP "cofp_backup_$stamp.sql"
    Set-Content -Path $sqlFile -Value $sql -Encoding UTF8

    Say "Database: backing up [$Database] from $SqlInstance"
    # -b makes sqlcmd exit non-zero on a SQL error. The application deliberately does
    # NOT use -b (its ensure blocks are noisy); here a failure must be fatal and loud.
    $out = & $SqlCmd -S $SqlInstance -E -b -f 65001 -i $sqlFile 2>&1
    $code = $LASTEXITCODE
    Remove-Item $sqlFile -ErrorAction SilentlyContinue
    $out | ForEach-Object { Say "  [sql] $_" }

    if ($code -ne 0) { Fail "sqlcmd exited $code - see the [sql] lines above." }
    elseif (-not (Test-Path $bak)) { Fail 'the .bak file was not created.' }
    else {
        $rawMB = SizeMB (Get-Item $bak).Length
        Say "Database: backed up and VERIFIED ($rawMB MB)"
        # Zip it (Express cannot compress its own backups) and keep only the zip, so
        # retention has one kind of file to reason about.
        try {
            $zip = [System.IO.Path]::ChangeExtension($bak, '.zip')
            Compress-Archive -Path $bak -DestinationPath $zip -CompressionLevel Optimal -Force
            Remove-Item $bak -Force
            $zipMB = SizeMB (Get-Item $zip).Length
            Say "Database: compressed to $([System.IO.Path]::GetFileName($zip)) ($zipMB MB)"
            $report['database'] = @{ ok = $true; file = $zip; rawMB = $rawMB; zipMB = $zipMB }
        } catch {
            # The .bak itself is the backup; failing to zip it is untidy, not a loss.
            Say "Database: kept uncompressed, zip step failed - $($_.Exception.Message)"
            $report['database'] = @{ ok = $true; file = $bak; rawMB = $rawMB; zipMB = $null }
        }
    }
}

# ─────────────────────────────────────────────────────────────────────────────────
# 2. The document folders
# ─────────────────────────────────────────────────────────────────────────────────

<# Find the document library the SAME way the server does (findDocRoot in server.js):
   COFP_DOC_ROOT wins, then the library's homes on this server. Discovered rather than
   hard-coded, so if the library moves, the backup follows it instead of quietly
   copying an empty folder. #>
function Find-DocRoot {
    if ($env:COFP_DOC_ROOT -and (Test-Path $env:COFP_DOC_ROOT)) { return $env:COFP_DOC_ROOT }
    foreach ($p in @('C:\app\documents\Operations', 'C:\CofP-Docs\Operations', 'D:\CofP-Docs\Operations')) {
        if (Test-Path $p) { return $p }
    }
    return $null
}

if ($SkipFiles) { Say 'Files: skipped by request.' }
else {
    $targets = @()
    $docRoot = Find-DocRoot
    if ($docRoot) { $targets += [pscustomobject]@{ Name = 'DocumentLibrary'; Path = $docRoot } }
    else { Fail 'the document library (Operations) was not found in any known location - nothing of it is backed up. Set COFP_DOC_ROOT or check where it lives.' }

    foreach ($t in @(
        @{ Name = 'InternalDocuments'; Path = 'C:\app\Internal\documents' },
        @{ Name = 'Uploads';           Path = 'C:\app\uploads' },
        @{ Name = 'ReportCards';       Path = 'C:\app\Internal\report-cards' }
    )) {
        if (Test-Path $t.Path) { $targets += [pscustomobject]@{ Name = $t.Name; Path = $t.Path } }
        else { Say "Files: $($t.Name) not present at $($t.Path) - nothing to copy (this is fine if the feature is unused)." }
    }

    $report['files'] = @{}
    foreach ($t in $targets) {
        try {
            $items = Get-ChildItem -Path $t.Path -Recurse -File -ErrorAction SilentlyContinue
            $count = ($items | Measure-Object).Count
            $srcMB = SizeMB (($items | Measure-Object -Property Length -Sum).Sum)

            if ($FilesMode -eq 'Zip') {
                $zip = Join-Path $filesDir ("{0}_{1}.zip" -f $t.Name, $stamp)
                Compress-Archive -Path (Join-Path $t.Path '*') -DestinationPath $zip -CompressionLevel Optimal -Force
                $outMB = SizeMB (Get-Item $zip).Length
                Say "Files: $($t.Name) - $count files, $srcMB MB -> $outMB MB zip"
                $report['files'][$t.Name] = @{ ok = $true; mode = 'Zip'; files = $count; sourceMB = $srcMB; zipMB = $outMB }
            }
            else {
                <# /E copies subdirectories, and there is deliberately NO /PURGE: the
                   mirror never deletes, so a file removed from the live folder by
                   mistake is still here. A true mirror would faithfully delete it too,
                   which is how people discover their "backup" was only a copy. #>
                $dest = Join-Path $filesDir $t.Name
                $rc = Start-Process robocopy -ArgumentList @("`"$($t.Path)`"", "`"$dest`"", '/E', '/COPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NP', "/LOG+:`"$logFile`"") -Wait -PassThru -WindowStyle Hidden
                # Robocopy exit codes below 8 are success (0 = nothing to do, 1 = copied, etc).
                if ($rc.ExitCode -ge 8) { Fail "robocopy returned $($rc.ExitCode) for $($t.Name)." }
                else { Say "Files: $($t.Name) - mirrored (append-only), robocopy $($rc.ExitCode)" }
                $report['files'][$t.Name] = @{ ok = ($rc.ExitCode -lt 8); mode = 'Mirror'; files = $count; sourceMB = $srcMB }
            }
        } catch {
            Fail "$($t.Name): $($_.Exception.Message)"
            $report['files'][$t.Name] = @{ ok = $false; error = $_.Exception.Message }
        }
    }
}

# ─────────────────────────────────────────────────────────────────────────────────
# 3. Retention
# ─────────────────────────────────────────────────────────────────────────────────
<# Keep every set from the last $KeepDailyDays days, plus the FIRST set of each month
   for $KeepMonthlySets months. The monthlies are what let you reach back past a
   problem nobody noticed for weeks.

   Retention runs only if nothing failed. Deleting old good copies on a night the new
   copy did not work is how one bad night turns into no backups at all. #>
if ($problems.Count -gt 0) {
    Say 'Retention: SKIPPED because this run had failures - no old copy will be deleted.'
}
else {
    $cutoff      = $started.Date.AddDays(-$KeepDailyDays)
    $monthCutoff = $started.Date.AddMonths(-$KeepMonthlySets)
    $deleted = 0
    foreach ($dir in @($dbDir, $filesDir)) {
        Get-ChildItem -Path $dir -File -Include *.zip, *.bak -ErrorAction SilentlyContinue | ForEach-Object {
            $f = $_
            if ($f.LastWriteTime -ge $cutoff) { return }                       # inside the daily window
            if ($f.LastWriteTime -lt $monthCutoff) { Remove-Item $f.FullName -Force; $deleted++; return }
            # Older than the daily window: keep it only if it is the oldest set in its month.
            $monthStart = Get-Date -Year $f.LastWriteTime.Year -Month $f.LastWriteTime.Month -Day 1 -Hour 0 -Minute 0 -Second 0
            $firstInMonth = Get-ChildItem -Path $dir -File -Filter ($f.Name -replace '_\d{4}-\d{2}-\d{2}_\d{6}', '_*') -ErrorAction SilentlyContinue |
                Where-Object { $_.LastWriteTime -ge $monthStart -and $_.LastWriteTime -lt $monthStart.AddMonths(1) } |
                Sort-Object LastWriteTime | Select-Object -First 1
            if (-not $firstInMonth -or $firstInMonth.FullName -ne $f.FullName) { Remove-Item $f.FullName -Force; $deleted++ }
        }
    }
    Get-ChildItem -Path $logDir -File -Filter 'backup_*.log' |
        Where-Object { $_.LastWriteTime -lt $started.Date.AddDays(-90) } | Remove-Item -Force
    Say "Retention: removed $deleted old file(s). Keeping $KeepDailyDays days plus $KeepMonthlySets monthly sets."
}

# ─────────────────────────────────────────────────────────────────────────────────
# 4. Status, for something other than a person to notice a failure
# ─────────────────────────────────────────────────────────────────────────────────
$ok = ($problems.Count -eq 0)
$status = [ordered]@{
    ok          = $ok
    finishedAt  = (Get-Date).ToString('s')
    startedAt   = $started.ToString('s')
    durationSec = [math]::Round(((Get-Date) - $started).TotalSeconds, 1)
    backupRoot  = $BackupRoot
    filesMode   = $FilesMode
    problems    = @($problems)
    detail      = $report
    offsiteCopy = $false   # still true until STEP 2 below is done. Be honest about it.
}
$statusPath = Join-Path $BackupRoot 'status.json'
$status | ConvertTo-Json -Depth 6 | Set-Content -Path $statusPath -Encoding UTF8

$totalMB = SizeMB ((Get-ChildItem -Path $BackupRoot -Recurse -File -ErrorAction SilentlyContinue |
    Measure-Object -Property Length -Sum).Sum)
Say "Total held in $BackupRoot : $totalMB MB"

if ($ok) {
    Say 'Backup finished: OK'
    exit 0
}
Say ("Backup finished with {0} problem(s): {1}" -f $problems.Count, ($problems -join ' | '))
exit 1

<#
    STEP 2 - THE PART THAT IS STILL MISSING
    ---------------------------------------
    Everything above is on the same server as the data it protects. To survive losing
    the machine or the hosting account, one of these needs doing as well:

      a) PULL from somewhere else. The dev machine (acp-client) already reaches the
         VPS. A scheduled task THERE that copies $BackupRoot down is the safer
         direction: the VPS holds no credentials to the copy, so a compromised VPS
         cannot reach back and delete it.

      b) PUSH to object storage with versioning and a retention lock (Backblaze B2,
         S3, or an existing Google/Microsoft account via rclone). Cheap at this size.
         Push means the server holds a credential, so scope that credential to
         write-only if the provider allows it.

    Whichever is chosen: it is children's PII plus household income, so encrypted in
    transit and at rest, credentials not in this repository, and ONE restore actually
    performed end to end before calling it done. An untested backup is a belief.
#>
