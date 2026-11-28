function Assert-ArforgePlainDirectory([string]$Path) {
  $entry = [IO.DirectoryInfo]::new([IO.Path]::GetFullPath($Path))
  while ($entry) {
    if (!$entry.Exists -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Expected a regular directory with no linked ancestors: $($entry.FullName)"
    }
    $entry = $entry.Parent
  }
}

function Remove-ArforgeOwnedDirectory([string]$Parent, [string]$Path) {
  $parentPath = [IO.DirectoryInfo]::new($Parent).FullName.TrimEnd('\', '/')
  $ownedPath = [IO.Path]::GetFullPath($Path)
  $actualParent = [IO.DirectoryInfo]::new($ownedPath).Parent
  if (!$actualParent -or ![string]::Equals($actualParent.FullName.TrimEnd('\', '/'), $parentPath, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Cleanup target must be a direct child of its owned parent: $ownedPath"
  }
  Assert-ArforgePlainDirectory $Parent

  function Remove-ArforgeOwnedEntry([string]$Entry) {
    try {
      $attributes = [IO.File]::GetAttributes($Entry)
    } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
      return
    }
    if (($attributes -band [IO.FileAttributes]::ReadOnly) -and !($attributes -band [IO.FileAttributes]::ReparsePoint)) {
      [IO.File]::SetAttributes($Entry, ($attributes -band (-bnot [IO.FileAttributes]::ReadOnly)))
    }
    if ($attributes -band [IO.FileAttributes]::Directory) {
      # Windows PowerShell 5.1 and newer PowerShell both unlink a junction with a non-recursive Directory.Delete.
      if (!($attributes -band [IO.FileAttributes]::ReparsePoint)) {
        foreach ($child in [IO.Directory]::GetFileSystemEntries($Entry)) { Remove-ArforgeOwnedEntry $child }
      }
      [IO.Directory]::Delete($Entry, $false)
    } else {
      [IO.File]::Delete($Entry)
    }
  }

  for ($attempt = 0; ; $attempt++) {
    try {
      Remove-ArforgeOwnedEntry $ownedPath
      return
    } catch [IO.IOException], [UnauthorizedAccessException] {
      if ($attempt -eq 4) { throw }
      Start-Sleep -Milliseconds (100 * ($attempt + 1))
    }
  }
}

function Enter-ArforgeUsageStorage([string]$OutputRoot) {
  Assert-ArforgePlainDirectory $OutputRoot
  $lockPath = Join-Path $OutputRoot '.arforge-usage.lock'
  for ($attempt = 0; ; $attempt++) {
    $existing = Get-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
    if ($existing -and ($existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint))) {
      throw "The usage storage lock is not a regular file: $lockPath"
    }
    try {
      return [IO.FileStream]::new($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite,
        [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose)
    } catch [IO.IOException] {
      if ($attempt -eq 49) { throw }
      Start-Sleep -Milliseconds 200
    }
  }
}
