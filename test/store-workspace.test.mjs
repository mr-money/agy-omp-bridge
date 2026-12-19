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
