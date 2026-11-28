[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory)][string]$OutputRoot,
  [Parameter(Mandatory)][string]$ActiveShortcutPath
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'usage-storage-win.ps1')

if ($OutputRoot -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+(?:\\|$))' -or
    $ActiveShortcutPath -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+(?:\\|$))') {
  throw 'OutputRoot and ActiveShortcutPath must be absolute Windows paths'
}
$rootPath = [IO.Path]::GetFullPath($OutputRoot)
if ($rootPath -eq [IO.Path]::GetPathRoot($rootPath)) { throw 'OutputRoot must be a dedicated usage directory' }
$root = [IO.DirectoryInfo]::new($rootPath.TrimEnd('\', '/'))
Assert-ArforgePlainDirectory $root.FullName
$shortcut = [IO.FileInfo]::new($ActiveShortcutPath)
$versionPattern = '^1\.0\.0-\d{8}T\d{9}Z$'
$shell = New-Object -ComObject WScript.Shell

function Get-ArforgeActiveVersion {
  $shortcut.Refresh()
  Assert-ArforgePlainDirectory $shortcut.DirectoryName
  if (!$shortcut.Exists -or $shortcut.Extension -ine '.lnk' -or ($shortcut.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The current usage shortcut must be a regular .lnk file'
  }
  $target = $shell.CreateShortcut($shortcut.FullName).TargetPath
  if ($target -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+(?:\\|$))') {
    throw 'The current usage shortcut must target an absolute path'
  }
  $executable = [IO.FileInfo]::new($target)
  $version = $executable.Directory
  if ($executable.Name -ine 'Arforge.exe' -or $version.Name -cnotmatch $versionPattern -or
      $version.Parent.FullName -ine $root.FullName) {
    throw 'The current usage shortcut must target a version directly below OutputRoot'
  }
  Assert-ArforgePlainDirectory $version.FullName
  return $version
}

function Get-ArforgeUsageFile([string]$Version, [string]$RelativePath) {
  $file = [IO.FileInfo]::new((Join-Path $Version $RelativePath))
  Assert-ArforgePlainDirectory $file.DirectoryName
  if (!$file.Exists -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Expected a regular usage package file: $($file.FullName)"
  }
  return $file
}

function Assert-ArforgeVersionIdle([string]$Version) {
  $expectedExe = Join-Path $Version 'Arforge.exe'
  foreach ($process in Get-Process -Name 'Arforge' -ErrorAction SilentlyContinue) {
    if (!$process.Path -or $process.Path -ieq $expectedExe) {
      throw "Close the Arforge process before pruning $Version (PID $($process.Id))"
    }
  }
}

$current = Get-ArforgeActiveVersion
$lock = Enter-ArforgeUsageStorage $root.FullName
try {
  $current = Get-ArforgeActiveVersion
  $receipt = Get-ArforgeUsageFile $current.FullName 'acceptance-receipt.json'
  $delivery = Get-ArforgeUsageFile $current.FullName 'local-delivery.json'
  $proof = Get-Content -LiteralPath $receipt.FullName -Raw -Encoding utf8 | ConvertFrom-Json
  $metadata = Get-Content -LiteralPath $delivery.FullName -Raw -Encoding utf8 | ConvertFrom-Json
  if ($proof.status -cne 'passed' -or $metadata.acceptance.status -cne 'passed' -or
      $proof.executable -ine (Join-Path $current.FullName 'Arforge.exe') -or
      $proof.sourceTreeSha256 -notmatch '^[a-f0-9]{64}$' -or
      $proof.sourceTreeSha256 -cne $metadata.sourceManifest.sourceTreeSha256 -or
      $metadata.acceptance.receiptPath -cne $receipt.Name -or
      $metadata.acceptance.sha256 -ine (Get-FileHash -LiteralPath $receipt.FullName -Algorithm SHA256).Hash) {
    throw 'The shortcut target must have a matching passing runtime acceptance receipt'
  }
  $markers = @('Arforge.exe', 'resources/app.asar')
  foreach ($relative in $markers) {
    $file = Get-ArforgeUsageFile $current.FullName $relative
    $artifacts = @($proof.artifacts | Where-Object { $_.path -ceq $relative })
    if ($artifacts.Count -ne 1 -or $artifacts[0].size -ne $file.Length -or
        $artifacts[0].sha256 -ine (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash) {
      throw "The current usage package no longer matches its acceptance receipt: $relative"
    }
  }

  $versions = foreach ($candidate in $root.EnumerateDirectories()) {
    if ($candidate.Name -cnotmatch $versionPattern -or $candidate.Name -cge $current.Name -or
        ($candidate.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    try {
      foreach ($relative in $markers) { $null = Get-ArforgeUsageFile $candidate.FullName $relative }
    } catch {
      Write-Warning "Usage directory has no verified package layout and was kept: $($candidate.FullName)"
      continue
    }
    Assert-ArforgeVersionIdle $candidate.FullName
    $candidate
  }

  foreach ($candidate in $versions) {
    if ((Get-ArforgeActiveVersion).FullName -ine $current.FullName) {
      throw 'The active shortcut changed during version pruning'
    }
    Assert-ArforgeVersionIdle $candidate.FullName
    if ($PSCmdlet.ShouldProcess($candidate.FullName, 'Remove old Arforge usage version')) {
      Remove-ArforgeOwnedDirectory $root.FullName $candidate.FullName
      Write-Output $candidate.FullName
    }
  }
} finally {
  $lock.Dispose()
}
