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

export function findActiveJobForSession(sessionId, isManagedRunning = () => false) {
  if (!sessionId) return null;
  const jobs = listJobs({ sessionId, limit: Infinity }, isManagedRunning);
  return jobs.find((j) => j.status === "running") || null;
}

export function findActiveExecuteJobForCwd(cwd, gitRoot, isManagedRunning = () => false) {
  const cwdKey = normalizePathKey(cwd);
  const rootKey = gitRoot ? normalizePathKey(gitRoot) : null;
  const jobs = listJobs({ limit: Infinity }, isManagedRunning);
  return (
    jobs.find((j) => {
      if (j.status !== "running" || j.mode !== "execute" || j.useWorktree) return false;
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
