param([switch]$Stash)

$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') {
  throw 'Use install.sh on macOS or Linux. install.ps1 is for Windows.'
}

$repository = 'https://github.com/windlinehq/core.git'
$customHome = -not [string]::IsNullOrWhiteSpace($env:WINDLINE_HOME)
$homeDir = if ($env:WINDLINE_HOME) { $env:WINDLINE_HOME } else { Join-Path $HOME '.windline' }
$binDir = if ($env:WINDLINE_BIN_DIR) { $env:WINDLINE_BIN_DIR } else { Join-Path $HOME '.local\bin' }
$homeDir = [IO.Path]::GetFullPath($homeDir)
$binDir = [IO.Path]::GetFullPath($binDir)
$coreDir = Join-Path $homeDir 'core'

function Get-CommandPath([string]$Name) {
  $command = Get-Command $Name -ErrorAction SilentlyContinue
  if (-not $command) { throw "$Name is required. Install it and run this script again." }
  return $command.Source
}

function Invoke-Captured([string]$Name, [string[]]$Arguments) {
  $previousPreference = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    $output = & $Name @Arguments 2>&1 | Out-String
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousPreference
  }
  if ($exitCode -ne 0) { throw "$Name $($Arguments -join ' ') failed:`n$output" }
  return $output.Trim()
}

function Invoke-Checked([string]$Name, [string[]]$Arguments) {
  $previousPreference = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    & $Name @Arguments
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousPreference
  }
  if ($exitCode -ne 0) { throw "$Name $($Arguments -join ' ') failed with exit code $exitCode." }
}

$git = Get-CommandPath 'git'
$bun = Get-CommandPath 'bun'
$supported = Invoke-Captured $bun @('-e', "console.log(Bun.semver.satisfies(Bun.version, '>=1.4.0'))")
if ($supported -ne 'true') {
  $version = Invoke-Captured $bun @('--version')
  throw "Found Bun $version. Windline requires Bun 1.4.0 or newer to read its lockfiles. Upgrade Bun and run this script again."
}
New-Item -ItemType Directory -Force -Path $homeDir | Out-Null

if (Test-Path -LiteralPath $coreDir) {
  $coreItem = Get-Item -Force -LiteralPath $coreDir
  if (($coreItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Refusing to install through a symbolic link at $coreDir."
  }
  if (-not (Test-Path -LiteralPath (Join-Path $coreDir '.git'))) {
    throw "$coreDir exists but is not a Git clone. Move it aside and run this script again."
  }

  $origin = Invoke-Captured $git @('-C', $coreDir, 'remote', 'get-url', 'origin')
  if ($origin -notin @(
    'https://github.com/windlinehq/core.git',
    'https://github.com/windlinehq/core',
    'git@github.com:windlinehq/core.git',
    'ssh://git@github.com/windlinehq/core.git'
  )) {
    throw "The Git origin at $coreDir is not windlinehq/core ($origin)."
  }

  $branch = Invoke-Captured $git @('-C', $coreDir, 'symbolic-ref', '--quiet', '--short', 'HEAD')
  if ($branch -ne 'main') { throw "The Git clone at $coreDir is on '$branch', not main. Check out main and rerun this script." }
  $changes = Invoke-Captured $git @('-C', $coreDir, 'status', '--porcelain', '--untracked-files=normal')
  if ($changes) {
    if (-not $Stash) { throw "The Git clone at $coreDir has local changes. Commit or stash them, or rerun with -Stash." }
    $stashMessage = "windline installer $(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Invoke-Checked $git @('-C', $coreDir, 'stash', 'push', '--include-untracked', '--message', $stashMessage)
    $changes = Invoke-Captured $git @('-C', $coreDir, 'status', '--porcelain', '--untracked-files=normal')
    if ($changes) { throw "Git could not stash all local changes in $coreDir." }
  }
  Invoke-Checked $git @('-C', $coreDir, 'pull', '--ff-only', 'origin', 'main')
} else {
  Invoke-Checked $git @('clone', '--depth', '1', '--branch', 'main', $repository, $coreDir)
}

New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$entry = Join-Path $coreDir 'bin\windline.cmd'
$link = Join-Path $binDir 'windline.cmd'
$managedMarker = 'rem Windline Core launcher managed by install.ps1'

Push-Location $coreDir
try {
  Invoke-Checked $bun @('install', '--frozen-lockfile')
  Invoke-Checked $bun @('run', 'build:sdk')

  $previousHome = $env:WINDLINE_HOME
  try {
    $env:WINDLINE_HOME = $homeDir
    Invoke-Checked $bun @('-e', 'import { ensureHome } from ''./src/home.ts''; await ensureHome(process.env.WINDLINE_HOME!);')
  } finally {
    if ($null -eq $previousHome) { Remove-Item Env:WINDLINE_HOME -ErrorAction SilentlyContinue }
    else { $env:WINDLINE_HOME = $previousHome }
  }
} finally {
  Pop-Location
}

$existing = Get-Item -Force -LiteralPath $link -ErrorAction SilentlyContinue
$canCreateLink = $true
if ($existing) {
  if (($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    if (-not $existing.PSObject.Properties['Target']) {
      throw "$link is already a symbolic link; remove it manually before rerunning this installer."
    }
    $existingTarget = [string]$existing.Target
    if ([IO.Path]::GetFullPath($existingTarget) -ieq [IO.Path]::GetFullPath($entry)) {
      $canCreateLink = $false
    } else {
      throw "$link is already a symbolic link to another target ($existingTarget)."
    }
  } elseif (Test-Path -LiteralPath $link -PathType Leaf) {
    $firstLine = Get-Content -LiteralPath $link -TotalCount 1
    # Older fallback launchers used a plain rem, which echoed on startup.
    if ($firstLine -notin @($managedMarker, "@$managedMarker")) {
      throw "$link already exists and is not managed by Windline. Move it aside and run this script again."
    }
    Remove-Item -LiteralPath $link -Force
  } else {
    throw "$link already exists and is not a Windline launcher. Move it aside and run this script again."
  }
}

if ($canCreateLink) {
  try {
    New-Item -ItemType SymbolicLink -Path $link -Target $entry -ErrorAction Stop | Out-Null
  } catch {
    if (Get-Item -Force -LiteralPath $link -ErrorAction SilentlyContinue) {
      throw "Could not create the symbolic link, and $link now exists. Inspect it before rerunning this installer."
    }
    # Windows symlink creation may require Developer Mode or an elevated shell.
    # Copy the batch launcher so cmd.exe runs it and Bun only sees windline.ts.
    @(
      "@$managedMarker"
      Get-Content -LiteralPath $entry
    ) | Set-Content -LiteralPath $link -Encoding ASCII
    Write-Warning 'Windows did not allow a symbolic link, so a command shim was installed instead. Enable Developer Mode to use a symlink.'
  }
}

# Add ~/.local/bin to the persistent user PATH without rewriting other entries.
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$normalizedBin = $binDir.TrimEnd([char[]]@('\', '/'))
$alreadyOnPath = $false
foreach ($part in ($userPath -split ';')) {
  $candidate = $part.Trim().Trim('"').TrimEnd([char[]]@('\', '/'))
  if ([string]::Equals($candidate, $normalizedBin, [StringComparison]::OrdinalIgnoreCase)) {
    $alreadyOnPath = $true
    break
  }
}
if (-not $alreadyOnPath) {
  $newUserPath = if ([string]::IsNullOrWhiteSpace($userPath)) { $binDir } else { "$userPath;$binDir" }
  [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
}
if (($env:PATH -split ';') -notcontains $binDir) { $env:PATH = "$binDir;$env:PATH" }
if ($customHome) {
  [Environment]::SetEnvironmentVariable('WINDLINE_HOME', $homeDir, 'User')
  $env:WINDLINE_HOME = $homeDir
}

Write-Host "Windline Core is installed at $coreDir"
Write-Host "The windline command is available at $link"
Write-Host 'Run: windline --help'
