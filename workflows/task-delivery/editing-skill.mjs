import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { locateSkill } from "./skill-inventory.mjs";

let cachedSkill = null;

export async function loadEditingSkill(purpose) {
  if (cachedSkill) {
    try {
      const { folder } = await locateSkill("qu-ai-wei");
      if (folder === cachedSkill.directory) return cachedSkill;
    } catch {
      // Re-resolve below if location changed.
    }
  }
  const { folder: directory, missing } = await locateSkill("qu-ai-wei");
  if (missing) {
    throw new Error(purpose + "需要去 AI 味技能。请安装 qu-ai-wei 后恢复此步骤。" + missing.reason);
  }
  const [instructions, patterns] = await Promise.all([
    readFile(join(directory, "SKILL.md"), "utf8"),
    readFile(join(directory, "references/pattern-catalog.md"), "utf8"),
  ]);
  cachedSkill = { directory, instructions, patterns };
  return cachedSkill;
}
