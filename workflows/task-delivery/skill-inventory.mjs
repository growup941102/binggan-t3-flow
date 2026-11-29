import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  directory,
  readRolesConfig,
  resolveSkillEntryPath,
  resolveStageManagedSkills,
  resolveWritingSkills,
  roleNames,
} from "./config.mjs";

export const SKILL_SEARCH_ROOTS = [
  ".skills-manager/skills",
  ".codex/skills",
  ".agents/skills",
  ".claude/skills",
  ".gemini/skills",
];

export const PROJECT_SKILL_ROOTS = [
  ".agents/skills",
  ".claude/skills",
  ".codex/skills",
];

const waza = {
  repo: "https://github.com/tw93/waza.git",
  ref: "b944ba7b815f0c6fec21049e42e7d16efb2da565",
};

function wazaSkill(name, ...references) {
  return { ...waza, subdir: "skills/" + name, files: ["SKILL.md", ...references] };
}

// Shipped upstream sources; users can extend or override via roles.json -> skillSources.
const builtinSources = new Map(Object.entries({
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

export async function extractSkillDescription(skillMdPath) {
  try {
    const raw = await readFile(skillMdPath, "utf8");
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return "";
    const frontmatter = match[1];
    const single = frontmatter.match(/^description:\s*["']?([^\r\n|"']+)["']?\s*$/m);
    if (single?.[1]?.trim()) return single[1].trim();
    const block = frontmatter.match(/^description:\s*[|>]-?\r?\n((?:[ \t]+[^\r\n]+\r?\n?)+)/m);
    if (block?.[1]) {
      return block[1].replace(/^[ \t]+/gm, "").replace(/\s+/g, " ").trim();
    }
    return "";
  } catch {
    return "";
  }
}

function resolveSourceMeta(name, customSources = {}) {
  const custom = customSources?.[name];
  if (custom) {
    return {
      repo: custom.repo,
      ref: custom.ref ?? "main",
      subdir: custom.subdir ?? "",
      files: custom.files?.length ? custom.files : ["SKILL.md"],
    };
  }
  return builtinSources.get(name) ?? { repo: null, ref: null, subdir: "", files: ["SKILL.md"] };
}

export async function locateSkill(name, { project, customSources } = {}) {
  // Support direct folder or SKILL.md paths (e.g. "~/my-skills/custom" or "./custom-skill")
  if (name.includes("/") || name.startsWith("~")) {
    const rawTarget = name.startsWith("~/")
      ? resolve(homedir(), name.slice(2))
      : isAbsolute(name) ? name : resolve(directory, name);
    const folder = rawTarget.endsWith("/SKILL.md") ? resolve(rawTarget, "..") : rawTarget;
    if (await readableFile(join(folder, "SKILL.md"))) return { folder };
    return {
      missing: {
        name,
        repo: null,
        ref: null,
        subdir: "",
        files: ["SKILL.md"],
        reason: "找不到自定义路径技能：" + join(folder, "SKILL.md"),
      },
    };
  }

  if (!VALID_SKILL_NAME.test(name)) throw new Error("roles.json 中的 Skill 名称无效：" + name);
  const source = resolveSourceMeta(name, customSources);
  const candidateFolders = [];
  if (project && isAbsolute(project)) {
    for (const rel of PROJECT_SKILL_ROOTS) {
      candidateFolders.push({ folder: join(project, rel, name), label: rel + "/" + name, primary: false });
    }
  }
  for (const root of SKILL_SEARCH_ROOTS) {
    candidateFolders.push({
      folder: join(homedir(), root, name),
      label: "~/" + root + "/" + name,
      primary: root === ".skills-manager/skills" || root === ".codex/skills",
    });
  }

  const problems = [];
  for (const candidate of candidateFolders) {
    const unreadable = [];
    for (const file of source.files) {
      if (!(await readableFile(join(candidate.folder, file)))) unreadable.push(file);
    }
    if (!unreadable.length) return { folder: candidate.folder };
    if (candidate.primary) {
      problems.push(candidate.label + " 缺少或无法读取 " + unreadable.join("、"));
    }
  }
  return { missing: { name, ...source, reason: problems.join("；") } };
}

export async function scanSkills(project) {
  const roles = await readRolesConfig();
  const customSources = roles.skillSources ?? {};
  const promptTargets = [...roleNames, "integrationTesting", "finalAcceptance"];
  const stageMaps = Object.fromEntries(
    promptTargets.map((target) => [target, resolveStageManagedSkills(roles, target)]),
  );
  const writingLists = {
    dispatchWriting: resolveWritingSkills(roles, "dispatchWriting"),
    gitWriting: resolveWritingSkills(roles, "gitWriting"),
  };

  const names = new Set([
    ...writingLists.dispatchWriting,
    ...writingLists.gitWriting,
  ]);
  for (const map of Object.values(stageMaps)) {
    for (const name of Object.keys(map)) names.add(name);
  }

  const locations = new Map();
  const descriptions = new Map();
  const missing = [];
  for (const name of names) {
    const found = await locateSkill(name, { project, customSources });
    if (found.missing) {
      missing.push(found.missing);
    } else {
      locations.set(name, found.folder);
      descriptions.set(name, await extractSkillDescription(join(found.folder, "SKILL.md")));
    }
  }

  const prompts = {};
  for (const target of promptTargets) {
    const lines = [];
    for (const [name, explicitCondition] of Object.entries(stageMaps[target])) {
      if (!locations.has(name)) continue;
      const skillFile = join(locations.get(name), "SKILL.md");
      const guidance = explicitCondition || descriptions.get(name) || "按该技能说明在适用场景下启用。";
      lines.push("- " + name + "：" + guidance + "（入口：" + skillFile + "）");
    }
    prompts[target] = lines.length
      ? "本轮已核对以下技能文件。满足对应条件时直接读取所列入口：\n" + lines.join("\n")
      : "";
  }

  const missingPaths = new Set();
  for (const key of roleNames) {
    for (const entry of roles[key].skills) {
      const path = resolveSkillEntryPath(entry);
      if (missingPaths.has(path) || (await readableFile(path))) continue;
      missingPaths.add(path);
      missing.push({
        name: entry,
        repo: null,
        ref: null,
        subdir: "",
        files: [path],
        reason: "请按 roles.json 配置补齐角色内置文件：" + path,
        coreFile: true,
      });
    }
  }
  return { missing, prompts };
}
