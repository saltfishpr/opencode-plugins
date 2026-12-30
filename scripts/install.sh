#!/usr/bin/env bash
# Install or update OpenCode plugins from npm (default) or Git source.
#
# Everything runs inside functions so `curl -fsSL ... | bash` only executes
# after the full script has been read.
set -euo pipefail

SCOPE="@saltfishpr"

NPM_PLUGINS=(
  "opencode-acp"
  "opencode-browser"
  "opencode-deepseek-websearch"
  "opencode-mailbox"
  "opencode-navigation-rail"
  "opencode-openui"
  "opencode-predict"
  "opencode-pstack"
  "opencode-project-sessions"
  "opencode-quota-monitor"
  "opencode-tokenspeed"
)

FROM="npm"
NPM_TAG="latest"
OPENCODE_BIN="${OPENCODE_BIN:-}"
REPO_URL="https://github.com/saltfishpr/opencode-plugins.git"
REF="master"
CONFIG_DIR="${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
SOURCE_DIR="$CONFIG_DIR/plugin-sources/opencode-plugins"
PLUGIN_DIR="$CONFIG_DIR/plugins"

SCRIPT_NAME="$(basename "${0:-install.sh}")"
case "$SCRIPT_NAME" in
  bash | -bash | sh | -sh | "") SCRIPT_NAME="install.sh" ;;
  *)
    case "${0:-}" in
      /dev/fd/*) SCRIPT_NAME="install.sh" ;;
    esac
    ;;
esac

die() {
  echo "错误: $*" >&2
  exit 1
}

abspath() {
  local path="$1"
  case "$path" in
    /*) ;;
    *) path="$PWD/$path" ;;
  esac
  while [ "$path" != "/" ] && [ "${path%/}" != "$path" ]; do
    path="${path%/}"
  done
  printf '%s\n' "$path"
}

array_contains() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do
    if [ "$item" = "$needle" ]; then
      return 0
    fi
  done
  return 1
}

usage() {
  cat <<EOF
用法: $SCRIPT_NAME [选项] [插件名...]

从 npm（默认）或 Git 源码安装/更新 OpenCode 插件。
不指定插件名时安装当前模式下的全部可用插件；插件名支持空格或逗号分隔，
可省略 @saltfishpr/ 前缀（如 opencode-tokenspeed、opencode-acp@0.3.0）。

通用选项:
  -f, --from <npm|git>    安装来源 (默认: $FROM)
  -l, --list              列出 npm 模式默认安装的插件并退出
  -h, --help              显示帮助

npm 模式选项:
  -t, --tag <tag>         默认版本或标签 (默认: $NPM_TAG)
      --opencode <path>   指定 opencode CLI 路径

git 模式选项:
  -r, --repo <url>        仓库地址 (默认: $REPO_URL)
      --ref <ref>         分支、标签或提交 (默认: $REF)

未显式指定 --from 时，传入 -r/--repo 或 --ref 会自动使用 git 模式，
传入 -t/--tag 或 --opencode 会自动使用 npm 模式。

环境变量:
  OPENCODE_CONFIG_DIR      OpenCode 配置目录 (默认: ~/.config/opencode)
  OPENCODE_BIN             同 --opencode

示例:
  $SCRIPT_NAME                                    # 从 npm 安装全部已发布插件
  $SCRIPT_NAME opencode-tokenspeed opencode-acp   # 从 npm 安装指定插件
  $SCRIPT_NAME --tag 0.2.0 opencode-tokenspeed    # 从 npm 安装指定版本
  $SCRIPT_NAME --from git                         # 从 Git 源码安装全部插件（含尚未发版的插件）
  $SCRIPT_NAME --ref master opencode-pstack       # 自动使用 git 模式安装指定分支的指定插件

git 模式的所有插件共享同一个托管源码目录，会被强制更新到远程内容，请不要在其中
保存本地修改；切换 --ref 会同步影响该目录下已链接的其他插件。
已经存在的同名插件目录会备份到 <插件目录的上级目录>/plugin-backups/ 后再替换为软链。
EOF
}

list_plugins() {
  echo "npm 模式默认安装的已发布插件 ($SCOPE):"
  local pkg
  for pkg in "${NPM_PLUGINS[@]}"; do
    echo "  $SCOPE/$pkg"
  done
  echo
  echo "未发布到 npm 的包请使用 --from git 安装。"
  echo "使用 --from git 时默认安装仓库 packages/ 下的全部插件。"
}

resolve_opencode_bin() {
  if [ -n "$OPENCODE_BIN" ]; then
    if [ -f "$OPENCODE_BIN" ] && [ -x "$OPENCODE_BIN" ]; then
      printf '%s\n' "$OPENCODE_BIN"
      return 0
    fi
    if command -v "$OPENCODE_BIN" >/dev/null 2>&1; then
      command -v "$OPENCODE_BIN"
      return 0
    fi
    die "指定的 opencode CLI 不可执行或不存在: $OPENCODE_BIN"
  fi

  if command -v opencode >/dev/null 2>&1; then
    command -v opencode
    return 0
  fi
  if command -v opencode-cli >/dev/null 2>&1; then
    command -v opencode-cli
    return 0
  fi

  local candidate
  for candidate in \
    "/Applications/OpenCode.app/Contents/Resources/opencode-cli" \
    "$HOME/Applications/OpenCode.app/Contents/Resources/opencode-cli"; do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  die "未找到 opencode CLI。请先安装 OpenCode，或通过 --opencode / OPENCODE_BIN 指定可执行文件路径。"
}

# Outputs "<pkg_spec>|<dir_name>" on stdout.
normalize_npm_spec() {
  local raw="$1"
  local version_part=""
  local full_name=""
  local pkg_name=""

  [ -n "$raw" ] || die "插件名不能为空"

  case "$raw" in
    @*)
      case "$raw" in
        */*) ;;
        *) die "无效的 npm 包名: $raw" ;;
      esac
      local rest="${raw#@}"
      local scope_name="${rest%%/*}"
      local after_scope="${rest#*/}"
      [ -n "$scope_name" ] || die "无效的 npm 包名: $raw"
      [ -n "$after_scope" ] || die "无效的 npm 包名: $raw"
      case "$after_scope" in
        */*) die "无效的 npm 包名: $raw" ;;
      esac
      case "$after_scope" in
        *@*)
          pkg_name="${after_scope%%@*}"
          version_part="${after_scope#*@}"
          [ -n "$pkg_name" ] || die "无效的 npm 包名: $raw"
          [ -n "$version_part" ] || die "版本号不能为空: $raw"
          ;;
        *)
          pkg_name="$after_scope"
          ;;
      esac
      full_name="@$scope_name/$pkg_name"
      ;;
    */*)
      die "无效的插件名: $raw"
      ;;
    *)
      case "$raw" in
        *@*)
          pkg_name="${raw%%@*}"
          version_part="${raw#*@}"
          [ -n "$pkg_name" ] || die "无效的插件名: $raw"
          [ -n "$version_part" ] || die "版本号不能为空: $raw"
          ;;
        *)
          pkg_name="$raw"
          ;;
      esac
      full_name="$SCOPE/$pkg_name"
      ;;
  esac

  if [ -z "$version_part" ]; then
    version_part="$NPM_TAG"
  fi

  printf '%s@%s|%s\n' "$full_name" "$version_part" "$pkg_name"
}

install_from_npm() {
  local opencode_bin
  opencode_bin="$(resolve_opencode_bin)"

  local specs=()
  local dir_names=()
  local explicit=0

  if [ "$#" -gt 0 ]; then
    explicit=1
    local raw
    local normalized
    local spec
    local dir_name
    for raw in "$@"; do
      normalized="$(normalize_npm_spec "$raw")"
      spec="${normalized%%|*}"
      dir_name="${normalized#*|}"
      if [ "${#specs[@]}" -eq 0 ] || ! array_contains "$spec" "${specs[@]}"; then
        specs+=("$spec")
        dir_names+=("$dir_name")
      fi
    done
  else
    local pkg
    for pkg in "${NPM_PLUGINS[@]}"; do
      specs+=("$SCOPE/$pkg@$NPM_TAG")
      dir_names+=("$pkg")
    done
  fi

  [ "${#specs[@]}" -gt 0 ] || die "没有可安装的插件"

  local total="${#specs[@]}"
  local i=0
  while [ "$i" -lt "$total" ]; do
    local current_spec="${specs[$i]}"
    echo "安装插件 ($((i + 1))/$total): $current_spec"
    "$opencode_bin" plugin add "$current_spec" </dev/null
    i=$((i + 1))
  done

  local plugin_dir_abs
  plugin_dir_abs="$(abspath "$PLUGIN_DIR")"
  local conflicts=()
  local dir_name
  for dir_name in "${dir_names[@]}"; do
    local candidate="$plugin_dir_abs/$dir_name"
    if [ -e "$candidate" ] || [ -L "$candidate" ]; then
      conflicts+=("$candidate")
    fi
  done

  echo
  echo "完成: 已通过 $opencode_bin 安装 $total 个插件。"
  if [ "$explicit" -eq 0 ]; then
    echo "提示: 未发布到 npm 的包可通过 --from git 从源码安装。"
  fi
  if [ "${#conflicts[@]}" -gt 0 ]; then
    echo
    echo "注意: 检测到本地插件目录中存在同名项，可能与之前的 Git 安装重复加载，可按需手动清理:"
    local conflict
    for conflict in "${conflicts[@]}"; do
      echo "  $conflict"
    done
  fi
  echo "如果 OpenCode 正在运行，请重启服务或在 Settings › Extensions › Plugins 中重新加载。"
}

normalize_git_name() {
  local raw="$1"
  local packages_dir="$2"
  local name="$raw"

  [ -n "$name" ] || die "插件名不能为空"

  case "$name" in
    "$SCOPE/"*)
      name="${name#"$SCOPE/"}"
      ;;
    @*)
      die "无效的插件名（仅支持 $SCOPE scope）: $raw"
      ;;
    */*)
      die "无效的插件名: $raw"
      ;;
  esac

  case "$name" in
    *@*)
      die "git 模式不支持指定 npm 版本号: ${raw}（请使用 --ref 切换分支、标签或提交）"
      ;;
  esac

  if [ -f "$packages_dir/$name/package.json" ]; then
    printf '%s\n' "$name"
    return 0
  fi

  local available=()
  local pkg_dir
  for pkg_dir in "$packages_dir"/*; do
    [ -f "$pkg_dir/package.json" ] || continue
    available+=("$(basename "$pkg_dir")")
  done
  echo "错误: 未在 $packages_dir 中找到插件: $raw" >&2
  if [ "${#available[@]}" -gt 0 ]; then
    echo "可用插件: ${available[*]}" >&2
  fi
  exit 1
}

install_from_git() {
  local source_dir
  local plugin_dir
  source_dir="$(abspath "$SOURCE_DIR")"
  plugin_dir="$(abspath "$PLUGIN_DIR")"

  command -v git >/dev/null 2>&1 || die "需要 git"
  command -v node >/dev/null 2>&1 || die "需要 Node.js >= 22.12.0"
  # shellcheck disable=SC2016 # JavaScript template literals must stay literal.
  node -e '
const [major, minor] = process.versions.node.split(".").map(Number)
if (major < 22 || (major === 22 && minor < 12)) {
  console.error(`当前 Node.js 版本为 ${process.versions.node}，需要 >= 22.12.0`)
  process.exit(1)
}
'

  local pnpm_cmd=()
  if command -v pnpm >/dev/null 2>&1; then
    pnpm_cmd=(pnpm)
  elif command -v corepack >/dev/null 2>&1; then
    # The repository pins pnpm through package.json#packageManager.
    pnpm_cmd=(corepack pnpm)
  else
    die "需要 pnpm。请安装 pnpm 11，或启用 Corepack: corepack enable"
  fi

  if [ -d "$source_dir/.git" ]; then
    echo "同步源码: $source_dir"
    git -C "$source_dir" remote set-url origin "$REPO_URL"
    git -C "$source_dir" fetch --prune --tags origin
    if git -C "$source_dir" rev-parse --verify --quiet "refs/remotes/origin/$REF" >/dev/null; then
      git -C "$source_dir" checkout -q --force -B "$REF" "origin/$REF"
      git -C "$source_dir" reset -q --hard "origin/$REF"
    else
      git -C "$source_dir" -c advice.detachedHead=false checkout -q --force "$REF"
    fi
  elif [ -e "$source_dir" ]; then
    die "源码目录已存在但不是 Git 仓库: $source_dir"
  else
    echo "克隆源码: $REPO_URL -> $source_dir"
    mkdir -p "$(dirname "$source_dir")"
    git clone "$REPO_URL" "$source_dir"
    git -C "$source_dir" -c advice.detachedHead=false checkout -q --force "$REF"
  fi

  local packages_dir="$source_dir/packages"
  local selected=()
  if [ "$#" -gt 0 ]; then
    local raw
    local resolved
    for raw in "$@"; do
      resolved="$(normalize_git_name "$raw" "$packages_dir")"
      if [ "${#selected[@]}" -eq 0 ] || ! array_contains "$resolved" "${selected[@]}"; then
        selected+=("$resolved")
      fi
    done
  fi

  local current_rev
  current_rev="$(git -C "$source_dir" rev-parse --verify HEAD)"
  local build_marker="$source_dir/.git/opencode-install-built-revision"
  local skipped_build=0
  if [ -f "$build_marker" ] && [ "$(cat "$build_marker")" = "$current_rev" ] && [ -d "$source_dir/node_modules" ]; then
    skipped_build=1
    echo "源码与远端一致（${current_rev:0:12}），跳过依赖安装与构建"
  else
    rm -f "$build_marker"
    echo "安装依赖: $source_dir"
    (cd "$source_dir" && "${pnpm_cmd[@]}" install --frozen-lockfile </dev/null)

    echo "构建插件: $source_dir"
    (cd "$source_dir" && "${pnpm_cmd[@]}" build </dev/null)
    printf '%s\n' "$current_rev" > "$build_marker"
  fi

  echo "链接插件: $plugin_dir"
  mkdir -p "$plugin_dir"

  local backup_dir
  backup_dir="$(dirname "$plugin_dir")/plugin-backups"
  local stamp
  stamp="$(date +%Y%m%d-%H%M%S)"
  local linked=0

  local targets=()
  if [ "${#selected[@]}" -gt 0 ]; then
    local name
    for name in "${selected[@]}"; do
      targets+=("$packages_dir/$name")
    done
  else
    local pkg_dir
    for pkg_dir in "$packages_dir"/*; do
      [ -f "$pkg_dir/package.json" ] || continue
      targets+=("$pkg_dir")
    done
  fi

  local package_dir
  for package_dir in ${targets[@]+"${targets[@]}"}; do
    [ -f "$package_dir/package.json" ] || continue
    local name
    name="$(basename "$package_dir")"
    local link="$plugin_dir/$name"

    if [ -L "$link" ] && [ "$(readlink "$link")" = "$package_dir" ]; then
      echo "  $name -> $package_dir"
      linked=$((linked + 1))
      continue
    fi

    if [ -L "$link" ]; then
      rm -f "$link"
    elif [ -e "$link" ]; then
      mkdir -p "$backup_dir"
      mv "$link" "$backup_dir/$name-$stamp"
      echo "  已备份原有目录: $backup_dir/$name-$stamp"
    fi

    ln -s "$package_dir" "$link"
    echo "  $name -> $package_dir"
    linked=$((linked + 1))
  done

  # Remove links to packages that were deleted or renamed in this repository.
  # The directory itself may still exist after `git reset --hard` because of
  # untracked build artifacts (node_modules, dist), so check for package.json.
  local link
  for link in "$plugin_dir"/*; do
    [ -L "$link" ] || continue
    local target
    target="$(readlink "$link")"
    case "$target" in
      "$source_dir"/packages/*) ;;
      *) continue ;;
    esac
    if [ ! -f "$target/package.json" ]; then
      rm -f "$link"
      echo "  已移除插件: $(basename "$link")"
    fi
  done

  [ "$linked" -gt 0 ] || die "没有在 $packages_dir 下找到插件"

  echo
  if [ "$skipped_build" -eq 1 ]; then
    echo "完成: 源码未变化，$linked 个插件已就绪。"
  else
    echo "完成: 已安装 $linked 个插件。"
  fi
  echo "如果 OpenCode 正在运行，请重启服务或在 Settings › Extensions › Plugins 中重新加载。"
}

split_plugin_args() {
  local raw="$1"
  local IFS=','
  local part
  local parts=()
  set -f
  for part in $raw; do
    parts+=("$part")
  done
  set +f
  for part in ${parts[@]+"${parts[@]}"}; do
    # Trim leading/trailing whitespace.
    part="${part#"${part%%[![:space:]]*}"}"
    part="${part%"${part##*[![:space:]]}"}"
    [ -n "$part" ] || continue
    REQUESTED_PLUGINS+=("$part")
  done
}

main() {
  local saw_from_opt=0
  local saw_npm_opt=0
  local saw_opencode_opt=0
  local saw_git_opt=0
  local parse_opts=1
  REQUESTED_PLUGINS=()

  while [ "$#" -gt 0 ]; do
    if [ "$parse_opts" -eq 0 ]; then
      split_plugin_args "$1"
      shift
      continue
    fi

    case "$1" in
      --)
        parse_opts=0
        shift
        ;;
      -f | --from)
        [ "$#" -ge 2 ] || die "$1 需要参数"
        FROM="$2"
        saw_from_opt=1
        shift 2
        ;;
      --from=*)
        FROM="${1#*=}"
        saw_from_opt=1
        shift
        ;;
      -t | --tag)
        [ "$#" -ge 2 ] || die "$1 需要参数"
        NPM_TAG="$2"
        saw_npm_opt=1
        shift 2
        ;;
      --tag=*)
        NPM_TAG="${1#*=}"
        saw_npm_opt=1
        shift
        ;;
      --opencode)
        [ "$#" -ge 2 ] || die "$1 需要参数"
        OPENCODE_BIN="$2"
        saw_npm_opt=1
        saw_opencode_opt=1
        shift 2
        ;;
      --opencode=*)
        OPENCODE_BIN="${1#*=}"
        saw_npm_opt=1
        saw_opencode_opt=1
        shift
        ;;
      -r | --repo)
        [ "$#" -ge 2 ] || die "$1 需要参数"
        REPO_URL="$2"
        saw_git_opt=1
        shift 2
        ;;
      --repo=*)
        REPO_URL="${1#*=}"
        saw_git_opt=1
        shift
        ;;
      --ref)
        [ "$#" -ge 2 ] || die "$1 需要参数"
        REF="$2"
        saw_git_opt=1
        shift 2
        ;;
      --ref=*)
        REF="${1#*=}"
        saw_git_opt=1
        shift
        ;;
      -l | --list)
        list_plugins
        exit 0
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      -*)
        usage >&2
        die "未知选项: $1"
        ;;
      *)
        split_plugin_args "$1"
        shift
        ;;
    esac
  done

  if [ "$saw_npm_opt" -eq 1 ] && [ "$saw_git_opt" -eq 1 ]; then
    die "不能同时使用 npm 选项（-t/--tag、--opencode）和 git 选项（-r/--repo、--ref）"
  fi

  if [ "$saw_from_opt" -eq 0 ]; then
    if [ "$saw_git_opt" -eq 1 ]; then
      FROM="git"
    elif [ "$saw_npm_opt" -eq 1 ]; then
      FROM="npm"
    fi
  fi

  case "$FROM" in
    npm)
      [ "$saw_git_opt" -eq 0 ] || die "-r/--repo、--ref 仅在 --from git 模式下可用"
      [ -n "$NPM_TAG" ] || die "--tag 不能为空"
      [ "$saw_opencode_opt" -eq 0 ] || [ -n "$OPENCODE_BIN" ] || die "--opencode 不能为空"
      install_from_npm ${REQUESTED_PLUGINS[@]+"${REQUESTED_PLUGINS[@]}"}
      ;;
    git)
      [ "$saw_npm_opt" -eq 0 ] || die "-t/--tag、--opencode 仅在 --from npm 模式下可用"
      [ -n "$REPO_URL" ] || die "--repo 不能为空"
      [ -n "$REF" ] || die "--ref 不能为空"
      install_from_git ${REQUESTED_PLUGINS[@]+"${REQUESTED_PLUGINS[@]}"}
      ;;
    *)
      die "无效的 --from 参数: ${FROM}（可选: npm、git）"
      ;;
  esac
}

main "$@"
