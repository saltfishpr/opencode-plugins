#!/usr/bin/env bash
# Install or update this repository's OpenCode plugins from Git.
#
# The script keeps a managed checkout in the OpenCode config directory, links
# every package under the plugin discovery directory, and can be run again to
# pull the latest code and rebuild.
set -euo pipefail

REPO_URL="${OPENCODE_PLUGINS_REPO:-https://github.com/saltfishpr/opencode-plugins.git}"
REF="${OPENCODE_PLUGINS_REF:-master}"
CONFIG_DIR="${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
SOURCE_DIR="${OPENCODE_PLUGINS_SOURCE:-$CONFIG_DIR/plugin-sources/opencode-plugins}"
PLUGIN_DIR="${OPENCODE_PLUGIN_DIR:-$CONFIG_DIR/plugins}"

usage() {
  cat <<EOF
用法: $(basename "$0") [选项]

从 Git 克隆本仓库、安装依赖并构建，然后把 packages/ 下的每个插件链接到
OpenCode 的全局插件目录。重复执行会更新到指定分支的最新代码并重新构建。

选项:
  -r, --repo <url>        仓库地址 (默认: $REPO_URL)
  -b, --ref <ref>         分支、标签或提交 (默认: $REF)
  -d, --dir <path>        源码目录 (默认: $SOURCE_DIR)
  -p, --plugin-dir <path> OpenCode 插件目录 (默认: $PLUGIN_DIR)
  -h, --help              显示帮助

环境变量:
  OPENCODE_CONFIG_DIR      OpenCode 配置目录 (默认: ~/.config/opencode)
  OPENCODE_PLUGINS_REPO    同 --repo
  OPENCODE_PLUGINS_REF     同 --ref
  OPENCODE_PLUGINS_SOURCE  同 --dir
  OPENCODE_PLUGIN_DIR      同 --plugin-dir

脚本管理的源码目录会被强制更新到远程内容，请不要在其中保存本地修改。
已经存在的同名插件目录会备份到 <插件目录的上级目录>/plugin-backups/ 后再替换为软链。
EOF
}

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

while [ "$#" -gt 0 ]; do
  case "$1" in
    -r | --repo)
      [ "$#" -ge 2 ] || die "$1 需要参数"
      REPO_URL="$2"
      shift 2
      ;;
    -b | --ref)
      [ "$#" -ge 2 ] || die "$1 需要参数"
      REF="$2"
      shift 2
      ;;
    -d | --dir)
      [ "$#" -ge 2 ] || die "$1 需要参数"
      SOURCE_DIR="$2"
      shift 2
      ;;
    -p | --plugin-dir)
      [ "$#" -ge 2 ] || die "$1 需要参数"
      PLUGIN_DIR="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "未知参数: $1"
      ;;
  esac
done

SOURCE_DIR="$(abspath "$SOURCE_DIR")"
PLUGIN_DIR="$(abspath "$PLUGIN_DIR")"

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

if command -v pnpm >/dev/null 2>&1; then
  PNPM=(pnpm)
elif command -v corepack >/dev/null 2>&1; then
  # The repository pins pnpm through package.json#packageManager.
  PNPM=(corepack pnpm)
else
  die "需要 pnpm。请安装 pnpm 11，或启用 Corepack: corepack enable"
fi

if [ -d "$SOURCE_DIR/.git" ]; then
  echo "更新源码: $SOURCE_DIR"
  git -C "$SOURCE_DIR" remote set-url origin "$REPO_URL"
  git -C "$SOURCE_DIR" fetch --prune --tags origin
  if git -C "$SOURCE_DIR" rev-parse --verify --quiet "refs/remotes/origin/$REF" >/dev/null; then
    git -C "$SOURCE_DIR" checkout -q --force -B "$REF" "origin/$REF"
    git -C "$SOURCE_DIR" reset -q --hard "origin/$REF"
  else
    git -C "$SOURCE_DIR" -c advice.detachedHead=false checkout -q --force "$REF"
  fi
elif [ -e "$SOURCE_DIR" ]; then
  die "源码目录已存在但不是 Git 仓库: $SOURCE_DIR"
else
  echo "克隆源码: $REPO_URL -> $SOURCE_DIR"
  mkdir -p "$(dirname "$SOURCE_DIR")"
  git clone "$REPO_URL" "$SOURCE_DIR"
  git -C "$SOURCE_DIR" -c advice.detachedHead=false checkout -q --force "$REF"
fi

echo "安装依赖: $SOURCE_DIR"
(cd "$SOURCE_DIR" && "${PNPM[@]}" install --frozen-lockfile)

echo "构建插件: $SOURCE_DIR"
(cd "$SOURCE_DIR" && "${PNPM[@]}" build)

echo "链接插件到: $PLUGIN_DIR"
mkdir -p "$PLUGIN_DIR"

backup_dir="$(dirname "$PLUGIN_DIR")/plugin-backups"
stamp="$(date +%Y%m%d-%H%M%S)"
linked=0

for package_dir in "$SOURCE_DIR"/packages/*; do
  [ -f "$package_dir/package.json" ] || continue
  name="$(basename "$package_dir")"
  link="$PLUGIN_DIR/$name"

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
for link in "$PLUGIN_DIR"/*; do
  [ -L "$link" ] || continue
  target="$(readlink "$link")"
  case "$target" in
    "$SOURCE_DIR"/packages/*) ;;
    *) continue ;;
  esac
  if [ ! -f "$target/package.json" ]; then
    rm -f "$link"
    echo "  已移除插件: $(basename "$link")"
  fi
done

[ "$linked" -gt 0 ] || die "没有在 $SOURCE_DIR/packages 下找到插件"

echo
echo "完成: 已安装 $linked 个插件。"
echo "如果 OpenCode 正在运行，请重启服务或在 Settings › Extensions › Plugins 中重新加载。"
