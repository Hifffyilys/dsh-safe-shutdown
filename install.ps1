# Cross-platform PowerShell installer for Windows Desktop (DSH / Codex / Claude Code / Antigravity)
$ErrorActionPreference = "Stop"

$Src = Split-Path -Parent $MyInvocation.MyCommand.Path
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME ".dsh" }
$Dest = Join-Path $DshHome "skills\safe-shutdown"
$LegacyDest = Join-Path $DshHome "skills\samsung-safe-shutdown"

New-Item -ItemType Directory -Force -Path $Dest | Out-Null
Copy-Item -Force (Join-Path $Src "SKILL.md") $Dest
Copy-Item -Force (Join-Path $Src "README.md") $Dest
Copy-Item -Force (Join-Path $Src "LICENSE") $Dest
Copy-Item -Recurse -Force (Join-Path $Src "scripts") $Dest
Copy-Item -Recurse -Force (Join-Path $Src "adapters") $Dest

if (-not (Test-Path $LegacyDest)) {
    Copy-Item -Recurse -Force $Dest $LegacyDest
}

Write-Host "Installed cross-platform & multi-agent skill (v0.2.2) to $Dest"

if ($env:INSTALL_PLUGIN -ne "0" -and (Get-Command dsh -ErrorAction SilentlyContinue)) {
    $ProfileName = if ($env:DSH_PLUGIN_PROFILE) { $env:DSH_PLUGIN_PROFILE } else { "web" }
    $PluginDest = Join-Path $DshHome "dsh-go\plugins\local-self-preserve"
    New-Item -ItemType Directory -Force -Path $PluginDest | Out-Null
    Copy-Item -Recurse -Force (Join-Path $Src "plugin\*") $PluginDest
    dsh plugin --profile $ProfileName add $PluginDest
    Write-Host "Installed and linked native plugin local-self-preserve ($ProfileName profile)"
}
