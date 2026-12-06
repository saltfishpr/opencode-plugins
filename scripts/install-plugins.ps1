#!/usr/bin/env pwsh
# Install or update this repository's OpenCode plugins from Git on Windows.
#
# The script keeps a managed checkout in the OpenCode config directory, links
# every package under the plugin discovery directory with a directory junction,
# and can be run again to pull the latest code and rebuild.
[CmdletBinding()]
param(
  [Alias('r')]
  [string]$Repo,

  [Alias('b')]
  [string]$Ref,

  [Alias('d')]
  [string]$Dir,

  [Alias('p')]
  [string]$PluginDir,

  [Alias('h')]
  [switch]$Help
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$homeDir = if ($HOME) { $HOME } else { $env:USERPROFILE }

$configDir = $env:OPENCODE_CONFIG_DIR
if ([string]::IsNullOrWhiteSpace($configDir)) {
  $xdgConfigHome = $env:XDG_CONFIG_HOME
  if ([string]::IsNullOrWhiteSpace($xdgConfigHome)) {
    $xdgConfigHome = Join-Path $homeDir '.config'
  }
  $configDir = Join-Path $xdgConfigHome 'opencode'
}

if ([string]::IsNullOrWhiteSpace($Repo)) {
  $Repo = if ($env:OPENCODE_PLUGINS_REPO) { $env:OPENCODE_PLUGINS_REPO } else { 'https://github.com/saltfishpr/opencode-plugins.git' }
}
if ([string]::IsNullOrWhiteSpace($Ref)) {
  $Ref = if ($env:OPENCODE_PLUGINS_REF) { $env:OPENCODE_PLUGINS_REF } else { 'master' }
}
if ([string]::IsNullOrWhiteSpace($Dir)) {
  $Dir = if ($env:OPENCODE_PLUGINS_SOURCE) { $env:OPENCODE_PLUGINS_SOURCE } else { Join-Path (Join-Path $configDir 'plugin-sources') 'opencode-plugins' }
}
if ([string]::IsNullOrWhiteSpace($PluginDir)) {
  $PluginDir = if ($env:OPENCODE_PLUGIN_DIR) { $env:OPENCODE_PLUGIN_DIR } else { Join-Path $configDir 'plugins' }
}

function Show-Usage {
  @"
用法: $(Split-Path -Leaf $PSCommandPath) [选项]

从 Git 克隆本仓库、安装依赖并构建，然后用目录联接（junction）把 packages/ 下的
每个插件链接到 OpenCode 的全局插件目录。重复执行会更新到指定分支的最新代码并重新构建。

选项:
  -Repo, -r <url>          仓库地址 (默认: $Repo)
  -Ref, -b <ref>           分支、标签或提交 (默认: $Ref)
  -Dir, -d <path>          源码目录 (默认: $Dir)
  -PluginDir, -p <path>    OpenCode 插件目录 (默认: $PluginDir)
  -Help, -h                显示帮助

环境变量:
  OPENCODE_CONFIG_DIR      OpenCode 配置目录 (默认: ~/.config/opencode)
  OPENCODE_PLUGINS_REPO    同 -Repo
  OPENCODE_PLUGINS_REF     同 -Ref
  OPENCODE_PLUGINS_SOURCE  同 -Dir
  OPENCODE_PLUGIN_DIR      同 -PluginDir

脚本管理的源码目录会被强制更新到远程内容，请不要在其中保存本地修改。
已经存在的同名插件目录会备份到 <插件目录的上级目录>/plugin-backups/ 后再替换为目录联接。
"@
}

function Resolve-FullPath {
  param([Parameter(Mandatory)][string]$Path)
  return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
}

function Invoke-Native {
  param(
    [Parameter(Mandatory)][string]$FilePath,
    [string[]]$Arguments = @()
  )
  & $FilePath @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "命令执行失败（退出码 $LASTEXITCODE）: $FilePath $($Arguments -join ' ')"
  }
}

if ($Help) {
  Show-Usage
  exit 0
}

try {
  $SourceDir = Resolve-FullPath $Dir
  $PluginDir = Resolve-FullPath $PluginDir

  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw '需要 git'
  }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw '需要 Node.js >= 22.12.0'
  }

  $nodeVersion = & node -p "process.versions.node"
  if ($LASTEXITCODE -ne 0) {
    throw '需要 Node.js >= 22.12.0'
  }
  $nodeVersion = ($nodeVersion | Out-String).Trim()
  $nodeParts = $nodeVersion.Split('.')
  if ([int]$nodeParts[0] -lt 22 -or ([int]$nodeParts[0] -eq 22 -and [int]$nodeParts[1] -lt 12)) {
    throw "当前 Node.js 版本为 $nodeVersion，需要 >= 22.12.0"
  }

  $pnpmCommand = $null
  if (Get-Command pnpm -ErrorAction SilentlyContinue) {
    $pnpmCommand = @('pnpm')
  } elseif (Get-Command corepack -ErrorAction SilentlyContinue) {
    # The repository pins pnpm through package.json#packageManager.
    $pnpmCommand = @('corepack', 'pnpm')
  } else {
    throw '需要 pnpm。请安装 pnpm 11，或启用 Corepack: corepack enable'
  }

  function Invoke-Pnpm {
    param([Parameter(Mandatory)][string[]]$Arguments)
    $command = @($pnpmCommand + $Arguments)
    # The enclosing @() must wrap the whole if expression: a statement's output
    # enumerates its collection, so @() inside a branch still yields a scalar
    # for a single-element range, and `@rest` would splat that string by character.
    $rest = @(if ($command.Count -gt 1) { $command[1..($command.Count - 1)] } else { @() })
    & $command[0] @rest
    if ($LASTEXITCODE -ne 0) {
      throw "pnpm 执行失败（退出码 $LASTEXITCODE）: $($Arguments -join ' ')"
    }
  }

  if (Test-Path -LiteralPath (Join-Path $SourceDir '.git')) {
    Write-Host "更新源码: $SourceDir"
    Invoke-Native git @('-C', $SourceDir, 'remote', 'set-url', 'origin', $Repo)
    Invoke-Native git @('-C', $SourceDir, 'fetch', '--prune', '--tags', 'origin')
    $remoteBranch = & git -C $SourceDir branch -r --list "origin/$Ref"
    if ($LASTEXITCODE -ne 0) {
      throw "无法查询远程分支 origin/$Ref"
    }
    if ($remoteBranch) {
      Invoke-Native git @('-C', $SourceDir, 'checkout', '-q', '--force', '-B', $Ref, "origin/$Ref")
      Invoke-Native git @('-C', $SourceDir, 'reset', '-q', '--hard', "origin/$Ref")
    } else {
      Invoke-Native git @('-C', $SourceDir, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--force', $Ref)
    }
  } elseif (Test-Path -LiteralPath $SourceDir) {
    throw "源码目录已存在但不是 Git 仓库: $SourceDir"
  } else {
    Write-Host "克隆源码: $Repo -> $SourceDir"
    $parentDir = Split-Path -Parent $SourceDir
    if ($parentDir) {
      New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
    }
    Invoke-Native git @('clone', $Repo, $SourceDir)
    Invoke-Native git @('-C', $SourceDir, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--force', $Ref)
  }

  Push-Location $SourceDir
  try {
    Write-Host "安装依赖: $SourceDir"
    Invoke-Pnpm @('install', '--frozen-lockfile')

    Write-Host "构建插件: $SourceDir"
    Invoke-Pnpm @('build')
  } finally {
    Pop-Location
  }

  $packagesDir = Join-Path $SourceDir 'packages'
  $packages = @(
    Get-ChildItem -LiteralPath $packagesDir -Directory |
      Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'package.json') } |
      Sort-Object Name
  )
  if ($packages.Count -eq 0) {
    throw "没有在 $packagesDir 下找到插件"
  }

  Write-Host "链接插件到: $PluginDir"
  New-Item -ItemType Directory -Force -Path $PluginDir | Out-Null

  $backupDir = Join-Path (Split-Path -Parent $PluginDir) 'plugin-backups'
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $existingByName = @{}
  foreach ($item in Get-ChildItem -LiteralPath $PluginDir -Force) {
    $existingByName[$item.Name] = $item
  }

  $linked = 0
  foreach ($package in $packages) {
    $name = $package.Name
    $link = Join-Path $PluginDir $name

    $existing = $existingByName[$name]
    if ($null -ne $existing) {
      if ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        # Delete only the junction or symlink itself, never its target.
        if ($existing.PSIsContainer) {
          [System.IO.Directory]::Delete($link, $false)
        } else {
          [System.IO.File]::Delete($link)
        }
      } else {
        New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
        $backupPath = Join-Path $backupDir "$name-$stamp"
        Move-Item -LiteralPath $link -Destination $backupPath
        Write-Host "  已备份原有目录: $backupPath"
      }
    }

    $created = $false
    try {
      New-Item -ItemType Junction -Path $link -Target $package.FullName -ErrorAction Stop | Out-Null
      $created = Test-Path -LiteralPath $link
    } catch {
      $created = $false
    }
    if (-not $created) {
      try {
        New-Item -ItemType SymbolicLink -Path $link -Target $package.FullName -ErrorAction Stop | Out-Null
      } catch {
        throw "无法创建插件链接: $link。请启用 Windows 开发者模式或以管理员身份重试。"
      }
      if (-not (Test-Path -LiteralPath $link)) {
        throw "无法创建插件链接: $link"
      }
    }

    Write-Host "  $name -> $($package.FullName)"
    $linked++
  }

  Write-Host ''
  Write-Host "完成: 已安装 $linked 个插件。"
  Write-Host '如果 OpenCode 正在运行，请重启服务或在 Settings › Extensions › Plugins 中重新加载。'
} catch {
  Write-Host "错误: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
