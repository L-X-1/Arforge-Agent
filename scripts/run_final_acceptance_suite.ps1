[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("app", "core", "runtime", "tui", "agent-python", "python")]
    [string]$Suite,
    [ValidatePattern("^\d+/\d+$")]
    [string]$Shard = "",
    [string]$ResultDirectory = ""
)

$ErrorActionPreference = "Stop"
if (-not [string]::IsNullOrWhiteSpace($Shard) -and $Suite -ne "runtime") {
    throw "-Shard is only supported for the runtime suite."
}
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
. (Join-Path $root "packages\desktop\scripts\usage-storage-win.ps1")
if ([string]::IsNullOrWhiteSpace($ResultDirectory)) {
    $ResultDirectory = Join-Path $root "artifacts\final-acceptance"
}
if (-not (Test-Path -LiteralPath $ResultDirectory -PathType Container)) {
    $null = New-Item -ItemType Directory -Path $ResultDirectory
}

$bun = Join-Path $root ".tools\bun-1.3.14\bun.exe"
$python = Join-Path $root ".venv\Scripts\python.exe"
$timestamp = [DateTime]::UtcNow.ToString("yyyyMMddTHHmmssfffffffZ")
$runId = [Guid]::NewGuid().ToString('N').Substring(0, 8)
$suiteLabel = if ([string]::IsNullOrWhiteSpace($Shard)) {
    $Suite
} else {
    "$Suite-shard-$($Shard.Replace('/', '-of-'))"
}
$stdout = Join-Path $ResultDirectory "$suiteLabel-$timestamp-$runId.stdout.log"
$stderr = Join-Path $ResultDirectory "$suiteLabel-$timestamp-$runId.stderr.log"
$resultPath = Join-Path $ResultDirectory "$suiteLabel-latest.json"

switch ($Suite) {
    "app" {
        $executable = $bun
        $arguments = @("test")
        $workingDirectory = Join-Path $root "packages\app"
    }
    "core" {
        $executable = $bun
        $arguments = @("test", "--timeout", "30000")
        $workingDirectory = Join-Path $root "packages\core"
    }
    "runtime" {
        $executable = $bun
        $arguments = @("test", "--timeout", "30000", "--only-failures")
        if (-not [string]::IsNullOrWhiteSpace($Shard)) {
            $arguments += "--shard=$Shard"
        }
        $workingDirectory = Join-Path $root "packages\arforge"
    }
    "tui" {
        $executable = $bun
        $arguments = @("test", "--timeout", "30000", "--only-failures")
        $workingDirectory = Join-Path $root "packages\tui"
    }
    "agent-python" {
        $executable = $bun
        $arguments = @("test")
        $workingDirectory = Join-Path $root "packages\agent-python"
    }
    "python" {
        $executable = $python
        $arguments = @("-m", "pytest", "-q", "tests")
        $workingDirectory = $root
    }
}

$started = [DateTime]::UtcNow
$tempParent = [IO.Path]::GetTempPath()
Assert-ArforgePlainDirectory $tempParent
$tempDirectory = Join-Path $tempParent "arforge-final-acceptance-$([Guid]::NewGuid().ToString('N'))"
$previousTemp = @{}
$ownsTemp = $false
$suiteError = $null
$cleanupError = $null
$rawExitCode = $null
try {
    New-Item -ItemType Directory -Path $tempDirectory | Out-Null
    $ownsTemp = $true
    foreach ($name in @("TEMP", "TMP", "TMPDIR")) {
        $previousTemp[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
        [Environment]::SetEnvironmentVariable($name, $tempDirectory, "Process")
    }
    $process = Start-Process `
        -FilePath $executable `
        -ArgumentList $arguments `
        -WorkingDirectory $workingDirectory `
        -WindowStyle Hidden `
        -RedirectStandardOutput $stdout `
        -RedirectStandardError $stderr `
        -Wait `
        -PassThru
    $rawExitCode = $process.ExitCode
    if ($null -eq $rawExitCode) {
        throw "Acceptance suite '$Suite' completed without an observable process exit code."
    }
} catch {
    $suiteError = $_
} finally {
    foreach ($name in $previousTemp.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previousTemp[$name], "Process")
    }
    if ($ownsTemp) {
        try { Remove-ArforgeOwnedDirectory $tempParent $tempDirectory } catch { $cleanupError = $_ }
    }
}
$exitCode = if ($null -eq $rawExitCode -or ($rawExitCode -eq 0 -and $cleanupError)) { 1 } else { [int]$rawExitCode }
$cleanupStatus = if ($cleanupError) { "failed" } elseif ($ownsTemp) { "removed" } else { "not-created" }
$finished = [DateTime]::UtcNow
$result = [ordered]@{
    schema_version = 1
    suite = $Suite
    shard = if ([string]::IsNullOrWhiteSpace($Shard)) { $null } else { $Shard }
    started_at = $started.ToString("o")
    finished_at = $finished.ToString("o")
    duration_seconds = [Math]::Round(($finished - $started).TotalSeconds, 3)
    exit_code = $exitCode
    suite_exit_code = $rawExitCode
    temporary_cleanup = $cleanupStatus
    cleanup_error = if ($cleanupError) { $cleanupError.Exception.Message } else { $null }
    stdout = $stdout
    stderr = $stderr
}
$pendingReceipt = "$resultPath.$runId.tmp"
try {
    [IO.File]::WriteAllText(
        $pendingReceipt, (($result | ConvertTo-Json -Depth 3) + "`n"),
        (New-Object System.Text.UTF8Encoding($false))
    )
    try {
        [IO.File]::Move($pendingReceipt, $resultPath)
    } catch [IO.IOException] {
        if (![IO.File]::Exists($resultPath)) { throw }
        [IO.File]::Replace($pendingReceipt, $resultPath, [NullString]::Value)
    }
} finally {
    [IO.File]::Delete($pendingReceipt)
}
if ($cleanupError) { Write-Warning $cleanupError.Exception.Message }
if ($suiteError) { throw $suiteError }
exit $exitCode
