import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { locateSkill } from "./skill-inventory.mjs";

export async function loadEditingSkill(purpose) {
  const { folder: directory, missing } = await locateSkill("qu-ai-wei");
  if (missing) throw new Error(purpose + "需要去 AI 味技能。请安装 qu-ai-wei 后恢复此步骤。" + missing.reason);
  const instructions = await readFile(join(directory, "SKILL.md"), "utf8");
  const patterns = await readFile(join(directory, "references/pattern-catalog.md"), "utf8");
  return { directory, instructions, patterns };
}
