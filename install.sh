#!/usr/bin/env sh
set -eu

REPO_URL="https://github.com/hackerlengyue/binggan-t3-flow.git"
INSTALL_ROOT="${BINGGAN_HOME:-${HOME}/.t3/binggan-t3-flow}"
WORKFLOW_DIR="${T3CODE_WORKFLOWS:-${HOME}/.t3/workflows}"

for cmd in git node; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "缺少依赖：${cmd}，请先安装后再试。" >&2
    exit 1
  fi
done

SOURCE_DIR=""
case "$0" in
  */*)
    candidate="$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)"
    if [ -n "${candidate}" ] && [ -f "${candidate}/workflows/task-delivery.mjs" ] && [ -f "${candidate}/task" ]; then
      SOURCE_DIR="${candidate}"
    fi
    ;;
esac

if [ -z "${SOURCE_DIR}" ]; then
  mkdir -p "$(dirname "${INSTALL_ROOT}")"
  if [ -d "${INSTALL_ROOT}/.git" ]; then
    git -C "${INSTALL_ROOT}" fetch --quiet origin main
    git -C "${INSTALL_ROOT}" reset --quiet --hard origin/main
  else
    rm -rf "${INSTALL_ROOT}"
    git clone --depth=1 "${REPO_URL}" "${INSTALL_ROOT}"
  fi
  SOURCE_DIR="${INSTALL_ROOT}"
fi

chmod +x "${SOURCE_DIR}/task"
mkdir -p "${WORKFLOW_DIR}"
cp -R "${SOURCE_DIR}/workflows/." "${WORKFLOW_DIR}/"

can_use_slot() {
  target="$1/task"
  if [ ! -e "${target}" ] && [ ! -L "${target}" ]; then
    return 0
  fi
  if [ -L "${target}" ]; then
    dest="$(readlink "${target}" 2>/dev/null || true)"
    case "${dest}" in
      *binggan-t3-flow/task|"${SOURCE_DIR}/task") return 0 ;;
    esac
  fi
  return 1
}

BIN_DIR=""
case ":${PATH}:" in
  *":${HOME}/.local/bin:"*)
    mkdir -p "${HOME}/.local/bin"
    if can_use_slot "${HOME}/.local/bin"; then
      BIN_DIR="${HOME}/.local/bin"
    fi
    ;;
esac

if [ -z "${BIN_DIR}" ]; then
  for dir in /opt/homebrew/bin /usr/local/bin; do
    case ":${PATH}:" in
      *":${dir}:"*)
        if [ -d "${dir}" ] && [ -w "${dir}" ] && can_use_slot "${dir}"; then
          BIN_DIR="${dir}"
          break
        fi
        ;;
    esac
  done
fi

NEED_SOURCE=""
if [ -z "${BIN_DIR}" ]; then
  BIN_DIR="${HOME}/.local/bin"
  mkdir -p "${BIN_DIR}"
  if ! can_use_slot "${BIN_DIR}"; then
    echo "已安装工作流到：${WORKFLOW_DIR}"
    echo "检测到 ${BIN_DIR}/task 已被其他程序占用，未覆盖；可直接运行：${SOURCE_DIR}/task \"你的需求\""
    exit 0
  fi
  rc_file="${HOME}/.bashrc"
  case "${SHELL:-}" in
    */zsh) rc_file="${HOME}/.zshrc" ;;
  esac
  path_line='export PATH="$HOME/.local/bin:$PATH"'
  if [ ! -f "${rc_file}" ] || ! grep -Fq '.local/bin' "${rc_file}"; then
    printf '\n%s\n' "${path_line}" >> "${rc_file}"
  fi
  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *) NEED_SOURCE="${rc_file}" ;;
  esac
fi

ln -sf "${SOURCE_DIR}/task" "${BIN_DIR}/task"

echo "已安装工作流到：${WORKFLOW_DIR}"
echo "已安装命令入口：${BIN_DIR}/task"
if [ -n "${NEED_SOURCE}" ]; then
  echo "请执行 source ${NEED_SOURCE} 或重开终端后使用：task \"你的需求\""
else
  echo "现在可进入项目目录直接运行：task \"你的需求\""
fi
