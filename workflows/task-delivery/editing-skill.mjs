import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readRolesConfig } from "./config.mjs";
import { locateSkill } from "./skill-inventory.mjs";

async function readOptional(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

// Load zero, one, or multiple configured writing skills for dispatchWriting / gitWriting stages.
export async function loadEditingSkills(skillNames = ["qu-ai-wei"], project) {
  if (!Array.isArray(skillNames) || !skillNames.length) return [];
  const roles = await readRolesConfig().catch(() => ({}));
  const customSources = roles.skillSources ?? {};
  const loaded = [];

  for (const name of skillNames) {
    const { folder, missing } = await locateSkill(name, { project, customSources });
    if (missing) continue;
    const [instructions, patterns] = await Promise.all([
      readFile(join(folder, "SKILL.md"), "utf8"),
      readOptional(join(folder, "references/pattern-catalog.md")),
    ]);
    loaded.push({ name, directory: folder, instructions, patterns });
  }
  return loaded;
}
