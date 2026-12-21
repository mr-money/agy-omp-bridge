import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export function getBridgeHome() {
  return process.env.OMP_BRIDGE_HOME
    ? path.resolve(process.env.OMP_BRIDGE_HOME)
    : path.join(os.homedir(), ".omp", "mcp-bridge");
}

export function getJobsDir() {
  return path.join(getBridgeHome(), "jobs");
}

export function getWorktreesDir() {
  return path.join(getBridgeHome(), "worktrees");
}

export function ensureDirs() {
  fs.mkdirSync(getJobsDir(), { recursive: true });
  fs.mkdirSync(getWorktreesDir(), { recursive: true });
}

export function sanitizeJobId(jobId) {
  if (typeof jobId !== "string" || !/^[a-zA-Z0-9_-]{4,80}$/.test(jobId)) {
    throw new Error(`Invalid job_id: ${String(jobId)}`);
  }
  return jobId;
}

export function jobPaths(jobId) {
  const safeId = sanitizeJobId(jobId);
  const jobsDir = getJobsDir();
  return {
    json: path.join(jobsDir, `${safeId}.json`),
    log: path.join(jobsDir, `${safeId}.log`),
    prompt: path.join(jobsDir, `${safeId}.prompt.md`),
    worktree: path.join(getWorktreesDir(), safeId),
  };
}

export function normalizePathKey(p) {
  if (!p) return "";
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function saveJob(job) {
  ensureDirs();
  const { json } = jobPaths(job.jobId);
  const tmpPath = `${json}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(job, null, 2), "utf8");
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, json);
      return job;
    } catch (err) {
      const retryable = err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES";
      if (retryable && attempt < maxAttempts) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt);
        continue;
      }
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      throw err;
    }
  }
  return job;
}

export function reconcileJob(job, isManagedRunning = () => false) {
  if (!job || job.status !== "running") return job;
  if (isManagedRunning(job.jobId)) return job;
  if (isPidAlive(job.pid)) return job;

  const updated = {
    ...job,
    status: "error",
    phase: "exited",
    endedAt: new Date().toISOString(),
    error: job.error || "Worker process exited unexpectedly before updating job state.",
    interrupted: true,
  };
  try {
    saveJob(updated);
  } catch {
    // Best-effort reconciliation; still return updated state.
  }
  return updated;
}

export function loadJob(jobId, isManagedRunning = () => false) {
  const { json } = jobPaths(jobId);
  if (!fs.existsSync(json)) return null;
  const raw = fs.readFileSync(json, "utf8");
  const job = JSON.parse(raw);
  return reconcileJob(job, isManagedRunning);
}

export function listJobs({ cwd, sessionId, limit = 20 } = {}, isManagedRunning = () => false) {
  ensureDirs();
  const jobsDir = getJobsDir();
  const cwdKey = cwd ? normalizePathKey(cwd) : null;
  const files = fs.readdirSync(jobsDir).filter((f) => f.endsWith(".json"));
  const jobs = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(jobsDir, file), "utf8");
      const job = reconcileJob(JSON.parse(raw), isManagedRunning);
      if (sessionId && job.sessionId !== sessionId) continue;
      if (cwdKey) {
        const matchCwd = normalizePathKey(job.cwd) === cwdKey;
        const matchRoot = job.gitRoot && normalizePathKey(job.gitRoot) === cwdKey;
        if (!matchCwd && !matchRoot) continue;
      }
      jobs.push(job);
    } catch {
      // Skip malformed job files.
    }
  }
  jobs.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
  if (limit === Infinity || limit === 0) return jobs;
  const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 500) : 20;
  return jobs.slice(0, cap);
}

function listRunningJobs(isManagedRunning = () => false) {
  ensureDirs();
  const jobsDir = getJobsDir();
  const files = fs.readdirSync(jobsDir).filter((f) => f.endsWith(".json"));
  const running = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(jobsDir, file), "utf8");
      if (!raw.includes('"running"')) continue;
      const job = reconcileJob(JSON.parse(raw), isManagedRunning);
      if (job.status === "running") {
        running.push(job);
      }
    } catch {
      // Skip malformed job files.
    }
  }
  return running;
}

export function findActiveJobForSession(sessionId, isManagedRunning = () => false) {
  if (!sessionId) return null;
  const running = listRunningJobs(isManagedRunning);
  return running.find((j) => j.sessionId === sessionId) || null;
}

export function findActiveExecuteJobForCwd(cwd, gitRoot, isManagedRunning = () => false) {
  const cwdKey = normalizePathKey(cwd);
  const rootKey = gitRoot ? normalizePathKey(gitRoot) : null;
  const running = listRunningJobs(isManagedRunning);
  return (
    running.find((j) => {
      if (j.mode !== "execute" || j.useWorktree) return false;
      const jCwdKey = normalizePathKey(j.cwd);
      const jRootKey = j.gitRoot ? normalizePathKey(j.gitRoot) : null;
      if (jCwdKey === cwdKey) return true;
      if (rootKey && jRootKey && rootKey === jRootKey) return true;
      return false;
    }) || null
  );
}

export function findLastJobForSession(sessionId, isManagedRunning = () => false) {
  if (!sessionId) return null;
  const jobs = listJobs({ sessionId, limit: Infinity }, isManagedRunning);
  return jobs[0] || null;
}

const DEFAULT_MAX_JOBS = 200;
const DEFAULT_RETENTION_DAYS = 14;
const STALE_TMP_AGE_MS = 60 * 60 * 1000;
const DAY_MS = 86_400_000;

function parseNonNegInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function isInsideDir(parentDir, targetPath) {
  if (!parentDir || !targetPath) return false;
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function jobTimestampMs(job) {
  const raw = job.endedAt || job.lastActivityAt || job.startedAt;
  if (!raw) return NaN;
  return Date.parse(raw);
}

export function cleanupOldJobs({
  maxJobs,
  maxAgeDays,
  nowMs = Date.now(),
  isManagedRunning = () => false,
  removeWorktreeFn,
} = {}) {
  ensureDirs();
  const effectiveMaxJobs = parseNonNegInt(
    maxJobs !== undefined ? maxJobs : process.env.OMP_BRIDGE_MAX_JOBS,
    DEFAULT_MAX_JOBS
  );
  const effectiveMaxAgeDays = parseNonNegInt(
    maxAgeDays !== undefined ? maxAgeDays : process.env.OMP_BRIDGE_RETENTION_DAYS,
    DEFAULT_RETENTION_DAYS
  );

  const jobsDir = getJobsDir();
  const worktreesDir = getWorktreesDir();
  const entries = fs.readdirSync(jobsDir);

  for (const name of entries) {
    if (!name.endsWith(".tmp")) continue;
    const tmpPath = path.join(jobsDir, name);
    try {
      const stat = fs.statSync(tmpPath);
      if (nowMs - stat.mtimeMs > STALE_TMP_AGE_MS) {
        fs.rmSync(tmpPath, { force: true });
      }
    } catch {
      // Best effort.
    }
  }

  const running = [];
  const finished = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const filePath = path.join(jobsDir, name);
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const job = reconcileJob(JSON.parse(raw), isManagedRunning);
      if (job.status === "running") {
        running.push(job);
      } else {
        finished.push(job);
      }
    } catch {
      // Skip malformed job files.
    }
  }

  finished.sort((a, b) => {
    const ta = a.endedAt || a.lastActivityAt || a.startedAt || "";
    const tb = b.endedAt || b.lastActivityAt || b.startedAt || "";
    return tb.localeCompare(ta);
  });

  const kept = [...running];
  const toDelete = [];
  const maxAgeMs = effectiveMaxAgeDays > 0 ? effectiveMaxAgeDays * DAY_MS : 0;

  for (const job of finished) {
    const ts = jobTimestampMs(job);
    const expired = maxAgeMs > 0 && Number.isFinite(ts) && nowMs - ts > maxAgeMs;
    const overLimit = effectiveMaxJobs > 0 && kept.length >= effectiveMaxJobs;
    if (expired || overLimit) {
      toDelete.push(job);
    } else {
      kept.push(job);
    }
  }

  const retainedWorktrees = new Set();
  for (const job of kept) {
    if (job.worktreePath) {
      retainedWorktrees.add(normalizePathKey(job.worktreePath));
    }
  }

  let removedJobs = 0;
  let removedWorktrees = 0;
  const processedWorktrees = new Set();

  for (const job of toDelete) {
    let paths;
    try {
      paths = jobPaths(job.jobId);
    } catch {
      continue;
    }
    for (const f of [paths.json, paths.log, paths.prompt]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        // Best effort.
      }
    }
    removedJobs += 1;

    if (job.worktreePath && isInsideDir(worktreesDir, job.worktreePath)) {
      const wtKey = normalizePathKey(job.worktreePath);
      if (!retainedWorktrees.has(wtKey) && !processedWorktrees.has(wtKey)) {
        processedWorktrees.add(wtKey);
        if (!fs.existsSync(job.worktreePath)) continue;
        try {
          removeWorktreeFn?.(job.gitRoot, job.worktreePath);
        } catch {
          // Best effort.
        }
        try {
          if (fs.existsSync(job.worktreePath)) {
            fs.rmSync(job.worktreePath, { recursive: true, force: true });
          }
          if (!fs.existsSync(job.worktreePath)) {
            removedWorktrees += 1;
          }
        } catch {
          // Best effort.
        }
      }
    }
  }

  if (maxAgeMs > 0) {
    let wtEntries = [];
    try {
      wtEntries = fs.readdirSync(worktreesDir, { withFileTypes: true });
    } catch {
      wtEntries = [];
    }
    for (const ent of wtEntries) {
      if (!ent.isDirectory()) continue;
      const wtPath = path.join(worktreesDir, ent.name);
      if (retainedWorktrees.has(normalizePathKey(wtPath))) continue;
      try {
        const stat = fs.statSync(wtPath);
        if (nowMs - stat.mtimeMs > maxAgeMs) {
          fs.rmSync(wtPath, { recursive: true, force: true });
          removedWorktrees += 1;
        }
      } catch {
        // Best effort.
      }
    }
  }

  return { removedJobs, removedWorktrees };
}
