import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export async function loadEditingSkill(purpose) {
  // Skills Manager can expose the same installation through the provider's skill directory.
  const roots = [".skills-manager/skills", ".codex/skills"];
  for (const root of roots) {
    const directory = join(homedir(), root, "qu-ai-wei");
    let instructions;
    try {
      instructions = await readFile(join(directory, "SKILL.md"), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    const patterns = await readFile(join(directory, "references/pattern-catalog.md"), "utf8");
    return { directory, instructions, patterns };
  }
  throw new Error(purpose + "需要去 AI 味技能。请在 T3 服务器的 Skills Manager 中安装 qu-ai-wei，然后恢复此步骤。");
}
