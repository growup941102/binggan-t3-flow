import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, cp, lstat, mkdir, mkdtemp, realpath, rm, stat, symlink, unlink } from "node:fs/promises";
import { devNull, homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { VALID_SKILL_NAME } from "./skill-inventory.mjs";

const exec = promisify(execFile);
const VALID_GIT_REF = /^(?!-)(?!.*\.\.)(?!.*@\{)[a-zA-Z0-9._/-]+$/;

function checkSource({ name, repo, ref, subdir, files }) {
  if (
    !VALID_SKILL_NAME.test(name) ||
    !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\.git)?$/.test(repo) ||
    !VALID_GIT_REF.test(ref)
  ) {
    throw new Error("安装目录、GitHub 来源或分支/提交引用无效。");
  }
  if (!files.includes("SKILL.md")) throw new Error("清单缺少 SKILL.md。");
  const paths = subdir && subdir !== "." ? [subdir, ...files] : files;
  for (const path of paths) {
    if (
      path.includes("\\") ||
      path.includes(":") ||
      path.split("/").some((part) => ["", ".", "..", ".git"].includes(part))
    ) {
      throw new Error("技能清单含无效的相对路径。");
    }
  }
}

async function download(workspace, repo, ref) {
  const cwd = await mkdtemp(join(workspace, "repo-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_ALLOW_PROTOCOL: "https",
    GIT_TERMINAL_PROMPT: "0",
    SSH_ASKPASS: "",
  });
  const git = (...args) => exec("git", args, { cwd, env, timeout: 120_000 });
  await git("init", "--quiet", "--template=");
  await git("fetch", "--quiet", "--depth=1", "--no-tags", repo, ref);
  await git("checkout", "--quiet", "--detach", "FETCH_HEAD");
  return realpath(cwd);
}

async function installSkill(entry, checkout, target, storage) {
  const source = resolve(checkout, entry.subdir || ".");
  if ((await realpath(source)) !== source) throw new Error("来源目录含符号链接。");
  const staged = await mkdtemp(join(storage, entry.name + "-"));
  let linked = false;
  try {
    await cp(source, staged, {
      recursive: true,
      filter: async (file) => {
        if (basename(file) === ".git") return false;
        if ((await lstat(file)).isSymbolicLink()) throw new Error("技能包中含符号链接，需手动安装。");
        return true;
      },
    });
    for (const file of entry.files) {
      const path = join(staged, file);
      if (!(await stat(path)).isFile()) throw new Error("技能包缺少文件 " + file);
      await access(path, constants.R_OK);
    }
    await symlink(staged, target, "dir");
    linked = true;
  } finally {
    if (!linked) await rm(staged, { recursive: true, force: true });
  }
}

async function clearBrokenSymlink(target) {
  const info = await lstat(target).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!info) return false;
  if (!info.isSymbolicLink()) return true;
  const targetExists = await stat(target).then(() => true).catch((error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (targetExists) return true;
  await unlink(target);
  return false;
}

export async function installMissingSkills(missing) {
  const skills = join(homedir(), ".codex", "skills");
  const storage = join(homedir(), ".codex", "binggan-t3-flow", "skills");
  const results = [];
  const checkouts = new Map();
  let workspace;
  try {
    for (const entry of missing) {
      try {
        if (!entry.repo) throw new Error("未登记远程来源，请放入本地 skills 目录。");
        checkSource(entry);
        const target = join(skills, entry.name);
        if (await clearBrokenSymlink(target)) {
          results.push(entry.name + "：保留已有安装目录，请检查缺失文件。");
          continue;
        }
        workspace ??= await mkdtemp(join(tmpdir(), "binggan-skills-"));
        const revision = entry.repo + "@" + entry.ref;
        if (!checkouts.has(revision)) checkouts.set(revision, download(workspace, entry.repo, entry.ref));
        const checkout = await checkouts.get(revision);
        await mkdir(skills, { recursive: true });
        await mkdir(storage, { recursive: true });
        await installSkill(entry, checkout, target, storage);
        results.push(entry.name + "：已安装。");
      } catch (error) {
        const reason = error.code === "EEXIST" ? "安装目录已存在，请检查所需文件。" : error.message;
        results.push(entry.name + "：" + reason);
      }
    }
  } finally {
    if (workspace) await rm(workspace, { recursive: true, force: true });
  }
  return results.join("\n");
}
