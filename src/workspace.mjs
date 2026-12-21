import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { ensureDirs, jobPaths } from "./store.mjs";

const MAX_HASH_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_STAT_CHARS = 2000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export function resolveCwd(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("cwd must be a non-empty directory path.");
  }
  const resolved = path.resolve(cwd);
  if (!fs.existsSync(resolved)) {
    throw new Error(`cwd does not exist: ${resolved}`);
  }
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`cwd is not a directory: ${resolved}`);
  }
  return resolved;
}

export function getGitRoot(cwd) {
  const res = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) return null;
  const root = (res.stdout || "").trim();
  return root ? path.resolve(root) : null;
}

export function parseGitPorcelainZ(bufferOrStr) {
  const text = typeof bufferOrStr === "string" ? bufferOrStr : bufferOrStr.toString("utf8");
  const entries = new Map();
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const status = rec.slice(0, 2);
    const filePath = rec.slice(3);
    entries.set(filePath, status);
    // Rename or copy entries include an extra NUL-terminated source path.
    if ((status[0] === "R" || status[0] === "C") && i + 1 < parts.length) {
      i++;
    }
  }
  return entries;
}

function fingerprintFile(gitRoot, relPath) {
  const fullPath = path.join(gitRoot, relPath);
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return { exists: false };
  }
  if (stat.isSymbolicLink()) {
    let target = "";
    try {
      target = fs.readlinkSync(fullPath);
    } catch {
      target = "";
    }
    return { exists: true, type: "symlink", target };
  }
  if (!stat.isFile()) {
    return { exists: true, type: stat.isDirectory() ? "dir" : "other", size: stat.size };
  }
  if (stat.size <= MAX_HASH_BYTES) {
    try {
      const buf = fs.readFileSync(fullPath);
      const sha1 = crypto.createHash("sha1").update(buf).digest("hex");
      return { exists: true, type: "file", size: stat.size, sha1 };
    } catch {
      return { exists: true, type: "file", size: stat.size, mtimeMs: stat.mtimeMs };
    }
  }
  return { exists: true, type: "file", size: stat.size, mtimeMs: stat.mtimeMs };
}

function fingerprintsEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.exists === b.exists &&
    a.type === b.type &&
    a.size === b.size &&
    a.sha1 === b.sha1 &&
    a.mtimeMs === b.mtimeMs &&
    a.target === b.target
  );
}

export function captureGitSnapshot(cwd) {
  const gitRoot = getGitRoot(cwd);
  if (!gitRoot) return null;

  const res = spawnSync("git", ["-C", gitRoot, "status", "--porcelain=v1", "-uall", "-z"], {
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) return null;

  const statusMap = parseGitPorcelainZ(res.stdout || "");
  const entries = {};
  for (const [relPath, status] of statusMap.entries()) {
    entries[relPath] = {
      status,
      fp: fingerprintFile(gitRoot, relPath),
    };
  }
  return { gitRoot, entries };
}

export function computeIncrementalDiff(cwd, preSnapshot) {
  if (!preSnapshot || !preSnapshot.gitRoot) {
    return {
      isGitRepo: false,
      changedFiles: [],
      untrackedFiles: [],
      diffStat: "",
    };
  }

  const after = captureGitSnapshot(cwd);
  if (!after) {
    return {
      isGitRepo: true,
      changedFiles: [],
      untrackedFiles: [],
      diffStat: "",
    };
  }

  const gitRoot = after.gitRoot;
  const allPaths = new Set([
    ...Object.keys(preSnapshot.entries || {}),
    ...Object.keys(after.entries || {}),
  ]);

  const changedFiles = [];
  const untrackedFiles = [];
  const trackedChanged = [];

  for (const relPath of [...allPaths].sort()) {
    const beforeEntry = preSnapshot.entries[relPath];
    const afterEntry = after.entries[relPath];

    let changed = false;
    if (!beforeEntry && afterEntry) {
      changed = true;
    } else if (beforeEntry && !afterEntry) {
      changed = true;
    } else if (
      beforeEntry.status !== afterEntry.status ||
      !fingerprintsEqual(beforeEntry.fp, afterEntry.fp)
    ) {
      changed = true;
    }

    if (!changed) continue;
    changedFiles.push(relPath);
    if (afterEntry && afterEntry.status === "??") {
      untrackedFiles.push(relPath);
    } else if (
      (afterEntry && afterEntry.status !== "??") ||
      (beforeEntry && beforeEntry.status !== "??")
    ) {
      trackedChanged.push(relPath);
    }
  }

  let diffStat = "";
  if (trackedChanged.length > 0) {
    const diffRes = spawnSync(
      "git",
      ["-C", gitRoot, "diff", "HEAD", "--stat", "--", ...trackedChanged],
      {
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    if (diffRes.status === 0) {
      diffStat = (diffRes.stdout || "").trim();
    } else {
      const fallbackRes = spawnSync(
        "git",
        ["-C", gitRoot, "diff", "--stat", "--", ...trackedChanged],
        {
          encoding: "utf8",
          maxBuffer: GIT_MAX_BUFFER,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      diffStat = (fallbackRes.stdout || "").trim();
    }
    if (diffStat.length > MAX_DIFF_STAT_CHARS) {
      diffStat = `${diffStat.slice(0, MAX_DIFF_STAT_CHARS)}\n...(diff stat truncated)`;
    }
  }

  return {
    isGitRepo: true,
    changedFiles,
    untrackedFiles,
    diffStat,
  };
}

export function createWorktree(cwd, jobId) {
  const gitRoot = getGitRoot(cwd);
  if (!gitRoot) {
    throw new Error("use_worktree requires cwd to be inside a git repository.");
  }
  ensureDirs();
  const { worktree: wtPath } = jobPaths(jobId);
  const res = spawnSync("git", ["-C", gitRoot, "worktree", "add", "--detach", wtPath, "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(`Failed to create git worktree: ${errText || `exit ${res.status}`}`);
  }
  const relSubdir = path.relative(gitRoot, cwd);
  const candidateCwd =
    relSubdir && !relSubdir.startsWith("..") ? path.join(wtPath, relSubdir) : wtPath;
  const worktreeCwd = fs.existsSync(candidateCwd) ? candidateCwd : wtPath;
  return { gitRoot, worktreePath: wtPath, worktreeCwd };
}

export function removeWorktree(gitRoot, worktreePath) {
  if (!gitRoot || !worktreePath) return;
  try {
    spawnSync("git", ["-C", gitRoot, "worktree", "remove", "--force", worktreePath], {
      windowsHide: true,
      stdio: "ignore",
    });
  } catch {
    // Best-effort rollback cleanup.
  }
}
