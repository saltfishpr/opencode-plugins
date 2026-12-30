#!/usr/bin/env pwsh
# Install or update OpenCode plugins from npm (default) or Git source on Windows.
#
# Compatible with both file execution and `irm ... | iex` / scriptblock execution.
[CmdletBinding()]
param(
  [Alias('f')]
  [string]$From,

  [Alias('t')]
  [string]$Tag,

  [string]$Opencode,

  [Alias('r')]
  [string]$Repo,

  [string]$Ref,

  [Alias('l')]
  [switch]$List,

  [Alias('h')]
  [switch]$Help,

  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Plugins = @()
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Scope = '@saltfishpr'
$DefaultRepo = 'https://github.com/saltfishpr/opencode-plugins.git'
$DefaultRef = 'master'
$DefaultTag = 'latest'

$NpmPlugins = @(
  'opencode-acp'
  'opencode-browser'
  'opencode-deepseek-websearch'
  'opencode-mailbox'
  'opencode-navigation-rail'
  'opencode-openui'
  'opencode-predict'
  'opencode-pstack'
  'opencode-project-sessions'
  'opencode-quota-monitor'
  'opencode-tokenspeed'
)

$homeDir = if ($HOME) { $HOME } else { $env:USERPROFILE }
$configDir = $env:OPENCODE_CONFIG_DIR
if ([string]::IsNullOrWhiteSpace($configDir)) {
  $xdgConfigHome = $env:XDG_CONFIG_HOME
  if ([string]::IsNullOrWhiteSpace($xdgConfigHome)) {
    $xdgConfigHome = Join-Path $homeDir '.config'
  }
  $configDir = Join-Path $xdgConfigHome 'opencode'
}
$SourceDir = Join-Path (Join-Path $configDir 'plugin-sources') 'opencode-plugins'
$PluginDir = Join-Path $configDir 'plugins'

$scriptName = if (-not [string]::IsNullOrWhiteSpace($PSCommandPath)) {
  Split-Path -Leaf $PSCommandPath
} else {
  'install.ps1'
}

$sawFromOpt = $PSBoundParameters.ContainsKey('From')
$sawNpmOpt = $PSBoundParameters.ContainsKey('Tag') -or $PSBoundParameters.ContainsKey('Opencode')
$sawGitOpt = $PSBoundParameters.ContainsKey('Repo') -or $PSBoundParameters.ContainsKey('Ref')

$effectiveFrom = if ($sawFromOpt) { $From } else { 'npm' }
$effectiveTag = if ($PSBoundParameters.ContainsKey('Tag')) { $Tag } else { $DefaultTag }
$effectiveOpencode = if ($PSBoundParameters.ContainsKey('Opencode')) { $Opencode } else { $env:OPENCODE_BIN }
$effectiveRepo = if ($PSBoundParameters.ContainsKey('Repo')) { $Repo } else { $DefaultRepo }
$effectiveRef = if ($PSBoundParameters.ContainsKey('Ref')) { $Ref } else { $DefaultRef }

function Show-Usage {
  @"
用法: $scriptName [选项] [插件名...]

从 npm（默认）或 Git 源码安装/更新 OpenCode 插件。
不指定插件名时安装当前模式下的全部可用插件；插件名支持空格或逗号分隔，
可省略 @saltfishpr/ 前缀（如 opencode-tokenspeed、opencode-acp@0.3.0）。

通用选项:
  -From, -f <npm|git>      安装来源 (默认: npm)
  -List, -l                列出 npm 模式默认安装的插件并退出
  -Help, -h                显示帮助

npm 模式选项:
  -Tag, -t <tag>           默认版本或标签 (默认: $DefaultTag)
  -Opencode <path>         指定 opencode CLI 路径

git 模式选项:
  -Repo, -r <url>          仓库地址 (默认: $DefaultRepo)
  -Ref <ref>               分支、标签或提交 (默认: $DefaultRef)

未显式指定 -From 时，传入 -Repo 或 -Ref 会自动使用 git 模式，
传入 -Tag 或 -Opencode 会自动使用 npm 模式。

环境变量:
  OPENCODE_CONFIG_DIR      OpenCode 配置目录 (默认: ~/.config/opencode)
  OPENCODE_BIN             同 -Opencode

示例:
  .\$scriptName                                   # 从 npm 安装全部已发布插件
  .\$scriptName opencode-tokenspeed opencode-acp  # 从 npm 安装指定插件
  .\$scriptName -Tag 0.2.0 opencode-tokenspeed    # 从 npm 安装指定版本
  .\$scriptName -From git                         # 从 Git 源码安装全部插件（含尚未发版的插件）
  .\$scriptName -Ref master opencode-pstack       # 自动使用 git 模式安装指定分支的指定插件

git 模式的所有插件共享同一个托管源码目录，会被强制更新到远程内容，请不要在其中
保存本地修改；切换 -Ref 会同步影响该目录下已链接的其他插件。
已经存在的同名插件目录会备份到 <插件目录的上级目录>/plugin-backups/ 后再替换为目录联接。
"@
}

function Show-PluginList {
  Write-Host "npm 模式默认安装的已发布插件 ($Scope):"
  foreach ($pkg in $NpmPlugins) {
    Write-Host "  $Scope/$pkg"
  }
  Write-Host ''
  Write-Host '未发布到 npm 的包请使用 -From git 安装。'
  Write-Host '使用 -From git 时默认安装仓库 packages/ 下的全部插件。'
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

function Split-PluginArgs {
  param([string[]]$RawArgs = @())
  $result = @()
  foreach ($raw in $RawArgs) {
    if ($null -eq $raw) {
      continue
    }
    if ($raw.StartsWith('-')) {
      throw "未知选项: $raw"
    }
    foreach ($part in $raw.Split(',')) {
      $trimmed = $part.Trim()
      if (-not [string]::IsNullOrEmpty($trimmed)) {
        $result += $trimmed
      }
    }
  }
  return $result
}

function Resolve-OpencodeBin {
  param([string]$ExplicitBin)

  if (-not [string]::IsNullOrWhiteSpace($ExplicitBin)) {
    if (Test-Path -LiteralPath $ExplicitBin -PathType Leaf) {
      return (Resolve-FullPath $ExplicitBin)
    }
    $explicitCmd = Get-Command $ExplicitBin -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $explicitCmd -and -not [string]::IsNullOrWhiteSpace($explicitCmd.Source)) {
      return $explicitCmd.Source
    }
    throw "指定的 opencode CLI 不可执行或不存在: $ExplicitBin"
  }

  foreach ($name in @('opencode', 'opencode-cli')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source)) {
      return $cmd.Source
    }
  }

  $candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $candidates += Join-Path $env:LOCALAPPDATA 'Programs\OpenCode\resources\opencode-cli.exe'
    $candidates += Join-Path $env:LOCALAPPDATA 'OpenCode\resources\opencode-cli.exe'
  }
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
    $candidates += Join-Path $env:ProgramFiles 'OpenCode\resources\opencode-cli.exe'
  }
  $candidates += '/Applications/OpenCode.app/Contents/Resources/opencode-cli'

  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
      return $candidate
    }
  }

  throw '未找到 opencode CLI。请先安装 OpenCode，或通过 -Opencode / OPENCODE_BIN 指定可执行文件路径。'
}

function Resolve-NpmSpec {
  param(
    [Parameter(Mandatory)][string]$Raw,
    [Parameter(Mandatory)][string]$DefaultTag
  )

  if ([string]::IsNullOrWhiteSpace($Raw)) {
    throw '插件名不能为空'
  }

  $pkgName = ''
  $versionPart = ''
  $fullName = ''

  if ($Raw.StartsWith('@')) {
    $slashIdx = $Raw.IndexOf('/')
    if ($slashIdx -lt 0) {
      throw "无效的 npm 包名: $Raw"
    }
    $scopeName = $Raw.Substring(1, $slashIdx - 1)
    $afterScope = $Raw.Substring($slashIdx + 1)
    if ([string]::IsNullOrEmpty($scopeName) -or [string]::IsNullOrEmpty($afterScope) -or $afterScope.Contains('/')) {
      throw "无效的 npm 包名: $Raw"
    }
    $atIdx = $afterScope.IndexOf('@')
    if ($atIdx -ge 0) {
      $pkgName = $afterScope.Substring(0, $atIdx)
      $versionPart = $afterScope.Substring($atIdx + 1)
      if ([string]::IsNullOrEmpty($pkgName)) {
        throw "无效的 npm 包名: $Raw"
      }
      if ([string]::IsNullOrEmpty($versionPart)) {
        throw "版本号不能为空: $Raw"
      }
    } else {
      $pkgName = $afterScope
    }
    $fullName = "@$scopeName/$pkgName"
  } elseif ($Raw.Contains('/')) {
    throw "无效的插件名: $Raw"
  } else {
    $atIdx = $Raw.IndexOf('@')
    if ($atIdx -ge 0) {
      $pkgName = $Raw.Substring(0, $atIdx)
      $versionPart = $Raw.Substring($atIdx + 1)
      if ([string]::IsNullOrEmpty($pkgName)) {
        throw "无效的插件名: $Raw"
      }
      if ([string]::IsNullOrEmpty($versionPart)) {
        throw "版本号不能为空: $Raw"
      }
    } else {
      $pkgName = $Raw
    }
    $fullName = "$Scope/$pkgName"
  }

  if ([string]::IsNullOrEmpty($versionPart)) {
    $versionPart = $DefaultTag
  }

  return [pscustomobject]@{
    Spec    = "$fullName@$versionPart"
    DirName = $pkgName
  }
}

function Install-FromNpm {
  param(
    [string[]]$RequestedPlugins = @(),
    [Parameter(Mandatory)][string]$DefaultTag,
    [string]$ExplicitOpencodeBin,
    [Parameter(Mandatory)][string]$TargetPluginDir
  )

  $opencodeBin = Resolve-OpencodeBin -ExplicitBin $ExplicitOpencodeBin
  $specs = @()
  $dirNames = @()
  $explicit = $false

  if ($null -ne $RequestedPlugins -and @($RequestedPlugins).Count -gt 0) {
    $explicit = $true
    foreach ($raw in $RequestedPlugins) {
      $resolved = Resolve-NpmSpec -Raw $raw -DefaultTag $DefaultTag
      if ($specs -cnotcontains $resolved.Spec) {
        $specs += $resolved.Spec
        $dirNames += $resolved.DirName
      }
    }
  } else {
    foreach ($pkg in $NpmPlugins) {
      $specs += "$Scope/$pkg@$DefaultTag"
      $dirNames += $pkg
    }
  }

  if ($specs.Count -eq 0) {
    throw '没有可安装的插件'
  }

  $total = $specs.Count
  for ($i = 0; $i -lt $total; $i++) {
    $currentSpec = $specs[$i]
    Write-Host "安装插件 ($($i + 1)/$total): $currentSpec"
    Invoke-Native $opencodeBin @('plugin', 'add', $currentSpec)
  }

  $pluginDirFull = Resolve-FullPath $TargetPluginDir
  $conflicts = @()
  if (Test-Path -LiteralPath $pluginDirFull -PathType Container) {
    $existingByName = @{}
    foreach ($item in @(Get-ChildItem -LiteralPath $pluginDirFull -Force)) {
      $existingByName[$item.Name] = $item
    }
    foreach ($dirName in $dirNames) {
      if ($existingByName.ContainsKey($dirName)) {
        $conflicts += Join-Path $pluginDirFull $dirName
      }
    }
  }

  Write-Host ''
  Write-Host "完成: 已通过 $opencodeBin 安装 $total 个插件。"
  if (-not $explicit) {
    Write-Host '提示: 未发布到 npm 的包可通过 -From git 从源码安装。'
  }
  if ($conflicts.Count -gt 0) {
    Write-Host ''
    Write-Host '注意: 检测到本地插件目录中存在同名项，可能与之前的 Git 安装重复加载，可按需手动清理:'
    foreach ($conflict in $conflicts) {
      Write-Host "  $conflict"
    }
  }
  Write-Host '如果 OpenCode 正在运行，请重启服务或在 Settings › Extensions › Plugins 中重新加载。'
}

function Resolve-GitName {
  param(
    [Parameter(Mandatory)][string]$Raw,
    [Parameter(Mandatory)][string]$PackagesDir
  )

  if ([string]::IsNullOrWhiteSpace($Raw)) {
    throw '插件名不能为空'
  }

  $name = $Raw
  $scopePrefix = "$Scope/"
  if ($name.StartsWith($scopePrefix)) {
    $name = $name.Substring($scopePrefix.Length)
  } elseif ($name.StartsWith('@')) {
    throw "无效的插件名（仅支持 $Scope scope）: $Raw"
  } elseif ($name.Contains('/')) {
    throw "无效的插件名: $Raw"
  }

  if ($name.Contains('@')) {
    throw "git 模式不支持指定 npm 版本号: $Raw（请使用 -Ref 切换分支、标签或提交）"
  }

  if (Test-Path -LiteralPath (Join-Path (Join-Path $PackagesDir $name) 'package.json') -PathType Leaf) {
    return $name
  }

  $available = @(
    Get-ChildItem -LiteralPath $PackagesDir -Directory |
      Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'package.json') -PathType Leaf } |
      Sort-Object Name |
      ForEach-Object { $_.Name }
  )
  $msg = "未在 $PackagesDir 中找到插件: $Raw"
  if ($available.Count -gt 0) {
    $msg += "`n可用插件: $($available -join ' ')"
  }
  throw $msg
}

function Get-ReparseTargetPath {
  param([Parameter(Mandatory)][System.IO.FileSystemInfo]$Item)

  $target = $null
  if ($null -ne $Item.PSObject.Properties['LinkTarget'] -and -not [string]::IsNullOrWhiteSpace($Item.LinkTarget)) {
    $target = [string]$Item.LinkTarget
  } elseif ($null -ne $Item.PSObject.Properties['Target'] -and $null -ne $Item.Target) {
    $targets = @($Item.Target)
    if ($targets.Count -gt 0 -and -not [string]::IsNullOrWhiteSpace([string]$targets[0])) {
      $target = [string]$targets[0]
    }
  }

  if ([string]::IsNullOrWhiteSpace($target)) {
    return $null
  }
  if ($target.StartsWith('\??\')) {
    $target = $target.Substring(4)
  } elseif ($target.StartsWith('\\?\')) {
    $target = $target.Substring(4)
  }
  return $target
}

function Install-FromGit {
  param(
    [string[]]$RequestedPlugins = @(),
    [Parameter(Mandatory)][string]$RepoUrl,
    [Parameter(Mandatory)][string]$GitRef,
    [Parameter(Mandatory)][string]$TargetSourceDir,
    [Parameter(Mandatory)][string]$TargetPluginDir
  )

  $sourceDirFull = Resolve-FullPath $TargetSourceDir
  $pluginDirFull = Resolve-FullPath $TargetPluginDir

  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw '需要 git'
  }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw '需要 Node.js >= 22.12.0'
  }

  $nodeVersion = & node -p 'process.versions.node'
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

  if (Test-Path -LiteralPath (Join-Path $sourceDirFull '.git')) {
    Write-Host "同步源码: $sourceDirFull"
    Invoke-Native git @('-C', $sourceDirFull, 'remote', 'set-url', 'origin', $RepoUrl)
    Invoke-Native git @('-C', $sourceDirFull, 'fetch', '--prune', '--tags', 'origin')
    & git -C $sourceDirFull rev-parse --verify --quiet "refs/remotes/origin/$GitRef" | Out-Null
    if ($LASTEXITCODE -eq 0) {
      Invoke-Native git @('-C', $sourceDirFull, 'checkout', '-q', '--force', '-B', $GitRef, "origin/$GitRef")
      Invoke-Native git @('-C', $sourceDirFull, 'reset', '-q', '--hard', "origin/$GitRef")
    } else {
      Invoke-Native git @('-C', $sourceDirFull, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--force', $GitRef)
    }
  } elseif (Test-Path -LiteralPath $sourceDirFull) {
    throw "源码目录已存在但不是 Git 仓库: $sourceDirFull"
  } else {
    Write-Host "克隆源码: $RepoUrl -> $sourceDirFull"
    $parentDir = Split-Path -Parent $sourceDirFull
    if ($parentDir) {
      New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
    }
    Invoke-Native git @('clone', $RepoUrl, $sourceDirFull)
    Invoke-Native git @('-C', $sourceDirFull, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--force', $GitRef)
  }

  $packagesDir = Join-Path $sourceDirFull 'packages'
  $selectedNames = @()
  if ($null -ne $RequestedPlugins -and @($RequestedPlugins).Count -gt 0) {
    foreach ($raw in $RequestedPlugins) {
      $resolvedName = Resolve-GitName -Raw $raw -PackagesDir $packagesDir
      if ($selectedNames -cnotcontains $resolvedName) {
        $selectedNames += $resolvedName
      }
    }
  }

  $currentRev = (& git -C $sourceDirFull rev-parse --verify HEAD | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($currentRev)) {
    throw "无法读取源码版本: $sourceDirFull"
  }
  $buildMarker = Join-Path (Join-Path $sourceDirFull '.git') 'opencode-install-built-revision'
  $skipBuild = $false
  if ((Test-Path -LiteralPath $buildMarker -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $sourceDirFull 'node_modules') -PathType Container)) {
    $builtRev = (Get-Content -LiteralPath $buildMarker -Raw | Out-String).Trim()
    $skipBuild = $builtRev -eq $currentRev
  }
  if ($skipBuild) {
    Write-Host "源码与远端一致（$($currentRev.Substring(0, 12))），跳过依赖安装与构建"
  } else {
    if (Test-Path -LiteralPath $buildMarker -PathType Leaf) {
      Remove-Item -LiteralPath $buildMarker -Force
    }
    Push-Location $sourceDirFull
    try {
      Write-Host "安装依赖: $sourceDirFull"
      Invoke-Pnpm @('install', '--frozen-lockfile')

      Write-Host "构建插件: $sourceDirFull"
      Invoke-Pnpm @('build')
    } finally {
      Pop-Location
    }
    Set-Content -LiteralPath $buildMarker -Value $currentRev -Encoding utf8
  }

  $packages = @()
  if ($selectedNames.Count -gt 0) {
    foreach ($name in $selectedNames) {
      $packages += Get-Item -LiteralPath (Join-Path $packagesDir $name)
    }
  } else {
    $packages = @(
      Get-ChildItem -LiteralPath $packagesDir -Directory |
        Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'package.json') -PathType Leaf } |
        Sort-Object Name
    )
  }
  if ($packages.Count -eq 0) {
    throw "没有在 $packagesDir 下找到插件"
  }

  Write-Host "链接插件: $pluginDirFull"
  New-Item -ItemType Directory -Force -Path $pluginDirFull | Out-Null

  $backupDir = Join-Path (Split-Path -Parent $pluginDirFull) 'plugin-backups'
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $existingByName = @{}
  foreach ($item in @(Get-ChildItem -LiteralPath $pluginDirFull -Force)) {
    $existingByName[$item.Name] = $item
  }

  $linked = 0
  foreach ($package in $packages) {
    $name = $package.Name
    $link = Join-Path $pluginDirFull $name

    if ($existingByName.ContainsKey($name)) {
      $existing = $existingByName[$name]
      if ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        $existingTarget = Get-ReparseTargetPath -Item $existing
        if (-not [string]::IsNullOrWhiteSpace($existingTarget)) {
          if (-not [System.IO.Path]::IsPathRooted($existingTarget)) {
            $existingTarget = Join-Path (Split-Path -Parent $link) $existingTarget
          }
          if ((Resolve-FullPath $existingTarget) -ieq (Resolve-FullPath $package.FullName)) {
            Write-Host "  $name -> $($package.FullName)"
            $linked++
            continue
          }
        }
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

  # Remove links to packages that were deleted or renamed in this repository.
  # The directory itself may still exist after `git reset --hard` because of
  # untracked build artifacts (node_modules, dist), so check for package.json.
  $packagesPrefix = $packagesDir.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  foreach ($item in @(Get-ChildItem -LiteralPath $pluginDirFull -Force)) {
    if (-not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
      continue
    }
    $targetPath = Get-ReparseTargetPath -Item $item
    if ([string]::IsNullOrWhiteSpace($targetPath) -or -not [System.IO.Path]::IsPathRooted($targetPath)) {
      continue
    }
    $targetFull = Resolve-FullPath $targetPath
    if (-not $targetFull.StartsWith($packagesPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      continue
    }
    if (-not (Test-Path -LiteralPath (Join-Path $targetFull 'package.json') -PathType Leaf)) {
      if ($item.PSIsContainer) {
        [System.IO.Directory]::Delete($item.FullName, $false)
      } else {
        [System.IO.File]::Delete($item.FullName)
      }
      Write-Host "  已移除插件: $($item.Name)"
    }
  }

  Write-Host ''
  if ($skipBuild) {
    Write-Host "完成: 源码未变化，$linked 个插件已就绪。"
  } else {
    Write-Host "完成: 已安装 $linked 个插件。"
  }
  Write-Host '如果 OpenCode 正在运行，请重启服务或在 Settings › Extensions › Plugins 中重新加载。'
}

if ($Help) {
  Show-Usage
  return
}
if ($List) {
  Show-PluginList
  return
}

try {
  $requestedPlugins = @(Split-PluginArgs -RawArgs $Plugins)

  if ($sawNpmOpt -and $sawGitOpt) {
    throw '不能同时使用 npm 选项（-Tag、-Opencode）和 git 选项（-Repo、-Ref）'
  }

  if (-not $sawFromOpt) {
    if ($sawGitOpt) {
      $effectiveFrom = 'git'
    } elseif ($sawNpmOpt) {
      $effectiveFrom = 'npm'
    }
  }

  switch ($effectiveFrom) {
    'npm' {
      if ($sawGitOpt) {
        throw '-Repo、-Ref 仅在 -From git 模式下可用'
      }
      if ([string]::IsNullOrWhiteSpace($effectiveTag)) {
        throw '-Tag 不能为空'
      }
      if ($PSBoundParameters.ContainsKey('Opencode') -and [string]::IsNullOrWhiteSpace($Opencode)) {
        throw '-Opencode 不能为空'
      }
      Install-FromNpm `
        -RequestedPlugins $requestedPlugins `
        -DefaultTag $effectiveTag `
        -ExplicitOpencodeBin $effectiveOpencode `
        -TargetPluginDir $PluginDir
    }
    'git' {
      if ($sawNpmOpt) {
        throw '-Tag、-Opencode 仅在 -From npm 模式下可用'
      }
      if ([string]::IsNullOrWhiteSpace($effectiveRepo)) {
        throw '-Repo 不能为空'
      }
      if ([string]::IsNullOrWhiteSpace($effectiveRef)) {
        throw '-Ref 不能为空'
      }
      Install-FromGit `
        -RequestedPlugins $requestedPlugins `
        -RepoUrl $effectiveRepo `
        -GitRef $effectiveRef `
        -TargetSourceDir $SourceDir `
        -TargetPluginDir $PluginDir
    }
    default {
      throw "无效的 -From 参数: $effectiveFrom（可选: npm、git）"
    }
  }
} catch {
  Write-Host "错误: $($_.Exception.Message)" -ForegroundColor Red
  if (-not [string]::IsNullOrWhiteSpace($PSCommandPath)) {
    exit 1
  }
  return
}
