<#  Back up the CofPMillstadt database, check the backup can be read, and (if 7-Zip is
    installed) make an encrypted copy to take off the server.

    RUN THIS ON THE VPS, before any database migration, in PowerShell:
        powershell -ExecutionPolicy Bypass -File C:\app\Internal\backup_database.ps1

    What it does
      1. BACKUP DATABASE ... WITH COPY_ONLY, CHECKSUM. COPY_ONLY means it never interferes
         with any other backup schedule. SQL Server Express cannot compress or encrypt a
         backup itself, so the .bak is plain.
      2. RESTORE VERIFYONLY ... WITH CHECKSUM: proves the file is complete and readable.
         (It does not restore anything and changes nothing.)
      3. Prints the row counts of the main tables, so a test restore can be compared.
      4. If 7-Zip is installed, writes an AES-256 encrypted .7z of the backup, with a
         password you type (it is not stored anywhere). That .7z is the file to copy off
         the server. Without 7-Zip it tells you so: the .bak holds children's records and
         must not be copied anywhere unencrypted.

    This is a ONE-OFF safety copy before a migration. It is not the ongoing backup the
    server still needs (off-site, versioned, encrypted, restore-tested); see the Backlog
    in .kiro/steering/urls.md.
#>
$ErrorActionPreference = 'Stop'
$Sqlcmd   = 'C:\Program Files\Microsoft SQL Server\Client SDK\ODBC\170\Tools\Binn\sqlcmd.exe'
# '.' is the local machine over shared memory, which works even when SQL Browser is off.
$Instance = '.\SQLEXPRESS'
$Db       = 'CofPMillstadt'
$Stamp    = Get-Date -Format 'yyyyMMdd_HHmm'

if (-not (Test-Path $Sqlcmd)) { $Sqlcmd = 'sqlcmd' }

function Invoke-Sql([string]$Query) {
    # Native-command stderr must not be turned into a PowerShell error by 'Stop'; the exit
    # code is what decides success.
    $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $out = & $Sqlcmd -S $Instance -E -b -h -1 -W -Q "SET NOCOUNT ON; $Query" 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = $prev
    if ($code -ne 0) { throw ("SQL failed:`n" + ($out -join "`n")) }
    return ($out | Where-Object { "$_".Trim() -ne '' })
}

# The SQL Server service writes the file, so use the folder it already owns.
$Dir = (Invoke-Sql "SELECT CAST(SERVERPROPERTY('InstanceDefaultBackupPath') AS NVARCHAR(400));" | Select-Object -First 1)
$Dir = "$Dir".Trim()
if (-not $Dir -or $Dir -eq 'NULL') {
    $Dir = (Get-ChildItem 'C:\Program Files\Microsoft SQL Server' -Directory -Filter 'MSSQL*.SQLEXPRESS' |
            Select-Object -First 1 | ForEach-Object { Join-Path $_.FullName 'MSSQL\Backup' })
}
if (-not $Dir -or -not (Test-Path $Dir)) { throw "Could not find SQL Server's backup folder. Nothing was backed up." }
$Bak = Join-Path $Dir "$($Db)_$Stamp.bak"

Write-Host ""
Write-Host "1. Backing up $Db to $Bak ..." -ForegroundColor Cyan
Invoke-Sql "BACKUP DATABASE [$Db] TO DISK = N'$Bak' WITH COPY_ONLY, CHECKSUM, INIT, NAME = N'$Db before migration $Stamp';" | Out-Null

Write-Host "2. Verifying the backup file ..." -ForegroundColor Cyan
Invoke-Sql "RESTORE VERIFYONLY FROM DISK = N'$Bak' WITH CHECKSUM;" | Out-Null
$SizeMb = [math]::Round((Get-Item $Bak).Length / 1MB, 1)
Write-Host "   OK: the backup is complete and readable ($SizeMb MB)." -ForegroundColor Green

Write-Host "3. Row counts at the time of the backup:" -ForegroundColor Cyan
$Tables = 'rptMasterEnrollment','PreEnrollment','ParentInterviews','ISBETracking','ChildFiles','Staff','EnrollmentHistory','MonthlyReporting'
foreach ($t in $Tables) {
    $n = Invoke-Sql "IF OBJECT_ID(N'[$Db].dbo.[$t]') IS NULL SELECT N'(no table)' ELSE SELECT CAST(COUNT(*) AS NVARCHAR(20)) FROM [$Db].dbo.[$t];"
    Write-Host ("   {0,-22} {1}" -f $t, ($n | Select-Object -First 1))
}

$SevenZip = @('C:\Program Files\7-Zip\7z.exe', 'C:\Program Files (x86)\7-Zip\7z.exe') | Where-Object { Test-Path $_ } | Select-Object -First 1
Write-Host ""
if ($SevenZip) {
    Write-Host "4. Making an encrypted copy to take off the server." -ForegroundColor Cyan
    $p1 = Read-Host -AsSecureString "   Choose a password for the copy (write it down somewhere safe)"
    $p2 = Read-Host -AsSecureString "   Type it again"
    $plain1 = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p1))
    $plain2 = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($p2))
    if (-not $plain1 -or $plain1 -ne $plain2) { throw "The passwords did not match. The backup itself is fine: $Bak" }
    $OutDir = 'C:\app\backups'
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $Arc = Join-Path $OutDir "$($Db)_$Stamp.7z"
    & $SevenZip a -t7z -mhe=on "-p$plain1" $Arc $Bak | Out-Null
    $made = $LASTEXITCODE
    if ($made -eq 0) { & $SevenZip t "-p$plain1" $Arc | Out-Null; $tested = $LASTEXITCODE } else { $tested = 1 }
    $plain1 = $null; $plain2 = $null
    if ($made -ne 0) { throw "7-Zip could not make the encrypted copy. The backup itself is fine: $Bak" }
    if ($tested -ne 0) { throw "The encrypted copy did not test clean. The backup itself is fine: $Bak" }
    Write-Host "   OK: $Arc" -ForegroundColor Green
    Write-Host ""
    Write-Host "NOW: copy $Arc OFF this server (to the office PC, or OneDrive), and keep the password apart from it." -ForegroundColor Yellow
} else {
    Write-Host "4. 7-Zip is not installed, so no encrypted copy was made." -ForegroundColor Yellow
    Write-Host "   The backup is at: $Bak"
    Write-Host "   It holds children's records UNENCRYPTED. Do not email it or put it in a plain shared folder."
    Write-Host "   Either install 7-Zip (https://www.7-zip.org) and run this script again, or copy it to a"
    Write-Host "   BitLocker-encrypted drive or a OneDrive Personal Vault."
}
Write-Host ""
Write-Host "Done. Tell Kiro the line from step 2 (OK ... MB) and the counts from step 3." -ForegroundColor Cyan
