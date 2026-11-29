import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export function validateDeliveryPath(task, rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("交付文件路径无效：" + JSON.stringify(rawPath));
  }
  const path = rawPath.trim().replace(/^(?:\.\/)+/, "").normalize("NFC");
  if (
    !path ||
    isAbsolute(path) ||
    /^[a-z]:/i.test(path) ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
  ) {
    throw new Error("交付文件路径无效：" + JSON.stringify(rawPath));
  }
  const withinScope = task.paths.some((rawScope) => {
    const scope = rawScope.normalize("NFC");
    return scope === "." || scope === path || path.startsWith(scope + "/");
  });
  if (!withinScope) {
    throw new Error(task.id + " 的交付文件超出声明的 paths，请核对路径及大小写：" + path);
  }
  return path;
}

function deliveryPaths(tasks) {
  const paths = new Set();
  for (const { task, status, report } of tasks) {
    if (status !== "approved") continue;
    if (!Array.isArray(report?.changedFiles)) throw new Error(task.id + " 缺少已验收文件清单 changedFiles。");
    for (const path of report.changedFiles) paths.add(validateDeliveryPath(task, path));
  }
  return [...paths].sort();
}

async function snapshotFile(root, path) {
  const missing = { path, type: "missing" };
  const parts = path.split("/");
  const filename = parts.pop();
  let parent = root;
  for (const part of parts) {
    parent = join(parent, part);
    const info = await statIfPresent(parent);
    if (!info) return missing;
    if (info.isSymbolicLink()) throw new Error("请用 Git 工作树中的实际路径列出文件，父目录是符号链接：" + path);
    if (!info.isDirectory()) return missing;
  }

  const absolute = join(parent, filename);
  const info = await statIfPresent(absolute);
  if (!info) return missing;
  const hash = createHash("sha256");
  if (info.isSymbolicLink()) {
    hash.update(await readlink(absolute, { encoding: "buffer" }));
    return { path, type: "symlink", sha256: hash.digest("hex") };
  }
  if (!info.isFile()) throw new Error("交付清单需逐个列出普通文件或符号链接：" + path);
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("文件类型已改变：" + path);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await file.stat({ bigint: true });
    // Compare mtimeNs, size, inode and execute bits rather than ctimeNs so macOS Spotlight xattr scans do not cause false positives.
    if (
      before.mtimeNs !== after.mtimeNs ||
      before.size !== after.size ||
      before.ino !== after.ino ||
      (before.mode & 0o111n) !== (after.mode & 0o111n)
    ) {
      throw new Error("读取期间文件内容已改变：" + path);
    }
    return { path, type: "file", sha256: hash.digest("hex"), executeBits: Number(after.mode & 0o111n) };
  } finally {
    await file.close();
  }
}

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

export async function captureDeliveryFiles({ project, tasks }) {
  if (!isAbsolute(project)) throw new Error("项目必须使用已注册目录的绝对路径。");
  const paths = deliveryPaths(tasks);
  const files = [];
  if (paths.length) {
    const root = await realpath(project);
    for (const path of paths) files.push(await snapshotFile(root, path));
  }
  return files;
}

export async function verifyDeliveryFiles({ project, tasks, expected }) {
  const instruction = "请恢复已验收内容，或对变更重新测试和验收。";
  let current;
  try {
    current = await captureDeliveryFiles({ project, tasks });
  } catch (error) {
    throw new Error("无法复核交付文件。" + instruction + " " + error.message, { cause: error });
  }
  const previous = new Map(expected.map((entry) => [entry.path, entry]));
  const changed = [];
  for (const entry of current) {
    const before = previous.get(entry.path);
    if (before?.type !== entry.type || before.sha256 !== entry.sha256 || before.executeBits !== entry.executeBits) {
      changed.push(entry.path);
    }
    previous.delete(entry.path);
  }
  changed.push(...previous.keys());
  if (changed.length) throw new Error("交付文件与验收快照不一致：" + changed.sort().join("、") + "。" + instruction);
}
