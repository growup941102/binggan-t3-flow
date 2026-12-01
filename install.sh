#!/usr/bin/env sh
set -eu

REPO_URL="https://github.com/growup941102/binggan-t3-flow.git"
INSTALL_ROOT="${BINGGAN_HOME:-${HOME}/.t3/binggan-t3-flow}"
WORKFLOW_DIR="${T3CODE_WORKFLOWS:-${HOME}/.t3/workflows}"

RESET_CONFIG=0
for arg in "$@"; do
  case "${arg}" in
    --reset-config) RESET_CONFIG=1 ;;
    -h|--help)
      echo "用法：sh install.sh [--reset-config]"
      echo "  --reset-config  使用默认配置覆盖已有的 scheduling.json、stage-models.mjs 和 roles.json"
      exit 0
      ;;
    *)
      echo "未知参数：${arg}（使用 --help 查看说明）" >&2
      exit 1
      ;;
  esac
done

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
    git -C "${INSTALL_ROOT}" fetch --quiet "${REPO_URL}" main
    git -C "${INSTALL_ROOT}" reset --quiet --hard FETCH_HEAD
  else
    rm -rf "${INSTALL_ROOT}"
    git clone --depth=1 "${REPO_URL}" "${INSTALL_ROOT}"
  fi
  SOURCE_DIR="${INSTALL_ROOT}"
fi

chmod +x "${SOURCE_DIR}/task"
mkdir -p "${WORKFLOW_DIR}"

BACKUP_DIR=""
PRESERVED=""
cleanup_backup() {
  if [ -n "${BACKUP_DIR}" ] && [ -d "${BACKUP_DIR}" ]; then
    rm -rf "${BACKUP_DIR}"
  fi
}
trap cleanup_backup EXIT INT TERM

if [ "${RESET_CONFIG}" -eq 0 ] && [ -d "${WORKFLOW_DIR}/task-delivery" ]; then
  for cfg in scheduling.json stage-models.mjs roles.json; do
    existing="${WORKFLOW_DIR}/task-delivery/${cfg}"
    incoming="${SOURCE_DIR}/workflows/task-delivery/${cfg}"
    if [ -f "${existing}" ] && ! cmp -s "${existing}" "${incoming}"; then
      if [ -z "${BACKUP_DIR}" ]; then
        BACKUP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/binggan-cfg.XXXXXX")"
      fi
      cp "${existing}" "${BACKUP_DIR}/${cfg}"
      PRESERVED="${PRESERVED:+${PRESERVED}、}${cfg}"
    fi
  done
fi

# Clean up legacy helper files from older releases so stale modules do not linger.
rm -f \
  "${WORKFLOW_DIR}/task-delivery/config-v2.mjs" \
  "${WORKFLOW_DIR}/task-delivery/roles-v2.json" \
  "${WORKFLOW_DIR}/task-delivery/dispatch-handoffs.mjs" \
  "${WORKFLOW_DIR}/task-delivery/dispatch-planning.mjs" \
  "${WORKFLOW_DIR}/task-delivery/experience-testing.mjs"
rm -rf \
  "${WORKFLOW_DIR}/task-delivery/skills/analyst-v2" \
  "${WORKFLOW_DIR}/task-delivery/skills/researcher"

cp -R "${SOURCE_DIR}/workflows/." "${WORKFLOW_DIR}/"

if [ -n "${BACKUP_DIR}" ]; then
  for cfg in scheduling.json stage-models.mjs roles.json; do
    if [ -f "${BACKUP_DIR}/${cfg}" ]; then
      cp "${BACKUP_DIR}/${cfg}" "${WORKFLOW_DIR}/task-delivery/${cfg}"
    fi
  done
fi

node - "${WORKFLOW_DIR}/task-delivery/roles.json" <<'NODE'
const { readFileSync, writeFileSync } = require("node:fs");
const configPath = process.argv[2];
const roles = JSON.parse(readFileSync(configPath, "utf8"));
const legacySkill = "skills/opt-coarse-to-fine";
const profiles = [roles.analyst, roles.builder, roles.tester, roles.reviewer,
  ...Object.values(roles.stageSkills ?? {})];
let changed = false;

for (const profile of profiles) {
  for (const field of ["managedSkills", "add"]) {
    const skills = profile?.[field];
    if (Array.isArray(skills)) {
      const retained = skills.filter((name) => name !== legacySkill);
      if (retained.length !== skills.length) {
        profile[field] = retained;
        changed = true;
      }
    } else if (skills && Object.hasOwn(skills, legacySkill)) {
      delete skills[legacySkill];
      changed = true;
    }
  }
}

if (changed) {
  writeFileSync(configPath, JSON.stringify(roles, null, 2) + "\n");
  console.log("模型优化技能的旧阶段绑定清理完成。");
}
NODE

SKILL_SOURCE="${SOURCE_DIR}/skills/opt-coarse-to-fine"
SKILL_TARGET="${HOME}/.agents/skills/opt-coarse-to-fine"
if [ -L "${SKILL_TARGET}" ]; then
  destination="$(readlink "${SKILL_TARGET}")"
  case "${destination}" in
    */binggan-t3-flow/skills/opt-coarse-to-fine|"${SKILL_SOURCE}")
      ln -sfn "${SKILL_SOURCE}" "${SKILL_TARGET}"
      ;;
  esac
elif [ ! -e "${SKILL_TARGET}" ]; then
  mkdir -p "$(dirname "${SKILL_TARGET}")"
  ln -s "${SKILL_SOURCE}" "${SKILL_TARGET}"
fi

if [ -L "${SKILL_TARGET}" ] && [ "$(readlink "${SKILL_TARGET}")" = "${SKILL_SOURCE}" ]; then
  echo "独立模型优化技能安装到：${SKILL_TARGET}"
else
  echo "保留同名个人技能；仓库技能入口：${SKILL_SOURCE}/SKILL.md"
fi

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
    if [ -n "${PRESERVED}" ]; then
      echo "已保留你现有的自定义配置：${PRESERVED}（如需恢复默认可加 --reset-config）"
    fi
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
if [ -n "${PRESERVED}" ]; then
  echo "已保留你现有的自定义配置：${PRESERVED}（如需恢复默认可加 --reset-config）"
fi
if [ -n "${NEED_SOURCE}" ]; then
  echo "请执行 source ${NEED_SOURCE} 或重开终端后使用：task \"你的需求\""
else
  echo "现在可进入项目目录直接运行：task \"你的需求\""
fi
