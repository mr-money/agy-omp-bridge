import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  saveJob,
  loadJob,
  listJobs,
  findActiveJobForSession,
  findActiveExecuteJobForCwd,
  cleanupOldJobs,
  jobPaths,
  getJobsDir,
  getWorktreesDir,
} from "../src/store.mjs";
import {
  parseGitPorcelainZ,
  captureGitSnapshot,
  computeIncrementalDiff,
} from "../src/workspace.mjs";
import { startOmpJob } from "../src/omp-runner.mjs";

function withTempBridgeHome(fn) {
  const prev = process.env.OMP_BRIDGE_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bridge-test-"));
  process.env.OMP_BRIDGE_HOME = dir;
  try {
    return fn(dir);
  } finally {
    if (prev === undefined) delete process.env.OMP_BRIDGE_HOME;
    else process.env.OMP_BRIDGE_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("store persists jobs atomically, reconciles dead PIDs, and enforces lookup filters", () => {
  withTempBridgeHome(() => {
    const job1 = {
      jobId: "job_live_1",
      sessionId: "sess-1",
      mode: "execute",
      cwd: path.resolve(os.tmpdir()),
      useWorktree: false,
      status: "running",
      phase: "thinking",
      pid: process.pid,
      startedAt: "2026-01-01T00:00:01.000Z",
    };
    const job2 = {
      jobId: "job_dead_2",
      sessionId: "sess-2",
      mode: "discuss",
      cwd: path.resolve(os.tmpdir()),
      useWorktree: false,
      status: "running",
      phase: "thinking",
      pid: 99999999,
      startedAt: "2026-01-01T00:00:02.000Z",
    };

    saveJob(job1);
    saveJob(job2);

    const loaded1 = loadJob("job_live_1");
    assert.equal(loaded1.status, "running");

    const loaded2 = loadJob("job_dead_2");
    assert.equal(loaded2.status, "error");
    assert.equal(loaded2.interrupted, true);

    assert.equal(findActiveJobForSession("sess-1")?.jobId, "job_live_1");
    assert.equal(findActiveJobForSession("sess-2"), null);
    assert.equal(
      findActiveExecuteJobForCwd(path.resolve(os.tmpdir()), null)?.jobId,
      "job_live_1"
    );

    const all = listJobs({ limit: 10 });
    assert.equal(all.length, 2);

    const bySess = listJobs({ sessionId: "sess-1", limit: Infinity });
    assert.deepEqual(bySess.map((j) => j.jobId), ["job_live_1"]);
  });
});

test("parseGitPorcelainZ handles untracked, modified, and renamed paths", () => {
  const raw = "?? new file.txt\0 M src/a.js\0R  src/new.js\0src/old.js\0";
  const map = parseGitPorcelainZ(raw);
  assert.equal(map.get("new file.txt"), "??");
  assert.equal(map.get("src/a.js"), " M");
  assert.equal(map.get("src/new.js"), "R ");
  assert.equal(map.has("src/old.js"), false);
});

test("computeIncrementalDiff excludes pre-existing dirty files unless modified again", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "omp-git-test-"));
  try {
    const git = (...args) =>
      spawnSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        windowsHide: true,
      });

    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test User");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "line1\n", "utf8");
    git("add", "tracked.txt");
    git("commit", "-m", "init");

    // Pre-existing dirty files before snapshot.
    fs.writeFileSync(path.join(repo, "preexisting.txt"), "untouched\n", "utf8");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "line1\npre-dirty\n", "utf8");

    const pre = captureGitSnapshot(repo);
    assert.ok(pre);

    // Worker creates a new file and leaves pre-existing files untouched.
    fs.writeFileSync(path.join(repo, "created.txt"), "hello\n", "utf8");

    const diff = computeIncrementalDiff(repo, pre);
    assert.equal(diff.isGitRepo, true);
    assert.deepEqual(diff.changedFiles, ["created.txt"]);
    assert.deepEqual(diff.untrackedFiles, ["created.txt"]);
    assert.equal(diff.changedFiles.includes("preexisting.txt"), false);
    assert.equal(diff.changedFiles.includes("tracked.txt"), false);

    // Now modify the pre-existing tracked file and verify it IS detected.
    fs.writeFileSync(path.join(repo, "tracked.txt"), "line1\npre-dirty\nworker-edit\n", "utf8");
    const diff2 = computeIncrementalDiff(repo, pre);
    assert.deepEqual(diff2.changedFiles, ["created.txt", "tracked.txt"]);
    assert.match(diff2.diffStat, /tracked\.txt/);
    // Deleting a pre-existing untracked file should still be reported in changedFiles without crashing git diff.
    fs.unlinkSync(path.join(repo, "preexisting.txt"));
    const diff3 = computeIncrementalDiff(repo, pre);
    assert.equal(diff3.changedFiles.includes("preexisting.txt"), true);
    assert.equal(diff3.untrackedFiles.includes("preexisting.txt"), false);
    assert.match(diff3.diffStat, /tracked\.txt/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("startOmpJob rejects resuming a discuss session in execute mode", () => {
  withTempBridgeHome(() => {
    saveJob({
      jobId: "job_discuss_done",
      sessionId: "sess-discuss-only",
      mode: "discuss",
      cwd: path.resolve(os.tmpdir()),
      useWorktree: false,
      status: "done",
      phase: "done",
      pid: null,
      startedAt: "2026-01-01T00:00:03.000Z",
    });

    assert.throws(
      () =>
        startOmpJob({
          mode: "execute",
          cwd: path.resolve(os.tmpdir()),
          sessionId: "sess-discuss-only",
          message: "Try switching modes",
        }),
      (err) => err?.code === "session_mode_mismatch" && /discuss -> execute/.test(err.message)
    );
  });
});

test("startOmpJob validates session_id, max_time, and worktree resume boundaries", () => {
  withTempBridgeHome(() => {
    const cwd = path.resolve(os.tmpdir());

    assert.throws(
      () => startOmpJob({ mode: "discuss", cwd, sessionId: "--flag-inject", message: "hi" }),
      /Invalid session_id/
    );
    assert.throws(
      () => startOmpJob({ mode: "discuss", cwd, maxTime: "10m;rm", message: "hi" }),
      /Invalid max_time/
    );

    saveJob({
      jobId: "job_wt_gone",
      sessionId: "sess-wt-gone",
      mode: "execute",
      cwd,
      effectiveCwd: path.join(cwd, "does-not-exist-worktree-xyz"),
      useWorktree: true,
      status: "done",
      phase: "done",
      pid: null,
      startedAt: "2026-01-01T00:00:04.000Z",
    });
    assert.throws(
      () => startOmpJob({ mode: "execute", cwd, sessionId: "sess-wt-gone", message: "resume" }),
      (err) => err?.code === "worktree_missing"
    );

    saveJob({
      jobId: "job_inplace",
      sessionId: "sess-inplace",
      mode: "execute",
      cwd,
      effectiveCwd: cwd,
      useWorktree: false,
      status: "done",
      phase: "done",
      pid: null,
      startedAt: "2026-01-01T00:00:05.000Z",
    });
    assert.throws(
      () =>
        startOmpJob({
          mode: "execute",
          cwd,
          sessionId: "sess-inplace",
          useWorktree: true,
          message: "switch to worktree",
        }),
      (err) => err?.code === "worktree_mode_mismatch"
    );
  });
});

test("cleanupOldJobs prunes expired/excess jobs, keeps running and referenced worktrees, and removes orphans", () => {
  withTempBridgeHome(() => {
    const nowMs = Date.parse("2026-12-20T00:00:00.000Z");
    const dayMs = 86_400_000;
    const oldIso = new Date(nowMs - 20 * dayMs).toISOString();
    const midIso = new Date(nowMs - 5 * dayMs).toISOString();
    const newIso = new Date(nowMs - 1 * dayMs).toISOString();
    const wtDir = getWorktreesDir();
    const jobsDir = getJobsDir();
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(jobsDir, { recursive: true });

    const writeArtifacts = (jobId) => {
      const p = jobPaths(jobId);
      fs.writeFileSync(p.log, "log\n", "utf8");
      fs.writeFileSync(p.prompt, "prompt\n", "utf8");
      return p;
    };

    // Expired job with its own unreferenced worktree.
    const oldPaths = writeArtifacts("job_old_wt");
    fs.mkdirSync(oldPaths.worktree, { recursive: true });
    saveJob({
      jobId: "job_old_wt",
      sessionId: "s-old",
      mode: "execute",
      cwd: os.tmpdir(),
      gitRoot: os.tmpdir(),
      worktreePath: oldPaths.worktree,
      useWorktree: true,
      status: "done",
      startedAt: oldIso,
      endedAt: oldIso,
    });

    // Second expired job referencing the same worktree (must not double-remove/double-count).
    writeArtifacts("job_old_wt_dup");
    saveJob({
      jobId: "job_old_wt_dup",
      sessionId: "s-old",
      mode: "execute",
      cwd: os.tmpdir(),
      gitRoot: os.tmpdir(),
      worktreePath: oldPaths.worktree,
      useWorktree: true,
      status: "done",
      startedAt: oldIso,
      endedAt: oldIso,
    });

    // Expired job referencing a worktree that no longer exists (must not invoke callback or count).
    writeArtifacts("job_old_wt_missing");
    saveJob({
      jobId: "job_old_wt_missing",
      sessionId: "s-old-missing",
      mode: "execute",
      cwd: os.tmpdir(),
      gitRoot: os.tmpdir(),
      worktreePath: path.join(wtDir, "already_gone_wt"),
      useWorktree: true,
      status: "done",
      startedAt: oldIso,
      endedAt: oldIso,
    });

    // Expired job sharing a worktree that a newer kept job still references.
    const sharedWt = path.join(wtDir, "shared_wt");
    fs.mkdirSync(sharedWt, { recursive: true });
    writeArtifacts("job_old_shared");
    saveJob({
      jobId: "job_old_shared",
      sessionId: "s-shared",
      mode: "execute",
      cwd: os.tmpdir(),
      gitRoot: os.tmpdir(),
      worktreePath: sharedWt,
      useWorktree: true,
      status: "done",
      startedAt: oldIso,
      endedAt: oldIso,
    });

    // Kept recent job referencing sharedWt.
    const newPaths = writeArtifacts("job_new_shared");
    saveJob({
      jobId: "job_new_shared",
      sessionId: "s-shared",
      mode: "execute",
      cwd: os.tmpdir(),
      gitRoot: os.tmpdir(),
      worktreePath: sharedWt,
      useWorktree: true,
      status: "done",
      startedAt: newIso,
      endedAt: newIso,
    });

    // Another recent job that should be pruned by maxJobs=2 (running + job_new_shared fill cap).
    const midPaths = writeArtifacts("job_mid_cap");
    saveJob({
      jobId: "job_mid_cap",
      sessionId: "s-mid",
      mode: "discuss",
      cwd: os.tmpdir(),
      status: "done",
      startedAt: midIso,
      endedAt: midIso,
    });

    // Running job with old timestamp must NEVER be removed.
    const runPaths = writeArtifacts("job_running_old");
    saveJob({
      jobId: "job_running_old",
      sessionId: "s-run",
      mode: "discuss",
      cwd: os.tmpdir(),
      status: "running",
      pid: process.pid,
      startedAt: oldIso,
    });

    // Stale orphan worktree directory.
    const orphanWt = path.join(wtDir, "orphan_wt");
    fs.mkdirSync(orphanWt, { recursive: true });
    const oldDate = new Date(nowMs - 20 * dayMs);
    fs.utimesSync(orphanWt, oldDate, oldDate);

    // Stale .tmp file.
    const staleTmp = path.join(jobsDir, "leftover.json.123.tmp");
    fs.writeFileSync(staleTmp, "{}", "utf8");
    const tmpOldDate = new Date(nowMs - 2 * 60 * 60 * 1000);
    fs.utimesSync(staleTmp, tmpOldDate, tmpOldDate);

    const removedCallbacks = [];
    const res = cleanupOldJobs({
      maxJobs: 2,
      maxAgeDays: 14,
      nowMs,
      removeWorktreeFn: (_gitRoot, wtPath) => removedCallbacks.push(wtPath),
    });

    assert.equal(res.removedJobs, 5);
    assert.equal(res.removedWorktrees, 2);
    assert.deepEqual(removedCallbacks, [oldPaths.worktree]);

    assert.equal(fs.existsSync(oldPaths.json), false);
    assert.equal(fs.existsSync(oldPaths.log), false);
    assert.equal(fs.existsSync(oldPaths.prompt), false);
    assert.equal(fs.existsSync(oldPaths.worktree), false);
    assert.equal(fs.existsSync(midPaths.json), false);
    assert.equal(fs.existsSync(orphanWt), false);
    assert.equal(fs.existsSync(staleTmp), false);

    assert.equal(fs.existsSync(newPaths.json), true);
    assert.equal(fs.existsSync(sharedWt), true);
    assert.equal(fs.existsSync(runPaths.json), true);
  });
});
