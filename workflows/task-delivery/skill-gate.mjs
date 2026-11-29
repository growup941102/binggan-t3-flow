import { scanSkills } from "./skill-inventory.mjs";
import { installMissingSkills } from "./install-skill.mjs";

const manual = "自己安装";
const automatic = "让 AI 自动安装";
const recheck = "已安装，重新检查";

function officialLink({ name, repo, subdir, ref }) {
  const root = repo.replace(/\.git$/, "");
  const folder = subdir && subdir !== "." ? "/" + subdir : "";
  return { label: name, url: root + "/tree/" + ref + folder };
}

const askUntilAnswered = Effect.fn(function* (name, options) {
  // A withdrawn question returns None. Keep waiting for an explicit choice.
  for (let attempt = 1; ; attempt++) {
    const answer = yield* T3.ask(name + "-" + attempt, { ...options, kind: "skill-install" });
    if (Option.isSome(answer)) return answer.value.choice;
  }
});

export const requireSkills = Effect.fn(function* () {
  let lastInstall = "";
  for (let round = 1; ; round++) {
    const prefix = "skills-" + round;
    const { missing, prompts } = yield* T3.step(prefix + "-check", { returns: Schema.Json }, Effect.tryPromise(scanSkills));
    if (!missing.length) return prompts;

    const names = missing.map((skill) => skill.name).join("、");
    const links = missing.filter((skill) => skill.repo).map(officialLink);
    const data = {
      missing: missing.map(({ name, files, reason }) => ({ name, files, reason })),
      directories: ["~/.skills-manager/skills/<名称>", "~/.codex/skills/<名称>"],
      ...(lastInstall ? { lastInstall } : {}),
    };
    let choice = yield* askUntilAnswered(prefix + "-choose", {
      title: (lastInstall ? "自动安装后仍缺少 " : "开始需求分析前需要安装 ") + names + "。请选择安装方式。",
      choices: [manual, automatic], links, data,
    });
    if (choice === manual) {
      choice = yield* askUntilAnswered(prefix + "-manual", {
        title: "请在运行 T3 服务的机器上安装 " + names + "，安装后点「" + recheck + "」。",
        choices: [recheck, automatic], links, data,
      });
    }
    if (choice === automatic) {
      // The user may have installed a skill while the question was open.
      // Only download entries from the list shown with this choice.
      const approved = new Set(missing.map((skill) => skill.name));
      const result = yield* T3.step.try(prefix + "-install", { returns: Schema.String },
        Effect.tryPromise(async () => {
          const current = await scanSkills();
          return installMissingSkills(current.missing.filter((skill) => approved.has(skill.name)));
        }));
      lastInstall = result.outcome === "done" ? result.value : result.reason;
    } else {
      lastInstall = "";
    }
  }
});
