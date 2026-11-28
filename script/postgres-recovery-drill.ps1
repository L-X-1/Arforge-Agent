[CmdletBinding()]
param(
  [string]$BackupFile,
  [string]$DatabaseUrl,
  [string]$AdminDatabaseUrl,
  [string]$BackupDirectory = (Join-Path $env:LOCALAPPDATA "Arforge\backups\postgresql"),
  [string]$ReportDirectory,
  [string]$KeyFile,
  [string]$PostgresBin = "C:\Program Files\PostgreSQL\17\bin"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot "postgres-backup-crypto.ps1")
if ([string]::IsNullOrWhiteSpace($ReportDirectory)) {
  # Packaged runtimes do not have a repository artifacts directory. Default the
  # drill report next to the backups; an explicit -ReportDirectory still wins.
  $ReportDirectory = Join-Path ([IO.Path]::GetFullPath($BackupDirectory)) "recovery-drills"
}

function Get-DatabaseConnection([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) {
    throw "A PostgreSQL connection URL is required."
  }

  $uri = [Uri]$Value
  if ($uri.Scheme -notin @("postgres", "postgresql")) {
    throw "The database URL must use the postgres or postgresql scheme."
  }

  $userInfo = $uri.UserInfo.Split(":", 2)
  if ($userInfo.Count -ne 2) {
    throw "The database URL must include a username and password."
  }

  [pscustomobject]@{
    Host = $uri.Host
    Port = if ($uri.IsDefaultPort) { 5432 } else { $uri.Port }
    Database = [Uri]::UnescapeDataString($uri.AbsolutePath.TrimStart("/"))
    Username = [Uri]::UnescapeDataString($userInfo[0])
    Password = [Uri]::UnescapeDataString($userInfo[1])
  }
}

function Invoke-PostgresTool(
  [string]$Executable,
  [object]$Connection,
  [string[]]$Arguments
) {
  $previous = $env:PGPASSWORD
  try {
    $env:PGPASSWORD = $Connection.Password
    $output = & $Executable @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) {
      throw "$([IO.Path]::GetFileName($Executable)) failed: $($output -join [Environment]::NewLine)"
    }
    return @($output)
  } finally {
    if ($null -eq $previous) {
      Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
    } else {
      $env:PGPASSWORD = $previous
    }
  }
}

function Get-Sha256([string]$Path) {
  $stream = [IO.File]::OpenRead($Path)
  try {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
      return ([BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace("-", "")
    } finally {
      $algorithm.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}

function Get-TableEvidence([string]$Psql, [object]$Connection) {
  $arguments = @(
    "--host", $Connection.Host,
    "--port", "$($Connection.Port)",
    "--username", $Connection.Username,
    "--dbname", $Connection.Database,
    "--no-psqlrc",
    "--quiet",
    "--tuples-only",
    "--no-align",
    "--no-password",
    "--set", "ON_ERROR_STOP=1",
    "--file", (Join-Path $PSScriptRoot "postgres-recovery-table-evidence.sql")
  )
  try {
    $output = Invoke-PostgresTool $Psql $Connection $arguments
  } catch {
    # Native errors can contain sensitive values from a custom type.
    throw "Table content comparison failed. Check the database and read permissions."
  }

  $evidence = [System.Collections.Specialized.OrderedDictionary]::new([StringComparer]::Ordinal)
  $utf8 = [Text.UTF8Encoding]::new($false, $true)
  try {
    foreach ($line in $output) {
      $entry = ConvertFrom-Json -InputObject $line
      if ($entry.tableUtf8 -cnotmatch '^(?:[0-9a-f]{2})+$' -or $entry.sha256 -cnotmatch '^[0-9a-f]{64}$' -or
          ($entry.rows -isnot [int] -and $entry.rows -isnot [long]) -or $entry.rows -lt 0) {
        throw "Invalid comparison record."
      }
      $bytes = for ($i = 0; $i -lt $entry.tableUtf8.Length; $i += 2) {
        [Convert]::ToByte($entry.tableUtf8.Substring($i, 2), 16)
      }
      $evidence.Add($utf8.GetString([byte[]]$bytes), $entry)
    }
  } catch {
    throw "PostgreSQL returned invalid table comparison evidence."
  }
  return $evidence
}

$appUrl = if ([string]::IsNullOrWhiteSpace($DatabaseUrl)) {
  $processAppUrl = [Environment]::GetEnvironmentVariable("ARFORGE_DB_URL", "Process")
  if ([string]::IsNullOrWhiteSpace($processAppUrl)) {
    [Environment]::GetEnvironmentVariable("ARFORGE_DB_URL", "User")
  } else {
    $processAppUrl
  }
} else {
  $DatabaseUrl
}
$adminUrl = if (![string]::IsNullOrWhiteSpace($AdminDatabaseUrl)) {
  $AdminDatabaseUrl
} elseif (![string]::IsNullOrWhiteSpace($env:ARFORGE_DB_ADMIN_URL)) {
  $env:ARFORGE_DB_ADMIN_URL
} else {
  $env:ARFORGE_DB_URL
}
$app = Get-DatabaseConnection $appUrl
$admin = Get-DatabaseConnection $adminUrl
if ($admin.Username -eq $app.Username) {
  throw "The recovery drill requires a separate PostgreSQL maintenance role that can create and drop a temporary database."
}
if ($admin.Host -ne $app.Host -or $admin.Port -ne $app.Port) {
  throw "The recovery drill requires the maintenance connection to use the same PostgreSQL host and port as the application connection."
}
$adminSource = [pscustomobject]@{
  Host = $admin.Host
  Port = $admin.Port
  Database = $app.Database
  Username = $admin.Username
  Password = $admin.Password
}

$pgRestore = Join-Path $PostgresBin "pg_restore.exe"
$psql = Join-Path $PostgresBin "psql.exe"
$createDb = Join-Path $PostgresBin "createdb.exe"
$dropDb = Join-Path $PostgresBin "dropdb.exe"
@($pgRestore, $psql, $createDb, $dropDb) | ForEach-Object {
  if (!(Test-Path -LiteralPath $_ -PathType Leaf)) {
    throw "Required PostgreSQL tool was not found: $_"
  }
}

$selectedBackup = if (![string]::IsNullOrWhiteSpace($BackupFile)) {
  [IO.Path]::GetFullPath($BackupFile)
} else {
  $latest = Get-ChildItem -LiteralPath ([IO.Path]::GetFullPath($BackupDirectory)) -Filter "arforge-*.dump.enc" -File |
    Sort-Object LastWriteTimeUtc -Descending |
    Select-Object -First 1
  if ($null -eq $latest) {
    throw "No Arforge PostgreSQL backup was found."
  }
  $latest.FullName
}
if (!(Test-Path -LiteralPath $selectedBackup -PathType Leaf)) {
  throw "Backup file does not exist: $selectedBackup"
}

$manifestPath = $selectedBackup -replace "\.dump\.enc$", ".manifest.json"
if (!(Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
  throw "Backup manifest is missing: $manifestPath"
}
$manifest = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
$actualHash = Get-Sha256 $selectedBackup
if ($manifest.formatVersion -ne 2 -or $actualHash -ne $manifest.encrypted.sha256) {
  throw "Backup checksum does not match its manifest."
}
if (
  $manifest.encryption.algorithm -ne "AES-256-CBC" -or
  $manifest.encryption.authentication -ne "HMAC-SHA256" -or
  $manifest.encryption.hmacScope -ne "IV || ciphertext"
) {
  throw "The backup manifest declares an unsupported encryption format."
}
$temporaryDump = Join-Path ([IO.Path]::GetTempPath()) "arforge-restore-$([Guid]::NewGuid().ToString('N')).dump"
try {
  Unprotect-ArforgeBackup `
    $selectedBackup `
    $temporaryDump `
    $manifest.encryption.ivBase64 `
    $manifest.encryption.hmacSha256 `
    $KeyFile
  $plainHash = Get-Sha256 $temporaryDump
  if ($plainHash -ne $manifest.plaintext.sha256) {
    throw "Decrypted backup checksum does not match its manifest."
  }
  $null = Invoke-PostgresTool $pgRestore $app @("--list", $temporaryDump)

  $runId = [Guid]::NewGuid().ToString('N').Substring(0, 16)
  $drillName = "arforge_restore_drill_$runId"
  $drillAdmin = [pscustomobject]@{
    Host = $admin.Host
    Port = $admin.Port
    Database = $drillName
    Username = $admin.Username
    Password = $admin.Password
  }
  $created = $false
  $started = Get-Date
  $cleanupSucceeded = $false

  try {
    $null = Invoke-PostgresTool $createDb $admin @(
    "--host", $admin.Host,
    "--port", "$($admin.Port)",
    "--username", $admin.Username,
    "--maintenance-db", $admin.Database,
    "--owner", $app.Username,
    $drillName
  )
  $created = $true
  $null = Invoke-PostgresTool $pgRestore $drillAdmin @(
    "--host", $drillAdmin.Host,
    "--port", "$($drillAdmin.Port)",
    "--username", $drillAdmin.Username,
    "--dbname", $drillAdmin.Database,
    "--no-owner",
    "--no-privileges",
    "--exit-on-error",
    $temporaryDump
  )

    $sourceEvidence = Get-TableEvidence $psql $adminSource
    $restoredEvidence = Get-TableEvidence $psql $drillAdmin
    $allTables = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $allTables.UnionWith([string[]]@($sourceEvidence.Keys))
    $allTables.UnionWith([string[]]@($restoredEvidence.Keys))
    $productionCounts = [System.Collections.Specialized.OrderedDictionary]::new([StringComparer]::Ordinal)
    $restoredCounts = [System.Collections.Specialized.OrderedDictionary]::new([StringComparer]::Ordinal)
    foreach ($table in $sourceEvidence.Keys) { $productionCounts.Add($table, $sourceEvidence[$table].rows) }
    foreach ($table in $restoredEvidence.Keys) { $restoredCounts.Add($table, $restoredEvidence[$table].rows) }
    $mismatches = @(foreach ($table in $allTables) {
      $production = $sourceEvidence[$table]
      $restored = $restoredEvidence[$table]
      if ($null -eq $production -or $null -eq $restored -or
          $production.rows -ne $restored.rows -or $production.sha256 -cne $restored.sha256) {
        [ordered]@{ table = $table; production = $productionCounts[$table]; restored = $restoredCounts[$table] }
      }
    })
  } finally {
    # A passing report may only be published after the temporary database was
    # successfully removed. Record the cleanup outcome instead of assuming it.
    if ($created) {
      try {
        $null = Invoke-PostgresTool $dropDb $admin @(
        "--host", $admin.Host,
        "--port", "$($admin.Port)",
        "--username", $admin.Username,
        "--maintenance-db", $admin.Database,
        "--if-exists",
        "--force",
        $drillName
        )
        $cleanupSucceeded = $true
      } catch {
        $cleanupSucceeded = $false
      }
    }
  }

  $reportRoot = [IO.Path]::GetFullPath($ReportDirectory)
  New-Item -ItemType Directory -Path $reportRoot -Force | Out-Null
  $reportPath = Join-Path $reportRoot "postgres-recovery-$((Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmss'))-$runId.json"
  $report = [ordered]@{
    formatVersion = 2
    product = "Arforge"
    startedAtUtc = $started.ToUniversalTime().ToString("o")
    completedAtUtc = (Get-Date).ToUniversalTime().ToString("o")
    sourceDatabase = $app.Database
    temporaryDatabase = $drillName
    backupFile = [IO.Path]::GetFileName($selectedBackup)
    encryptedBackupSha256 = $actualHash
    plaintextBackupSha256 = $plainHash
    encryption = $manifest.encryption.algorithm
    authentication = $manifest.encryption.authentication
    checksumVerified = $true
    authenticationVerified = $true
    restoreListVerified = $true
    tableCount = $allTables.Count
    productionRows = [long](($productionCounts.Values | Measure-Object -Sum).Sum)
    restoredRows = [long](($restoredCounts.Values | Measure-Object -Sum).Sum)
    sourceTableCounts = $productionCounts
    restoredTableCounts = $restoredCounts
    rowContent = [ordered]@{
      algorithm = "postgres-ordered-row-sha256-v1"
      scope = "live-source"
      comparedTables = $allTables.Count
      differentTables = @($mismatches | ForEach-Object { $_.table })
    }
    mismatchCount = $mismatches.Count
    mismatches = $mismatches
    temporaryDatabaseRemoved = $cleanupSucceeded
    passed = ($mismatches.Count -eq 0 -and $cleanupSucceeded)
  }
  $temporaryReport = Join-Path $reportRoot ".$runId.tmp"
  try {
    $json = $report | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText($temporaryReport, $json, [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($temporaryReport, $reportPath)
  } finally {
    Remove-Item -LiteralPath $temporaryReport -Force -ErrorAction SilentlyContinue
  }
  $report + [ordered]@{ report = $reportPath } | ConvertTo-Json -Depth 6

  if (-not $cleanupSucceeded) {
    throw "Temporary recovery database cleanup failed; the drill report is not a passing result. See $reportPath."
  }
  if ($mismatches.Count -ne 0) {
    throw "Recovery drill found $($mismatches.Count) table(s) with row differences. See $reportPath."
  }
} finally {
  Remove-Item -LiteralPath $temporaryDump -Force -ErrorAction SilentlyContinue
}
