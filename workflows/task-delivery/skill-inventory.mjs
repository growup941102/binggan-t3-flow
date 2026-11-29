import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readRolesConfig, resolveSkillEntryPath } from "./config.mjs";

export const SKILL_SEARCH_ROOTS = [
  ".skills-manager/skills",
  ".codex/skills",
  ".agents/skills",
  ".claude/skills",
];

const waza = {
  repo: "https://github.com/tw93/waza.git",
  ref: "b944ba7b815f0c6fec21049e42e7d16efb2da565",
};

function wazaSkill(name, ...references) {
  return { ...waza, subdir: "skills/" + name, files: ["SKILL.md", ...references] };
}

// Upstream revisions recorded for the shipped role configuration.
const sources = new Map(Object.entries({
  think: wazaSkill("think"),
  read: wazaSkill("read", "scripts/fetch.sh"),
  hunt: wazaSkill("hunt"),
  health: wazaSkill("health"),
  ui: wazaSkill("ui"),
  write: wazaSkill("write", "references/mode-revision-review.md"),
  "ui-unslop": {
    repo: "https://github.com/Microck/ui-unslop.git",
    ref: "c65eaa7de18f6c99bc9a2e331a05e924f34fc9ce",
    subdir: "",
    files: ["SKILL.md", "references/pattern-catalog.md"],
  },
  "qu-ai-wei": {
    repo: "https://github.com/LifelongLazyLearner/qu-ai-wei.git",
    ref: "366981d243505eaacd58b233f33501265eb0856b",
    subdir: "",
    files: ["SKILL.md", "references/pattern-catalog.md"],
  },
}));

export const VALID_SKILL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

async function readableFile(file) {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.R_OK);
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error.code)) return false;
    throw error;
  }
}

export async function locateSkill(name) {
  if (!VALID_SKILL_NAME.test(name)) throw new Error("roles.json 中的 Skill 名称无效：" + name);
  const source = sources.get(name) ?? { repo: null, ref: null, subdir: "", files: ["SKILL.md"] };
  const problems = [];
  for (const root of SKILL_SEARCH_ROOTS) {
    const folder = join(homedir(), root, name);
    const unreadable = [];
    for (const file of source.files) {
      if (!(await readableFile(join(folder, file)))) unreadable.push(file);
    }
    if (!unreadable.length) return { folder };
    if (root === ".skills-manager/skills" || root === ".codex/skills") {
      problems.push("~/" + root + "/" + name + " 缺少或无法读取 " + unreadable.join("、"));
    }
  }
  return { missing: { name, ...source, reason: problems.join("；") } };
}

export async function scanSkills() {
  const roles = await readRolesConfig();
  const names = new Set(["qu-ai-wei"]);
  for (const role of Object.values(roles)) {
    for (const name of Object.keys(role.managedSkills ?? {})) names.add(name);
  }
  const locations = new Map();
  const missing = [];
  for (const name of names) {
    const found = await locateSkill(name);
    if (found.missing) missing.push(found.missing);
    else locations.set(name, found.folder);
  }
  const prompts = {};
  const missingPaths = new Set();
  for (const [key, role] of Object.entries(roles)) {
    const lines = [];
    for (const [name, condition] of Object.entries(role.managedSkills ?? {})) {
      if (locations.has(name)) {
        lines.push("- " + name + "：" + condition + "（入口：" + join(locations.get(name), "SKILL.md") + "）");
      }
    }
    prompts[key] = lines.length
      ? "本轮已核对以下技能文件。满足对应条件时直接读取所列入口：\n" + lines.join("\n")
      : "";
    for (const entry of role.skills) {
      const path = resolveSkillEntryPath(entry);
      if (missingPaths.has(path) || (await readableFile(path))) continue;
      missingPaths.add(path);
      missing.push({
        name: entry,
        repo: null,
        ref: null,
        subdir: "",
        files: [path],
        reason: "请按 roles.json 配置补齐角色文件：" + path,
      });
    }
  }
  return { missing, prompts };
}
