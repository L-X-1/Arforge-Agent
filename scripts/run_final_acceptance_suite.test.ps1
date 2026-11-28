param([string]$BunPath = '')

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$storage = Join-Path $repo 'packages\desktop\scripts\usage-storage-win.ps1'
. $storage
if (!$BunPath) { $BunPath = (Get-Command bun -CommandType Application -ErrorAction Stop).Source }
$tempParent = [IO.Path]::GetTempPath()
Assert-ArforgePlainDirectory $tempParent
$fixture = Join-Path $tempParent "arforge-acceptance-windows-test-$([Guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $fixture | Out-Null
$oldTemp = @{}
try {
    foreach ($name in @('scripts','packages\app','packages\desktop\scripts','.tools\bun-1.3.14','temp')) {
        [IO.Directory]::CreateDirectory((Join-Path $fixture $name)) | Out-Null
    }
    $runner = Join-Path $fixture 'scripts\run_final_acceptance_suite.ps1'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'run_final_acceptance_suite.ps1') -Destination $runner
    Copy-Item -LiteralPath $storage -Destination (Join-Path $fixture 'packages\desktop\scripts')
    Copy-Item -LiteralPath $BunPath -Destination (Join-Path $fixture '.tools\bun-1.3.14\bun.exe')
    $temp = Join-Path $fixture 'temp'
    Set-Content -LiteralPath (Join-Path $temp 'unrelated.txt') -Value 'preserve'
    foreach ($name in @('TEMP','TMP','TMPDIR')) {
        $oldTemp[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $temp, 'Process')
    }
    $spec = Join-Path $fixture 'packages\app\acceptance.test.ts'
    $shell = (Get-Process -Id $PID).Path
    $results = Join-Path $fixture 'report'
    $previousLog = $null
    foreach ($expected in @(0,1)) {
        $assertion = if ($expected -eq 0) { 'true' } else { 'false' }
        @"
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
test('uses owned scratch', async () => {
  const temp = tmpdir()
  expect(temp).toBe(process.env.TEMP)
  expect(temp).toBe(process.env.TMPDIR)
  await Bun.write(join(temp, 'fixture.db'), 'temporary')
  console.log('fixture-staged')
  expect($assertion).toBe(true)
})
"@ | Set-Content -LiteralPath $spec -Encoding ascii
        & $shell -NoProfile -ExecutionPolicy Bypass -File $runner -Suite app -ResultDirectory $results
        if ($LASTEXITCODE -ne $expected) { throw "Unexpected exit code $LASTEXITCODE for expected $expected." }
        $receipt = Get-Content -LiteralPath (Join-Path $results 'app-latest.json') -Raw | ConvertFrom-Json
        if ($receipt.exit_code -ne $expected -or $receipt.suite_exit_code -ne $expected -or
            $receipt.temporary_cleanup -ne 'removed' -or
            !(Select-String -LiteralPath $receipt.stdout -Pattern 'fixture-staged' -SimpleMatch -Quiet)) {
            throw "Test result or cleanup contract failed for exit code $expected."
        }
        if ($previousLog -and ($previousLog -eq $receipt.stdout -or !(Test-Path -LiteralPath $previousLog -PathType Leaf))) {
            throw 'A subsequent run replaced the preceding run log.'
        }
        $previousLog = $receipt.stdout
        $leftovers = @(Get-ChildItem -LiteralPath $temp -Force | Select-Object -ExpandProperty Name)
        if ($leftovers.Count -ne 1 -or $leftovers[0] -ne 'unrelated.txt') {
            throw 'Acceptance runner retained its temporary files or removed an unrelated file.'
        }
    }
    $fixtureBun = Join-Path $fixture '.tools\bun-1.3.14\bun.exe'
    [IO.File]::Move($fixtureBun, "$fixtureBun.disabled")
    $results = Join-Path $fixture 'report-startup-error'
    try {
        $ErrorActionPreference = 'Continue'
        & $shell -NoProfile -ExecutionPolicy Bypass -File $runner -Suite app -ResultDirectory $results 2>$null
        $startupExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = 'Stop'
    }
    if ($startupExit -eq 0) { throw 'Runner accepted a missing child executable.' }
    $receipt = Get-Content -LiteralPath (Join-Path $results 'app-latest.json') -Raw | ConvertFrom-Json
    $leftovers = @(Get-ChildItem -LiteralPath $temp -Force | Select-Object -ExpandProperty Name)
    if ($receipt.exit_code -ne 1 -or $null -ne $receipt.suite_exit_code -or $receipt.temporary_cleanup -ne 'removed' -or
        $leftovers.Count -ne 1 -or $leftovers[0] -ne 'unrelated.txt') {
        throw 'Startup failure did not preserve its error and clean up its temporary directory.'
    }
    Write-Output 'Final acceptance runner cleaned success, nonzero exit and startup failure fixtures.'
} finally {
    foreach ($name in $oldTemp.Keys) { [Environment]::SetEnvironmentVariable($name, $oldTemp[$name], 'Process') }
    Remove-ArforgeOwnedDirectory $tempParent $fixture
}
exit 0
