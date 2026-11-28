param([string]$OutputFixtureParent = '')

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'usage-storage-win.ps1')

function Assert-Condition([bool]$Condition, [string]$Message) {
  if (!$Condition) { throw $Message }
}

function Expect-Failure([scriptblock]$Action, [string]$Message) {
  try { & $Action | Out-Null } catch {
    if ($_.Exception.Message -like "*$Message*") { return }
    throw
  }
  throw "Expected failure: $Message"
}

# Exercise the real PowerShell entry point with predictable stand-ins for the toolchain and network.
function Invoke-TestDownload([switch]$UseBasicParsing, [string]$Uri, [string]$OutFile, [int]$TimeoutSec) {
  [IO.File]::WriteAllText($OutFile, 'mock ripgrep archive')
}

function Expand-TestArchive([string]$LiteralPath, [string]$DestinationPath) {
  $expanded = Join-Path $DestinationPath 'ripgrep-15.1.0-x86_64-pc-windows-msvc'
  [IO.Directory]::CreateDirectory($expanded) | Out-Null
  foreach ($item in 'rg.exe', 'COPYING', 'LICENSE-MIT', 'UNLICENSE') {
    [IO.File]::WriteAllText((Join-Path $expanded $item), $item)
  }
}

function Get-TestFileHash([string]$LiteralPath, [string]$Algorithm) {
  if ([IO.Path]::GetFileName($LiteralPath) -eq 'ripgrep-15.1.0-x86_64-pc-windows-msvc.zip') {
    return @{Hash = '124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a'}
  }
  Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm
}

function Move-TestItem([string]$LiteralPath, [string]$Destination) {
  if ($env:ARFORGE_TEST_BUILD_FAILURE -eq 'publish') {
    $partial = Join-Path $Destination 'win-unpacked'
    [IO.Directory]::CreateDirectory($partial) | Out-Null
    [IO.File]::WriteAllText((Join-Path $partial 'Arforge.exe'), 'partial copy')
    throw 'Simulated cross-volume copy failure'
  }
  Microsoft.PowerShell.Management\Move-Item -LiteralPath $LiteralPath -Destination $Destination
}

Set-Alias Invoke-WebRequest Invoke-TestDownload
Set-Alias Expand-Archive Expand-TestArchive
Set-Alias Get-FileHash Get-TestFileHash
Set-Alias Move-Item Move-TestItem

function New-UsageFixture([string]$Path) {
  [IO.Directory]::CreateDirectory((Join-Path $Path 'resources')) | Out-Null
  [IO.File]::WriteAllText((Join-Path $Path 'Arforge.exe'), 'fixture app')
  [IO.File]::WriteAllText((Join-Path $Path 'resources/app.asar'), 'fixture asar')
}

function Write-AcceptanceFixture([string]$Path) {
  $artifacts = foreach ($relative in 'Arforge.exe', 'resources/app.asar') {
    $file = Get-Item -LiteralPath (Join-Path $Path $relative)
    @{path = $relative; size = $file.Length; sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash}
  }
  $receipt = Join-Path $Path 'acceptance-receipt.json'
  $sourceHash = 'a' * 64
  @{
    status = 'passed'; executable = (Join-Path $Path 'Arforge.exe'); artifacts = @($artifacts); sourceTreeSha256 = $sourceHash
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $receipt -Encoding utf8
  @{
    acceptance = @{status = 'passed'; receiptPath = 'acceptance-receipt.json'
      sha256 = (Get-FileHash -LiteralPath $receipt -Algorithm SHA256).Hash}
    sourceManifest = @{sourceTreeSha256 = $sourceHash}
  } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $Path 'local-delivery.json') -Encoding utf8
}

$tempRoot = [IO.Path]::GetTempPath()
$run = Join-Path $tempRoot "arforge-usage-storage-test-$([Guid]::NewGuid().ToString('N'))"
$outputRun = $null
$savedEnvironment = @{}
foreach ($name in 'TEMP', 'TMP', 'ARFORGE_TEST_BUILD_FAILURE', 'ARFORGE_CHANNEL') {
  $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
try {
  $fixture = Join-Path $run 'fixture'
  $fixtureScripts = Join-Path $fixture 'packages/desktop/scripts'
  $sharedDependencies = Join-Path $fixture 'packages/arforge/node_modules'
  [IO.Directory]::CreateDirectory($fixtureScripts) | Out-Null
  [IO.Directory]::CreateDirectory($sharedDependencies) | Out-Null
  if ($OutputFixtureParent) {
    Assert-ArforgePlainDirectory $OutputFixtureParent
    $outputRun = Join-Path $OutputFixtureParent "arforge-usage-storage-test-$([Guid]::NewGuid().ToString('N'))"
    [IO.Directory]::CreateDirectory($outputRun) | Out-Null
  }
  $dependencyWitness = Join-Path $sharedDependencies 'leave-me.txt'
  [IO.File]::WriteAllText($dependencyWitness, 'shared dependency')
  foreach ($name in 'build-usage-win.ps1', 'usage-storage-win.ps1') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $fixtureScripts
  }
  $builder = Join-Path $fixtureScripts 'build-usage-win.ps1'
  $bun = Join-Path $run 'mock-bun.ps1'
  @'
$global:LASTEXITCODE = 0
switch ($args[1]) {
  snapshot {
    [IO.File]::WriteAllText((Join-Path ([IO.Path]::GetTempPath()) 'tool-owned.tmp'), 'child tool scratch')
    [IO.File]::WriteAllText($args[3], '{}')
    if ($env:ARFORGE_TEST_BUILD_FAILURE -eq 'snapshot') { $global:LASTEXITCODE = 17 }
  }
  finalize {
    [IO.File]::WriteAllText((Join-Path $args[4] 'local-delivery.json'), '{"desktopShortcutCreated":false}')
    [IO.File]::WriteAllText((Join-Path $args[4] 'acceptance-receipt.json'), '{"status":"pending"}')
    if ($env:ARFORGE_TEST_BUILD_FAILURE -eq 'finalize') { $global:LASTEXITCODE = 17 }
  }
  default {
    if ($args[0] -eq '../arforge/script/build-node.ts') {
      [IO.Directory]::CreateDirectory($env:ARFORGE_NODE_OUT) | Out-Null
      [IO.File]::WriteAllText((Join-Path $env:ARFORGE_NODE_OUT 'node.js'), 'node bundle')
    } elseif ($args[2] -eq 'electron-vite') {
      if (!(Test-Path -LiteralPath (Join-Path $env:ARFORGE_NODE_OUT 'node_modules/leave-me.txt'))) {
        throw 'The stage cannot resolve the testing dependency fixture'
      }
      if ($env:ARFORGE_TEST_BUILD_FAILURE -eq 'vite') { $global:LASTEXITCODE = 17 }
    } elseif ($args[2] -eq 'electron-builder') {
      $unpacked = Join-Path $env:ARFORGE_DESKTOP_PACKAGE_OUT 'win-unpacked'
      $readOnly = Join-Path $env:ARFORGE_DESKTOP_OUT 'read-only-fixture'
      [IO.Directory]::CreateDirectory($readOnly) | Out-Null
      [IO.File]::SetAttributes($readOnly, [IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReadOnly)
      foreach ($child in 'resources/ripgrep', 'resources/windows-sandbox') {
        [IO.Directory]::CreateDirectory((Join-Path $unpacked $child)) | Out-Null
      }
      foreach ($file in 'Arforge.exe', 'resources/app.asar', 'resources/ripgrep/rg.exe', 'resources/windows-sandbox/arforge-sandbox.exe') {
        [IO.File]::WriteAllText((Join-Path $unpacked $file), $file)
      }
      if ($env:ARFORGE_TEST_BUILD_FAILURE -eq 'package') { $global:LASTEXITCODE = 17 }
    }
  }
}
'@ | Set-Content -LiteralPath $bun -Encoding utf8
  $staging = Join-Path $run 'staging'
  [IO.Directory]::CreateDirectory($staging) | Out-Null
  $env:TEMP = $staging
  $env:TMP = $staging
  $env:ARFORGE_CHANNEL = 'before-build'
  Assert-Condition ([IO.Path]::GetTempPath().TrimEnd('\', '/') -ieq $staging) 'The mock build temp path is outside the fixture'
  $location = (Get-Location).Path

  $failures = [ordered]@{
    snapshot = 'Source provenance capture failed'; vite = 'Normal prod Desktop build failed';
    package = 'Local unpacked packaging failed'; finalize = 'Source or artifact provenance failed'; publish = 'Simulated cross-volume copy failure'
  }
  foreach ($phase in @('success') + @($failures.Keys)) {
    $outputParent = if ($outputRun) { $outputRun } else { $run }
    $output = Join-Path $outputParent "output-$phase"
    $env:ARFORGE_TEST_BUILD_FAILURE = $phase
    $failure = $null
    try { $published = & $builder -OutputRoot $output -BunPath $bun } catch { $failure = $_ }
    if ($phase -eq 'success') {
      if ($failure) { throw $failure }
      Assert-Condition (Test-Path -LiteralPath (Join-Path $published 'Arforge.exe') -PathType Leaf) 'Successful build failed to publish'
      $acceptance = Get-Content -LiteralPath (Join-Path $published 'acceptance-receipt.json') -Raw | ConvertFrom-Json
      Assert-Condition ($acceptance.status -eq 'pending') 'Packaging changed the runtime acceptance contract'
    } else {
      Assert-Condition ($null -ne $failure) "Expected build failure at $phase"
      if ($failure.Exception.Message -notlike "*$($failures[$phase])*") { throw $failure }
      if (Test-Path -LiteralPath $output) {
        Assert-Condition (@(Get-ChildItem -LiteralPath $output -Force).Count -eq 0) "Failed build published or leaked a package at $phase"
      }
    }
    Assert-Condition (@(Get-ChildItem -LiteralPath $staging -Force).Count -eq 0) "Build staging leaked at $phase"
    Assert-Condition ([IO.File]::ReadAllText($dependencyWitness) -eq 'shared dependency') "Stage cleanup traversed a junction at $phase"
    Assert-Condition ($env:ARFORGE_CHANNEL -eq 'before-build' -and (Get-Location).Path -eq $location) "Build environment leaked at $phase"
    Assert-Condition ($env:TEMP -eq $staging -and $env:TMP -eq $staging) "Temporary file environment leaked at $phase"
    if (Test-Path -LiteralPath $output) {
      Assert-Condition (!(Test-Path -LiteralPath (Join-Path $output '.arforge-usage.lock'))) "Storage lock leaked at $phase"
    }
    Write-Output "PASS build $phase"
  }

  $output = Join-Path $run 'retention'
  $current = Join-Path $output '1.0.0-20261128T000000000Z'
  $old = Join-Path $output '1.0.0-20261127T000000000Z'
  $newer = Join-Path $output '1.0.0-20261128T000000001Z'
  $linkVersion = Join-Path $output '1.0.0-20261126T000000000Z'
  $foreign = Join-Path $output 'personal'
  New-UsageFixture $current
  New-UsageFixture $old
  New-UsageFixture $newer
  New-UsageFixture $foreign
  [IO.Directory]::CreateDirectory((Join-Path $output '1.0.0-20261125T000000000Z')) | Out-Null
  New-Item -ItemType Junction -Path $linkVersion -Target $foreign | Out-Null
  $link = Join-Path $run 'current.lnk'
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($link)
  $shortcut.TargetPath = Join-Path $current 'Arforge.exe'
  $shortcut.Save()
  $prune = Join-Path $PSScriptRoot 'prune-usage-versions-win.ps1'
  Expect-Failure { & $prune -OutputRoot $output -ActiveShortcutPath $link } 'regular usage package file'
  Assert-Condition (Test-Path -LiteralPath $old) 'Prune deleted an old version before current acceptance'

  Write-AcceptanceFixture $current
  [IO.File]::AppendAllText((Join-Path $current 'resources/app.asar'), 'tampered')
  Expect-Failure { & $prune -OutputRoot $output -ActiveShortcutPath $link } 'no longer matches its acceptance receipt'
  Assert-Condition (Test-Path -LiteralPath $old) 'Prune deleted an old version after a failed acceptance hash check'
  [IO.File]::WriteAllText((Join-Path $current 'resources/app.asar'), 'fixture asar')
  & $prune -OutputRoot $output -ActiveShortcutPath $link -WhatIf | Out-Null
  Assert-Condition (Test-Path -LiteralPath $old) 'Prune ignored WhatIf'
  $removed = @(& $prune -OutputRoot $output -ActiveShortcutPath $link)
  Assert-Condition ($removed.Count -eq 1 -and $removed[0] -ieq $old) 'Prune did not report its exact removed version'
  Assert-Condition (!(Test-Path -LiteralPath $old)) 'Prune left an accepted old usage version behind'
  foreach ($protected in @($current, $newer, $foreign, $linkVersion, (Join-Path $output '1.0.0-20261125T000000000Z'))) {
    Assert-Condition (Test-Path -LiteralPath $protected) "Prune removed a protected directory: $protected"
  }
  Assert-Condition (!(Test-Path -LiteralPath (Join-Path $output '.arforge-usage.lock'))) 'Prune storage lock leaked'
  Write-Output 'PASS retention acceptance, tampering, preview, links and old version removal'
} finally {
  foreach ($name in $savedEnvironment.Keys) { [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], 'Process') }
  try {
    if ($outputRun) { Remove-ArforgeOwnedDirectory $OutputFixtureParent $outputRun }
  } finally {
    Remove-ArforgeOwnedDirectory $tempRoot $run
  }
}
