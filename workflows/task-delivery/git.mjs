import { execFile } from "node:child_process";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { validateDeliveryPath } from "./git-files.mjs";

const execute = promisify(execFile);
const trailer = "T3-Workflow-Run";
const treeTrailer = "T3-Delivery-Tree";
const conflictCodes = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isTransientGitLock(stderr = "") {
  return (
    stderr.includes(".lock") ||
    stderr.includes("Another git process seems to be running") ||
    stderr.includes("Unable to create")
  );
}

async function git(cwd, args, allowed = [], alternateIndex) {
  const env = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  for (const name of [
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
    "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS",
  ]) {
    delete env[name];
  }
  if (alternateIndex) env.GIT_INDEX_FILE = alternateIndex;

  const delays = [250, 500, 1000, 1500, 2000];
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await execute("git", ["--literal-pathspecs", ...args], {
        cwd,
        env,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 180_000,
      });
      return { stdout, code: 0 };
    } catch (error) {
      if (allowed.includes(error.code)) {
        return { stdout: error.stdout, stderr: error.stderr, code: error.code };
      }
      if (attempt < delays.length && isTransientGitLock(error.stderr)) {
        await sleep(delays[attempt]);
        continue;
      }
      throw new Error("Git " + args[0] + " 失败：" + (error.stderr?.trim() || error.message), { cause: error });
    }
  }
}

const lines = (data) => data.split("\0").filter(Boolean);
const chomp = (data) => data.replace(/\n$/, "");
const pathKey = (path) => path.normalize("NFC").toLowerCase();

async function repository(project) {
  if (!isAbsolute(project)) throw new Error("Git 交付需要 T3 项目目录的绝对路径。");
  const directory = await realpath(project);
  const top = await git(directory, ["rev-parse", "--show-toplevel"], [128]);
  if (top.code) {
    if (top.stderr?.includes("not a git repository")) return { reason: "项目不在 Git 工作树中。" };
    throw new Error("无法定位 Git 工作树：" + (top.stderr?.trim() || "未知错误"));
  }
  const root = await realpath(chomp(top.stdout));
  const [head, branch, dir] = await Promise.all([
    git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], [1]),
    git(root, ["symbolic-ref", "--quiet", "HEAD"], [1]),
    git(root, ["rev-parse", "--absolute-git-dir"]),
  ]);
  return {
    root,
    prefix: relative(root, directory).split(sep).join("/"),
    gitDir: chomp(dir.stdout),
    branch: chomp(branch.stdout),
    head: head.code ? null : chomp(head.stdout),
  };
}

async function status(root) {
  const { stdout } = await git(root, [
    "--no-optional-locks", "status", "--porcelain=v1", "-z",
    "--untracked-files=all", "--no-renames", "--ignore-submodules=none",
  ]);
  return new Map(lines(stdout).map((row) => [row.slice(3), row.slice(0, 2)]));
}

// The baseline is read-only and is journalled before any agent writes.
export async function captureGitBaseline(project) {
  const repo = await repository(project);
  if (repo.reason) return repo;
  const [changes, ignored, tracked] = await Promise.all([
    status(repo.root),
    git(repo.root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"]),
    git(repo.root, ["ls-files", "-v", "-z"]),
  ]);
  const hidden = lines(tracked.stdout)
    .filter((row) => row[0] === "S" || /[a-z]/.test(row[0]))
    .map((row) => row.slice(2));
  return { ...repo, dirty: [...changes.keys(), ...lines(ignored.stdout), ...hidden] };
}

function overlapsProtected(full, protectedFiles) {
  const folded = pathKey(full);
  if (protectedFiles.has(folded)) return true;
  const parts = folded.split("/");
  return parts.some((_, index) => protectedFiles.has(parts.slice(0, index + 1).join("/") + "/"));
}

// Audit workspace state before final acceptance so stray/unclaimed files or baseline collisions can be resolved via reopen/tasks.
export async function auditWorkspaceChanges({ project, baseline, tasks }) {
  if (baseline?.reason) {
    return { gitAvailable: false, unclaimedFiles: [], baselineConflicts: [] };
  }
  const repo = await repository(project);
  if (repo.reason) {
    return { gitAvailable: false, unclaimedFiles: [], baselineConflicts: [] };
  }
  const statuses = await status(repo.root);
  const protectedFiles = new Set([...(baseline.dirty ?? []), ...(await changedSinceBaseline(repo, baseline))].map(pathKey));
  const claimedFull = new Map();
  for (const { task, status: itemStatus, report } of tasks) {
    if (itemStatus !== "approved") continue;
    for (const raw of report?.changedFiles ?? []) {
      const clean = validateDeliveryPath(task, raw);
      const full = repo.prefix ? repo.prefix + "/" + clean : clean;
      claimedFull.set(pathKey(full), clean);
    }
  }

  const baselineConflicts = [];
  for (const [, clean] of claimedFull) {
    const full = repo.prefix ? repo.prefix + "/" + clean : clean;
    if (overlapsProtected(full, protectedFiles)) baselineConflicts.push(clean);
  }

  const unclaimedFiles = [];
  const prefixWithSlash = repo.prefix ? repo.prefix + "/" : "";
  for (const [full] of statuses) {
    if (prefixWithSlash && !full.startsWith(prefixWithSlash)) continue;
    if (overlapsProtected(full, protectedFiles)) continue;
    if (claimedFull.has(pathKey(full))) continue;
    const relativePath = prefixWithSlash ? full.slice(prefixWithSlash.length) : full;
    unclaimedFiles.push(relativePath);
  }

  return {
    gitAvailable: true,
    unclaimedFiles: unclaimedFiles.sort(),
    baselineConflicts: baselineConflicts.sort(),
  };
}

function reportedFiles(tasks) {
  const files = new Set();
  for (const { task, status, report, test, review } of tasks) {
    if (status !== "approved" || test?.status !== "pass" || review?.status !== "pass") {
      throw new Error("任务尚未完成测试和验收：" + task.id);
    }
    if (!Array.isArray(report?.changedFiles)) throw new Error("缺少任务的已验收文件清单：" + task.id);
    for (const path of report.changedFiles) files.add(validateDeliveryPath(task, path));
  }
  return [...files].sort();
}

async function previousCommit(repo, runId, allowedFiles, expectedTree) {
  if (!repo.head) return null;
  const format = "%H%x00%(trailers:key=" + trailer + ",valueonly)%x00" +
    "%T%x00%(trailers:key=" + treeTrailer + ",valueonly)%x00%P%x00";
  const { stdout } = await git(repo.root, [
    "log", "--no-color", "--no-notes", "--fixed-strings",
    "--grep=" + trailer + ": " + runId, "--format=" + format,
  ]);
  const fields = stdout.split("\0");
  for (let index = 0; index + 4 < fields.length; index += 5) {
    if (fields[index + 1].trim() !== runId) continue;
    const commit = fields[index].trim();
    const tree = fields[index + 2];
    const paths = await git(repo.root, [
      "diff-tree", "--root", "--no-renames", "--no-commit-id", "-r", "--name-only", "-z", commit,
    ]);
    const extra = lines(paths.stdout).filter((path) => !allowedFiles.has(path));
    if (
      extra.length ||
      fields[index + 4].trim().includes(" ") ||
      tree !== fields[index + 3].trim() ||
      (expectedTree && tree !== expectedTree)
    ) {
      throw new Error("已有提交 " + commit + " 的文件或内容与验收版本不符，请核查该提交和仓库钩子。" +
        (extra.length ? " 清单外文件：" + extra.join("、") : ""));
    }
    return commit;
  }
  return null;
}

async function assertNoGitOperation(gitDir) {
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
    if (await present(join(gitDir, name))) throw new Error("Git 操作尚未结束。请先处理 " + name + " 再恢复提交步骤。");
  }
}

async function present(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

async function changedSinceBaseline(repo, baseline) {
  if (repo.head === baseline.head) return [];
  if (!repo.head) throw new Error("原分支的提交记录已改变，请核对工作树。");
  const command = baseline.head
    ? ["diff", "--no-renames", "--name-only", "-z", baseline.head, repo.head, "--"]
    : ["ls-tree", "-r", "--name-only", "-z", repo.head];
  return lines((await git(repo.root, command)).stdout);
}

async function checkCleanPaths(repo, paths) {
  for (let index = 0; index < paths.length; index += 64) {
    const batch = paths.slice(index, index + 64);
    const { stdout } = await git(repo.root, ["ls-files", "-v", "-z", "--", ...batch]);
    const tracked = new Map(lines(stdout).map((row) => [row.slice(2), row[0]]));
    for (const path of batch) {
      const flag = tracked.get(path);
      if (flag === "H") continue;
      if (flag || await present(join(repo.root, path))) {
        throw new Error("Git 无法确认交付文件的实际变更，请检查忽略规则、索引标记和路径：" + path);
      }
    }
  }
}

function commitMessage(message, files, goalTest, evidence, runId, tree) {
  if (!message?.subject?.trim() || /[\r\n\0]/.test(message.subject) || !message.body?.trim()) {
    throw new Error("缺少完整的 Git 提交标题或工作说明。");
  }
  return [
    message.subject.trim(),
    message.body.trim(),
    "实际变更文件\n" + files.map(({ change, path }) => "- " + change + " " + JSON.stringify(path)).join("\n"),
    "整体测试\n" + goalTest.evidence,
    "整体验收\n" + evidence,
    treeTrailer + ": " + tree + "\n" + trailer + ": " + runId,
    "",
  ].join("\n\n");
}

async function pathspec(dir, name, paths) {
  const path = join(dir, name);
  await writeFile(path, paths.join("\0") + "\0", { mode: 0o600 });
  return ["--pathspec-file-nul", "--pathspec-from-file=" + path];
}

// Freeze the exact working-tree commit tree in a private temporary index, supporting both existing and unborn HEAD.
async function plannedTree(repo, dir, spec, candidates) {
  const index = join(dir, "index");
  const local = (args) => git(repo.root, args, [], index);
  await local(["read-tree", repo.head ?? "--empty"]);
  await local(["add", "-A", ...spec]);
  const tree = chomp((await local(["write-tree"])).stdout);
  const baseTree = repo.head ?? chomp((await local(["hash-object", "-t", "tree", devNull])).stdout);
  const entries = lines((await local(["diff-index", "--cached", "--no-renames", "--name-status", "-z", baseTree])).stdout);
  const files = [];
  const changes = { A: "新增", M: "修改", D: "删除", T: "类型变更" };
  const byPath = new Map(candidates.map((file) => [file.full, file]));
  for (let i = 0; i < entries.length; i += 2) {
    const file = byPath.get(entries[i + 1]);
    const change = changes[entries[i]];
    if (!file || !change) throw new Error("待提交差异含有未经确认的文件或状态：" + entries.slice(i, i + 2).join(" "));
    files.push({ ...file, change });
  }
  return { tree, files };
}

export async function finalizeGit({ project, baseline, runId, tasks, goalTest, evidence, message, verifyFiles }) {
  if (typeof runId !== "string" || !runId.trim() || /[\r\n\0]/.test(runId)) throw new Error("无效的工作流运行 ID。");
  if (goalTest?.status !== "pass" || !evidence?.trim()) throw new Error("缺少通过的整体测试和终验证据。");
  const reported = reportedFiles(tasks);
  if (!reported.length) return { status: "unchanged", reason: "本次验收没有需要提交的文件。" };
  if (baseline.reason) {
    throw new Error("启动时未能建立 Git 基线：" + baseline.reason + " 请先在 Git 工作树中建立基线，再运行交付。");
  }
  const repo = await repository(project);
  if (
    repo.reason ||
    repo.root !== baseline.root ||
    repo.gitDir !== baseline.gitDir ||
    repo.prefix !== baseline.prefix ||
    repo.branch !== baseline.branch
  ) {
    throw new Error("Git 工作树或分支与启动时不同，请恢复原项目和分支后重试。");
  }
  const allowedFiles = new Set(reported.map((path) => (repo.prefix ? repo.prefix + "/" + path : path)));
  const existing = await previousCommit(repo, runId, allowedFiles);
  if (existing) return { status: "committed", commit: existing };
  if (!repo.branch) throw new Error("启动时处于分离 HEAD；请从交付分支重新运行。");
  await assertNoGitOperation(repo.gitDir);
  await verifyFiles();
  const statuses = await status(repo.root);
  const protectedFiles = new Set([...baseline.dirty, ...(await changedSinceBaseline(repo, baseline))].map(pathKey));
  const files = [];
  const clean = [];
  const orphanIndexAdds = [];

  for (const path of reported) {
    const full = repo.prefix ? repo.prefix + "/" + path : path;
    const code = statuses.get(full);
    if (overlapsProtected(full, protectedFiles)) {
      throw new Error("交付文件与启动前已有改动或期间的其他提交重叠，请核对归属：" + path);
    }
    if (!code) {
      clean.push(full);
      continue;
    }
    if (conflictCodes.has(code)) {
      throw new Error("交付文件存在未解决的 Git 冲突（" + code + "），请先处理后恢复 Git 步骤：" + path);
    }
    if (code === "AD") {
      orphanIndexAdds.push(full);
      continue;
    }
    files.push({ path, full, code });
  }
  await checkCleanPaths(repo, clean);

  const temporary = await mkdtemp(join(tmpdir(), "t3-delivery-git-"));
  try {
    if (orphanIndexAdds.length) {
      await git(repo.root, ["rm", "--cached", "--quiet", "--ignore-unmatch", ...(await pathspec(temporary, "orphan", orphanIndexAdds))]);
    }
    if (!files.length) return { status: "unchanged", reason: "已验收的文件没有待提交的 Git 差异。" };

    const candidates = await pathspec(temporary, "candidates", files.map((file) => file.full));
    const plan = await plannedTree(repo, temporary, candidates, files);
    await verifyFiles();
    if (!plan.files.length) return { status: "unchanged", reason: "已验收文件经 Git 转换后没有待提交差异。" };

    const messagePath = join(temporary, "message");
    await writeFile(messagePath, commitMessage(message, plan.files, goalTest, evidence, runId, plan.tree), { mode: 0o600 });
    const all = await pathspec(temporary, "files", plan.files.map((file) => file.full));
    const untrackedFiles = plan.files.filter((file) => file.code === "??").map((file) => file.full);
    if (untrackedFiles.length) {
      await git(repo.root, ["add", "--intent-to-add", ...(await pathspec(temporary, "new", untrackedFiles))]);
    }
    await verifyFiles();
    const current = await repository(project);
    if (current.branch !== repo.branch || current.head !== repo.head) {
      throw new Error("准备提交时 Git 分支或 HEAD 已改变，请核对后恢复 Git 步骤。");
    }
    await git(repo.root, ["commit", "--only", "--cleanup=verbatim", "--file=" + messagePath, ...all]);
    const commit = await previousCommit(await repository(project), runId, allowedFiles, plan.tree);
    if (!commit) throw new Error("Git 已完成提交，但未找到运行标记，请检查提交钩子和当前分支。");
    return { status: "committed", commit };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
