# Antigravity hook entrypoint (Windows) - delegates to antigravity-hook-processor.mjs.
#
# Usage (registered in ~/.gemini/config/hooks.json by pilot HookStrategy):
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PILOT_DATA/hooks/antigravity-loongsuite-pilot-hook.ps1" <product> <subcommand>
#
# Fail-open: prints nothing to stdout for PreToolUse (so permission policies are
# never overridden) and always exits 0.
# NOTE: Keep this file ASCII-only for Windows PowerShell 5.1 compatibility.

$ErrorActionPreference = "Continue"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Processor = Join-Path $ScriptDir "antigravity-hook-processor.mjs"
$Product = if ($args.Count -gt 0) { $args[0] } else { "auto" }
$Subcommand = if ($args.Count -gt 1) { $args[1] } else { "pre-tool-use" }

if ($Subcommand -ne "pre-tool-use") {
    exit 0
}

if (-not (Test-Path $Processor)) {
    exit 0
}

$MIN_NODE_MAJOR = 18

function Get-ManagedNodeMajor {
    param([string]$bin)
    if (-not $bin) { return $null }
    $dir = Split-Path $bin -Parent
    if (-not $dir) { return $null }
    if ((Split-Path $dir -Leaf) -eq 'bin') {
        $dir = Split-Path $dir -Parent
        if (-not $dir) { return $null }
    }
    $parent = Split-Path $dir -Parent
    if (-not $parent -or (Split-Path $parent -Leaf) -ne 'runtime') { return $null }
    if ((Split-Path $dir -Leaf) -match '^node-v([0-9]+)') { return [int]$Matches[1] }
    return $null
}

function Test-NodeSuitable {
    param([string]$bin)
    if (-not (Test-Path $bin)) { return $false }
    $managedMajor = Get-ManagedNodeMajor $bin
    if ($null -ne $managedMajor) { return $managedMajor -ge $MIN_NODE_MAJOR }
    try {
        $ver = & $bin --version 2>$null
        if (-not $ver) { return $false }
        $major = [int]($ver -replace '^v','').Split('.')[0]
        return $major -ge $MIN_NODE_MAJOR
    } catch { return $false }
}

function Resolve-NodeBin {
    $pinFile = Join-Path $env:USERPROFILE ".loongsuite-pilot\node-bin"
    if (Test-Path $pinFile) {
        $pinned = ([string](Get-Content -LiteralPath $pinFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue)).Trim([char]0xFEFF).Trim()
        if ($pinned -and (Test-NodeSuitable $pinned)) { return $pinned }
    }

    $candidates = @()
    $nvmHome = $env:NVM_HOME
    if ($nvmHome -and (Test-Path $nvmHome)) {
        $nvmDirs = Get-ChildItem $nvmHome -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
        foreach ($d in $nvmDirs) { $candidates += Join-Path $d.FullName "node.exe" }
    }
    $fnmDir = Join-Path $env:USERPROFILE ".fnm\node-versions"
    if (Test-Path $fnmDir) {
        $fnmDirs = Get-ChildItem $fnmDir -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
        foreach ($d in $fnmDirs) { $candidates += Join-Path $d.FullName "installation\node.exe" }
    }
    $candidates += Join-Path $env:USERPROFILE ".volta\bin\node.exe"
    $candidates += "C:\Program Files\nodejs\node.exe"
    $candidates += "C:\Program Files (x86)\nodejs\node.exe"
    $pathNode = Get-Command node -ErrorAction SilentlyContinue
    if ($pathNode) { $candidates += $pathNode.Source }

    foreach ($c in $candidates) {
        if (Test-NodeSuitable $c) { return $c }
    }
    return $null
}

$nodeBin = Resolve-NodeBin
if (-not $nodeBin) {
    exit 0
}

if (-not [Console]::IsInputRedirected) {
    exit 0
}

try {
    & $nodeBin $Processor $Product $Subcommand 2>$null | Out-Null
} catch {}

exit 0
