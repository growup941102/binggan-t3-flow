import { SKILL_SEARCH_ROOTS, scanSkills } from "./skill-inventory.mjs";
import { installMissingSkills } from "./install-skill.mjs";

const retryAuto = "重试自动安装";
const recheck = "已手动安装，重新检查";
const skipOptional = "跳过缺失的扩展技能继续执行";

function officialLink({ name, repo, subdir, ref }) {
  const root = repo.replace(/\.git$/, "");
  const folder = subdir && subdir !== "." ? "/" + subdir : "";
  return { label: name, url: root + "/tree/" + (ref || "main") + folder };
}

const askUntilAnswered = Effect.fn(function* (name, options) {
  for (let attempt = 1; ; attempt++) {
    const answer = yield* T3.ask(name + "-" + attempt, { ...options, kind: "skill-install" });
    if (Option.isSome(answer)) return answer.value.choice;
  }
});

// Automatically install any missing registered skills first so normal runs proceed with zero clicks.
export const requireSkills = Effect.fn(function* (project) {
  let autoTried = false;
  let lastInstall = "";

  for (let round = 1; ; round++) {
    const prefix = "skills-" + round;
    const { missing, prompts } = yield* T3.step(
      prefix + "-check",
      { returns: Schema.Json },
      Effect.tryPromise(() => scanSkills(project)),
    );
    if (!missing.length) return prompts;

    const autoInstallable = missing.filter((skill) => Boolean(skill.repo));
    if (!autoTried && autoInstallable.length > 0) {
      autoTried = true;
      const approved = new Set(autoInstallable.map((skill) => skill.name));
      const result = yield* T3.step.try(
        prefix + "-auto-install",
        { returns: Schema.String },
        Effect.tryPromise(async () => {
          const current = await scanSkills(project);
          return installMissingSkills(current.missing.filter((skill) => approved.has(skill.name)));
        }),
      );
      lastInstall = result.outcome === "done" ? result.value : result.reason;
      continue;
    }

    const hasCoreMissing = missing.some((skill) => skill.coreFile);
    const names = missing.map((skill) => skill.name).join("、");
    const links = missing.filter((skill) => skill.repo).map(officialLink);
    const data = {
      missing: missing.map(({ name, files, reason }) => ({ name, files, reason })),
      directories: SKILL_SEARCH_ROOTS.map((dir) => "~/" + dir + "/<名称>"),
      ...(lastInstall ? { lastInstall } : {}),
    };
    const choices = [
      ...(autoInstallable.length ? [retryAuto] : []),
      recheck,
      ...(!hasCoreMissing ? [skipOptional] : []),
    ];
    const choice = yield* askUntilAnswered(prefix + "-choose", {
      title: "仍缺少技能 " + names + "。可重试自动安装、手动放置后重检" + (!hasCoreMissing ? "，或本次跳过继续执行。" : "。"),
      choices,
      links,
      data,
    });

    if (choice === skipOptional) {
      return prompts;
    }
    if (choice === retryAuto) {
      const approved = new Set(autoInstallable.map((skill) => skill.name));
      const result = yield* T3.step.try(
        prefix + "-install",
        { returns: Schema.String },
        Effect.tryPromise(async () => {
          const current = await scanSkills(project);
          return installMissingSkills(current.missing.filter((skill) => approved.has(skill.name)));
        }),
      );
      lastInstall = result.outcome === "done" ? result.value : result.reason;
    } else {
      lastInstall = "";
    }
  }
});
