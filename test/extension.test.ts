/**
 * Regression tests that drive the extension itself (not just the src/ helpers)
 * through a minimal mock of the pi ExtensionAPI. They pin two bugs:
 *
 *  1. Polling a still-running job with shell_status must not set delivered=true,
 *     which would permanently cancel the promised auto-delivery.
 *  3. A timeout the caller passed must still fire after a command auto-moves to
 *     the background — the kill the model expects may not be silently dropped.
 *
 * Both spawn a real, short-lived shell command, so they use the same portable
 * pipe→file spawn path the extension does (no numeric-fd stdio; Windows-safe).
 * Every spawned command is torn down before the test returns so the test runner
 * never blocks on a lingering child.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import shellBackground from "../extensions/shell-background.ts";
import { DELIVERY_TYPE } from "../src/pending.ts";

// Isolate from the developer's own settings: the extension reads
// <agentDir>/shell-background.json, which would otherwise leak into every test
// (e.g. a global deliverResults:false silences the delivery assertions).
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "sbg-agentdir-"));

type AnyTool = { name: string; execute: (...a: any[]) => Promise<any> };
type AnyHandler = (event: any, ctx: any) => any;

interface Harness {
  pi: ExtensionAPI;
  tools: Map<string, AnyTool>;
  handlers: Map<string, AnyHandler>;
  sent: any[];
}

function harness(): Harness {
  const tools = new Map<string, AnyTool>();
  const handlers = new Map<string, AnyHandler>();
  const sent: any[] = [];
  const pi = {
    registerTool: (tool: AnyTool) => tools.set(tool.name, tool),
    registerCommand: () => {},
    on: (event: string, handler: AnyHandler) => handlers.set(event, handler),
    sendMessage: (msg: unknown) => sent.push(msg),
  };
  return { pi: pi as unknown as ExtensionAPI, tools, handlers, sent };
}

function makeCtx(cwd: string, hasUI: boolean, sessionId?: string): ExtensionContext {
  return {
    cwd,
    hasUI,
    // The registry keys off the session id (stable across /reload); the unit
    // tests supply one so a session survives a simulated reload the way it does
    // in a real host, where PI_SESSION_ID is never on the host's own env.
    sessionManager: sessionId
      ? { getSessionId: () => sessionId, getSessionFile: () => undefined }
      : undefined,
    model: undefined,
    ui: {
      setWidget: () => {},
      notify: () => {},
      theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
    },
  } as unknown as ExtensionContext;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Remove a dir, retrying on Windows EBUSY: a just-killed child still briefly
 * locks its own cwd / log file, so the first rm can race the taskkill.
 */
async function rmDir(p: string): Promise<void> {
  for (let i = 0; i < 25; i++) {
    try {
      rmSync(p, { recursive: true, force: true });
      return;
    } catch {
      await sleep(200);
    }
  }
}

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await pred()) return;
    if (Date.now() >= deadline) throw new Error("waitFor: condition not met in time");
    await sleep(25);
  }
}

/** Record only child-process unrefs, so lifecycle tests can identify the shell pid. */
function trackChildUnrefs(): { pids: number[]; restore: () => void } {
  const pids: number[] = [];
  const original = ChildProcess.prototype.unref;
  ChildProcess.prototype.unref = function () {
    if (this.pid !== undefined) pids.push(this.pid);
    return original.call(this);
  };
  return { pids, restore: () => (ChildProcess.prototype.unref = original) };
}

function sidecarPid(regDir: string, jobId: string): number {
  const job = JSON.parse(readFileSync(join(regDir, `${jobId}.json`), "utf8")) as { pid?: number };
  assert.equal(typeof job.pid, "number", `${jobId} has a child pid`);
  return job.pid!;
}

test("foreground shell children stay referenced; explicit and permitted auto-background unref them", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-ref-lifecycle-"));
  const { id: sid, regDir } = uniqueSession();
  const previousMs = process.env.PIFY_SHELL_BG_MS;
  process.env.PIFY_SHELL_BG_MS = "200";
  const h = harness();
  const headless = makeCtx(cwd, false, sid);
  const interactive = makeCtx(cwd, true, sid);
  const tracked = trackChildUnrefs();
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, headless);
    const bash = h.tools.get("bash")!;

    // Headless runs cannot auto-background, so the shell must remain referenced
    // while runBash awaits the actual process result.
    const foreground = await bash.execute("fg", { command: "sleep 1" }, undefined, undefined, headless);
    const foregroundId = String(foreground.details.id);
    assert.equal(foreground.details.background, false);
    assert.equal(foreground.details.status, "done");
    assert.equal(tracked.pids.includes(sidecarPid(regDir, foregroundId)), false, "foreground child was not unref'ed");

    const explicit = await bash.execute("bg", { command: "sleep 3", background: true }, undefined, undefined, interactive);
    const explicitId = String(explicit.details.id);
    assert.equal(explicit.details.background, true);
    assert.ok(tracked.pids.includes(sidecarPid(regDir, explicitId)), "explicit background child was unref'ed");

    const automatic = await bash.execute("auto", { command: "sleep 3" }, undefined, undefined, interactive);
    const automaticId = String(automatic.details.id);
    assert.equal(automatic.details.background, true);
    assert.equal(automatic.details.auto, true);
    assert.ok(tracked.pids.includes(sidecarPid(regDir, automaticId)), "permitted auto-background child was unref'ed");
  } finally {
    tracked.restore();
    await teardown(h, headless);
    await rmDir(cwd);
    await rmDir(regDir);
    if (previousMs === undefined) delete process.env.PIFY_SHELL_BG_MS;
    else process.env.PIFY_SHELL_BG_MS = previousMs;
  }
});

test("aborting a foreground command kills the still-referenced child", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-ref-abort-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  const tracked = trackChildUnrefs();
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const controller = new AbortController();
    const pending = h.tools.get("bash")!.execute("cancel", { command: "sleep 30" }, controller.signal, undefined, ctx);
    await waitFor(() => existsSync(join(regDir, "bg-1.json")), 3000);
    const pid = sidecarPid(regDir, "bg-1");
    assert.equal(tracked.pids.includes(pid), false, "foreground child is still referenced before abort");

    controller.abort();
    const result = await pending;
    assert.equal(result.details.status, "killed");
    assert.equal(tracked.pids.includes(pid), false, "aborting did not unref the foreground child");
  } finally {
    tracked.restore();
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

/** A unique, filesystem-safe session id so each test gets its own registry dir. */
function uniqueSession(): { id: string; regDir: string } {
  const id = `sbgtest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return { id, regDir: join(tmpdir(), "pify-shell-bg", id) };
}

/**
 * Kill every still-running job and wait until nothing runs, so no child process
 * outlives the test and blocks the runner from exiting.
 */
async function teardown(h: Harness, ctx: ExtensionContext): Promise<void> {
  const shutdown = h.handlers.get("session_shutdown");
  if (shutdown) await shutdown({ type: "session_shutdown", reason: "quit" }, ctx);
  const status = h.tools.get("shell_status");
  if (!status) return;
  await waitFor(async () => {
    const list = await status.execute("teardown", {});
    return /^0 running/.test(String(list.content[0].text));
  }, 8000).catch(() => {});
}

test("polling a running job does not cancel its auto-delivery (bug #1)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-ext1-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);

    const bash = h.tools.get("bash")!;
    const shellStatus = h.tools.get("shell_status")!;

    // Launch a background command that takes ~2s to finish.
    const started = await bash.execute("t1", { command: "sleep 2", background: true }, undefined, undefined, ctx);
    const jobId = started.details.id as string;
    assert.ok(jobId, "the launch returned a job id");

    // Poll it while it is still running — this must NOT mark it delivered.
    const polled = await shellStatus.execute("t2", { id: jobId });
    assert.equal(polled.details.status, "running", "job is still running when polled");
    assert.equal(h.sent.length, 0, "nothing delivered while still running");

    // Delivery must still fire when it finishes, because the poll did not cancel
    // it. (Before the fix, the poll set delivered=true and this never arrives, so
    // this waitFor times out and the test fails.)
    await waitFor(() => h.sent.length > 0, 6000);
    assert.equal(h.sent.length, 1, "the finished job was auto-delivered exactly once");
    assert.equal(h.sent[0].customType, DELIVERY_TYPE);
    assert.equal(h.sent[0].details.id, jobId);
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("deliverResults: false finishes the job without pushing a message into the conversation", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-ext-nodeliver-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "shell-background.json"), JSON.stringify({ deliverResults: false }));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")!;
    const shellStatus = h.tools.get("shell_status")!;

    const started = await bash.execute("t1", { command: "echo done", background: true }, undefined, undefined, ctx);
    const jobId = started.details.id as string;

    // The job still finishes and shell_status still collects it...
    await waitFor(async () => (await shellStatus.execute("t2", { id: jobId })).details.status === "done", 6000);
    // ...but nothing was pushed into the conversation.
    await sleep(300);
    assert.equal(h.sent.length, 0, "no delivery message when deliverResults is false");
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("maxBackground: an explicit background request over the cap is refused, not the command", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-cap1-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "shell-background.json"), JSON.stringify({ maxBackground: 1 }));
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")!;

    const first = await bash.execute("t1", { command: "sleep 2", background: true }, undefined, undefined, ctx);
    assert.ok(first.details.id, "the first background job starts");

    const second = await bash.execute("t2", { command: "sleep 2", background: true }, undefined, undefined, ctx);
    assert.equal(second.isError, true, "the second background request is refused");
    assert.match(String(second.content[0].text), /maxBackground = 1/);
    assert.equal(second.details.limit, 1);

    // The same command still runs in the foreground: the cap never refuses execution.
    const fg = await bash.execute("t3", { command: "echo still-runs" }, undefined, undefined, ctx);
    assert.notEqual(fg.isError, true);
    assert.match(String(fg.content[0].text), /still-runs/);
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("maxBackground: over the cap a long foreground command stays in the foreground instead of auto-backgrounding", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-cap2-"));
  const { id: sid, regDir } = uniqueSession();
  const prevMs = process.env.PIFY_SHELL_BG_MS;
  process.env.PIFY_SHELL_BG_MS = "200";
  const h = harness();
  const ctx = makeCtx(cwd, true, sid);
  const tracked = trackChildUnrefs();
  try {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "shell-background.json"), JSON.stringify({ maxBackground: 1 }));
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")!;

    const parked = await bash.execute("t1", { command: "sleep 3", background: true }, undefined, undefined, ctx);
    assert.ok(parked.details.id);

    // Outlives the 200ms threshold, but the cap is full: it must NOT move to the
    // background — it runs to completion in the foreground and says why.
    const res = await bash.execute("t2", { command: "sleep 1" }, undefined, undefined, ctx);
    assert.equal(res.details.background, false, "not backgrounded");
    assert.equal(res.details.status, "done");
    assert.match(String(res.content[0].text), /kept in the foreground/);
    assert.equal(tracked.pids.includes(sidecarPid(regDir, String(res.details.id))), false, "capped foreground child stays referenced");
  } finally {
    tracked.restore();
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
    if (prevMs === undefined) delete process.env.PIFY_SHELL_BG_MS;
    else process.env.PIFY_SHELL_BG_MS = prevMs;
  }
});

test("a timeout still fires after a command auto-backgrounds (bug #3)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-ext3-"));
  const { id: sid, regDir } = uniqueSession();
  const prevMs = process.env.PIFY_SHELL_BG_MS;
  // Move to the background quickly so the test does not wait the default 30s.
  process.env.PIFY_SHELL_BG_MS = "200";
  const h = harness();
  const ctx = makeCtx(cwd, true, sid); // hasUI so auto-background is enabled
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);

    const bash = h.tools.get("bash")!;
    const shellStatus = h.tools.get("shell_status")!;

    // A command with a 1s timeout that outlives both the 200ms auto-background
    // threshold and the timeout: it must auto-background, then the timeout must
    // survive that move and kill it around the 1s mark (well before it would end
    // on its own).
    const res = await bash.execute("t1", { command: "sleep 3", timeout: 1 }, undefined, undefined, ctx);
    assert.equal(res.details.background, true, "the command was moved to the background");
    const jobId = res.details.id as string;

    // Before the fix the timeout is dropped, so it is still "running" past the
    // 1s deadline; after the fix the surviving timeout kills it.
    await waitFor(async () => (await shellStatus.execute("p", { id: jobId })).details.status !== "running", 6000);
    const final = await shellStatus.execute("f", { id: jobId });
    assert.equal(final.details.status, "killed", "the surviving timeout killed the backgrounded job");
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
    if (prevMs === undefined) delete process.env.PIFY_SHELL_BG_MS;
    else process.env.PIFY_SHELL_BG_MS = prevMs;
  }
});

test("a /reload hands jobs to the new instance, which delivers exactly once (finding f071/f078)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-reload-"));
  const { id: sid, regDir } = uniqueSession();
  const a = harness();
  const b = harness();
  const ctxA = makeCtx(cwd, false, sid);
  const ctxB = makeCtx(cwd, false, sid);
  try {
    // Instance A starts and launches a background command that runs a few seconds.
    shellBackground(a.pi);
    await a.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctxA);
    const started = await a.tools
      .get("bash")!
      .execute("t1", { command: "sleep 3", background: true }, undefined, undefined, ctxA);
    const jobId = started.details.id as string;
    assert.ok(jobId);

    // /reload: shut A down with reason "reload" (this must NOT kill the job) then
    // stand up a fresh instance B over the same registry dir with reason "reload".
    await a.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, ctxA);
    shellBackground(b.pi);
    await b.handlers.get("session_start")!({ type: "session_start", reason: "reload" }, ctxB);

    const statusB = b.tools.get("shell_status")!;
    // B adopts the handed-off job while it is still running...
    const early = await statusB.execute("s1", { id: jobId });
    assert.equal(early.details.status, "running", "B adopts the job as still running");

    // ...and delivers it exactly once, through B's own pi, when it finishes.
    await waitFor(() => b.sent.length > 0, 8000);
    assert.equal(b.sent.length, 1, "B delivered the finished job exactly once");
    assert.equal(b.sent[0].customType, DELIVERY_TYPE);
    assert.equal(b.sent[0].details.id, jobId);

    const late = await statusB.execute("s2", { id: jobId });
    assert.notEqual(late.details.status, "running", "B now shows the job finished");

    // The old instance A must stay silent: had it delivered, or (before the fix)
    // marked the sidecar delivered before its stale send threw, B would never
    // have delivered and the assertion above would have failed. Pin it directly.
    assert.equal(a.sent.length, 0, "the old instance A delivered nothing");
  } finally {
    await teardown(b, ctxB);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("a handed-off instance flushes final status without marking it delivered (finding f071)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-handoff-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const started = await h.tools
      .get("bash")!
      .execute("t1", { command: "sleep 1", background: true }, undefined, undefined, ctx);
    const jobId = started.details.id as string;

    // Reload hand-off, but no new instance is started here. The old closures are
    // still alive in-process; when the command ends they must persist the final
    // status but NOT deliver and NOT flip delivered (which would have stranded a
    // real successor). Wait past the command's runtime, then read the sidecar.
    await h.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, ctx);
    await sleep(2500);

    const sidecar = JSON.parse(readFileSync(join(regDir, `${jobId}.json`), "utf8"));
    assert.notEqual(sidecar.status, "running", "the old instance flushed a final status");
    assert.equal(sidecar.delivered, false, "but did not mark it delivered");
    assert.equal(h.sent.length, 0, "and delivered nothing through the stale pi");
  } finally {
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("quit kills a running job and records it killed (finding f078 complement)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-quit-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const started = await h.tools
      .get("bash")!
      .execute("t1", { command: "sleep 30", background: true }, undefined, undefined, ctx);
    const jobId = started.details.id as string;

    // A quit shutdown ends the session for good: it must kill the tree and record
    // "killed" synchronously so a later reader never sees a dead job as running.
    await h.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, ctx);
    const status = await h.tools.get("shell_status")!.execute("s", { id: jobId });
    assert.equal(status.details.status, "killed", "the quit-killed job is recorded killed");
    assert.equal(existsSync(regDir), false, "and the session's registry dir is cleaned up");
  } finally {
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("the bash guideline is headless-aware, not a false auto-background promise (finding f073)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-hl-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid); // headless: no UI to deliver into
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")! as unknown as { promptGuidelines: string[] };
    const last = bash.promptGuidelines.at(-1) ?? "";
    assert.match(last, /headless/i, "the guideline says it is a headless run");
    assert.doesNotMatch(last, /moved to the background/i, "no false auto-background promise");
    assert.doesNotMatch(last, /after 0s/i, "no 'after 0s' nonsense");
  } finally {
    const sd = h.handlers.get("session_shutdown");
    if (sd) await sd({ type: "session_shutdown", reason: "quit" }, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("with auto-background disabled the guideline does not say 'after 0s' (finding f073)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-zero-"));
  const { id: sid, regDir } = uniqueSession();
  const prevMs = process.env.PIFY_SHELL_BG_MS;
  process.env.PIFY_SHELL_BG_MS = "0"; // auto-background disabled
  const h = harness();
  const ctx = makeCtx(cwd, true, sid); // interactive, but threshold is 0
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")! as unknown as { promptGuidelines: string[] };
    const last = bash.promptGuidelines.at(-1) ?? "";
    assert.doesNotMatch(last, /after 0s/i, "no 'after 0s' promise");
    assert.doesNotMatch(last, /moved to the background/i, "and no auto-background claim");
    assert.match(last, /run to completion/i, "it says commands run to completion");
  } finally {
    const sd = h.handlers.get("session_shutdown");
    if (sd) await sd({ type: "session_shutdown", reason: "quit" }, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
    if (prevMs === undefined) delete process.env.PIFY_SHELL_BG_MS;
    else process.env.PIFY_SHELL_BG_MS = prevMs;
  }
});

test("the interactive bash guideline tells the model not to poll (results are delivered automatically)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-nopoll-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, true, sid); // interactive: results are delivered into the conversation
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")! as unknown as { promptGuidelines: string[] };
    const last = bash.promptGuidelines.at(-1) ?? "";
    assert.match(last, /delivered into the conversation automatically/i, "it promises automatic delivery");
    assert.match(last, /do not poll/i, "it forbids polling with shell_status");
    assert.match(last, /without wait/i, "it scopes shell_status to needing the output now");
  } finally {
    const sd = h.handlers.get("session_shutdown");
    if (sd) await sd({ type: "session_shutdown", reason: "quit" }, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("with auto-background disabled the interactive guideline still forbids polling", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-nopoll0-"));
  const { id: sid, regDir } = uniqueSession();
  const prevMs = process.env.PIFY_SHELL_BG_MS;
  process.env.PIFY_SHELL_BG_MS = "0"; // auto-background disabled, explicit background:true still delivers
  const h = harness();
  const ctx = makeCtx(cwd, true, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")! as unknown as { promptGuidelines: string[] };
    const last = bash.promptGuidelines.at(-1) ?? "";
    assert.match(last, /do not poll/i, "an explicit background job is delivered too");
    assert.match(last, /delivered into the conversation automatically/i);
    assert.doesNotMatch(last, /moved to the background/i, "and it does not promise auto-background");
  } finally {
    const sd = h.handlers.get("session_shutdown");
    if (sd) await sd({ type: "session_shutdown", reason: "quit" }, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
    if (prevMs === undefined) delete process.env.PIFY_SHELL_BG_MS;
    else process.env.PIFY_SHELL_BG_MS = prevMs;
  }
});

test("shell_status carries a do-not-poll rule bullet and a headless-scoped wait", () => {
  const h = harness();
  shellBackground(h.pi); // shell_status registers at load time, before any session_start
  const status = h.tools.get("shell_status")! as unknown as {
    description: string;
    promptGuidelines?: string[];
    parameters: { properties: { wait: { description: string } } };
  };
  const bullets = (status.promptGuidelines ?? []).join(" ");
  assert.match(bullets, /do not poll/i, "the rule bullet forbids polling");
  assert.match(bullets, /shell_status/, "the bullet names its own tool");
  assert.match(bullets, /headless/i, "the wait exception is scoped to headless runs");
  assert.match(status.description, /do not block on a running job/i);
  assert.match(status.parameters.properties.wait.description, /headless/i, "the wait param says it is for headless runs");
});

test("shell_status wait blocks until a running job finishes (finding f075)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-wait-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const started = await h.tools
      .get("bash")!
      .execute("t1", { command: "sleep 1", background: true }, undefined, undefined, ctx);
    const jobId = started.details.id as string;

    const t0 = Date.now();
    const res = await h.tools.get("shell_status")!.execute("w", { id: jobId, wait: 10 });
    assert.notEqual(res.details.status, "running", "wait blocked until the job finished");
    assert.ok(Date.now() - t0 >= 500, "and it actually waited for it");
    // The wait returned the finish, so it is not ALSO delivered as a follow-up
    // (seen on pi 1.0.4: the model spent a turn acknowledging what it had just
    // reported). Give the exit handler and delivery a moment to misfire.
    await sleep(1500);
    assert.equal(h.sent.length, 0, "a result returned by a wait is not delivered a second time");
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("pi 0.99: results carry structuredContent for scripts — exit_code once finished, absent while running", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-struct-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")!;
    assert.ok((bash as { outputSchema?: unknown }).outputSchema, "the tool declares its outputSchema");

    const done = await bash.execute("t1", { command: "echo structured-ok" }, undefined, undefined, ctx);
    const sc = done.structuredContent as { output: string; exit_code?: number; status: string; job_id: string; truncated: boolean };
    assert.match(sc.output, /structured-ok/);
    assert.equal(sc.exit_code, 0);
    assert.equal(sc.status, "done");
    assert.equal(sc.truncated, false);
    assert.match(sc.job_id, /^bg-/);

    const bg = await bash.execute("t2", { command: "sleep 2", background: true }, undefined, undefined, ctx);
    const running = bg.structuredContent as { status: string; exit_code?: number; job_id: string };
    assert.equal(running.status, "running");
    assert.equal("exit_code" in running, false);
    const status = h.tools.get("shell_status")!;
    await waitFor(async () => (await status.execute("p", { id: running.job_id })).details.status !== "running", 6000);
    const collected = await status.execute("c", { id: running.job_id });
    assert.equal((collected.structuredContent as { exit_code?: number }).exit_code, 0);
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("issue #2: a job collected with shell_status during the turn is not also delivered", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-issue2-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    // A turn is running: delivery must be deferred to its end, not sent at exit.
    await h.handlers.get("agent_start")!({ type: "agent_start" }, ctx);
    const bash = h.tools.get("bash")!;
    const shellStatus = h.tools.get("shell_status")!;

    const started = await bash.execute("t1", { command: "echo done", background: true }, undefined, undefined, ctx);
    const jobId = started.details.id as string;

    // The model collects it this turn (each shell_status read on a finished job collects it).
    await waitFor(async () => (await shellStatus.execute("t2", { id: jobId })).details.status === "done", 6000);
    await sleep(300); // let any exit-time delivery attempt settle
    assert.equal(h.sent.length, 0, "collected during the turn, so nothing queued");

    // The turn ends: the drain must skip the already-collected job.
    await h.handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, ctx);
    await sleep(200);
    assert.equal(h.sent.length, 0, "a job collected with shell_status is never delivered a second time");
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("issue #2: a job nobody collects is delivered once at the turn boundary, not mid-turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-issue2b-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const ctx = makeCtx(cwd, false, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    await h.handlers.get("agent_start")!({ type: "agent_start" }, ctx);
    const started = await h.tools.get("bash")!.execute("t1", { command: "echo done", background: true }, undefined, undefined, ctx);
    const jobId = started.details.id as string;

    // The job finishes during the turn but is not collected: held, not sent yet.
    await sleep(800);
    assert.equal(h.sent.length, 0, "not delivered while the turn is still running");

    // The turn ends: now it is delivered, exactly once.
    await h.handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, ctx);
    assert.equal(h.sent.length, 1, "delivered once when the turn ended");
    assert.equal(h.sent[0].customType, DELIVERY_TYPE);
    assert.equal(h.sent[0].details.id, jobId);
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("/shell-bg: completions offer only running jobs for kill, and the widget and command open the browser", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-ext-cmd-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  const commands = new Map<string, any>();
  (h.pi as any).registerCommand = (name: string, opts: unknown) => commands.set(name, opts);
  let widget: any;
  const notes: string[] = [];
  const opened: any[] = [];
  const base = makeCtx(cwd, true, sid) as any;
  const ctx = {
    ...base,
    mode: "tui",
    ui: {
      ...base.ui,
      theme: { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t },
      setWidget: (k: string, factory: any) => {
        if (k === "shell-bg") widget = factory?.({});
      },
      notify: (m: string) => notes.push(m),
      // Build the component the way pi does and record the overlay options; close at once.
      custom: async (factory: any, options: any) => {
        let done = false;
        const tui = { terminal: { columns: 200, rows: 50 }, requestRender: () => {} };
        const c = factory(tui, ctx.ui.theme, {}, () => (done = true));
        opened.push({ state: c.state(), options: options.overlayOptions(), lines: c.render(100) });
        c.dispose();
        assert.equal(done, false);
      },
    },
  } as unknown as ExtensionContext;
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    const bash = h.tools.get("bash")!;
    const quick = await bash.execute("t1", { command: "echo hi", background: true }, undefined, undefined, ctx);
    const slow = await bash.execute("t2", { command: "sleep 30", background: true }, undefined, undefined, ctx);
    const quickId = quick.details.id as string;
    const slowId = slow.details.id as string;
    await waitFor(() => h.tools.get("shell_status")!.execute("p", { id: quickId }).then((r: any) => r.details.status === "done"), 5000);

    const cmd = commands.get("shell-bg");
    assert.ok(cmd, "the command is registered");
    assert.deepEqual((await cmd.getArgumentCompletions("")).map((i: any) => i.label), ["tui", "status", "kill", "list"]);
    assert.deepEqual((await cmd.getArgumentCompletions("kill ")).map((i: any) => i.value), [`kill ${slowId}`]);
    assert.deepEqual(
      (await cmd.getArgumentCompletions("status ")).map((i: any) => i.value).sort(),
      [`status ${quickId}`, `status ${slowId}`].sort(),
    );

    // /shell-bg status <id> opens that job's detail, centered and sized to the terminal.
    await cmd.handler(`status ${quickId}`, ctx);
    assert.equal(opened.length, 1);
    assert.deepEqual(opened[0].state, { view: "detail", jobId: quickId, query: "" });
    assert.equal(opened[0].options.anchor, "center");
    assert.equal(opened[0].options.width, "80%", "160 of 200 columns");
    assert.ok(opened[0].lines.some((l: string) => l.includes("hi")), "the detail shows the job's output");

    // /shell-bg tui and /shell-bg status open the list; a bare /shell-bg opens nothing.
    const notesBefore = notes.length;
    await cmd.handler("", ctx);
    assert.equal(opened.length, 1, "bare /shell-bg opens no window");
    assert.equal(notes.length, notesBefore, "and says nothing");
    await cmd.handler("tui", ctx);
    await cmd.handler("status", ctx);
    assert.deepEqual(opened.slice(1).map((o) => o.state.view), ["list", "list"]);

    // An unknown id is a warning, not an empty window.
    await cmd.handler("status bg-999", ctx);
    assert.equal(opened.length, 3);
    assert.match(notes.at(-1)!, /No job "bg-999"/);

    // Clicking a job row in the widget opens that job.
    assert.ok(widget, "the widget is a component");
    const rows: string[] = widget.render(80);
    const y = rows.findIndex((l) => l.includes(slowId));
    assert.ok(y > 0, "the running job has a widget row");
    const ev = (type: string) => ({ type, button: "left", x: 3, y, screenX: 3, screenY: y, width: 80, height: rows.length, shift: false, alt: false, ctrl: false });
    assert.deepEqual(widget.handleMouse(ev("press")), { handled: true, render: false });
    widget.handleMouse(ev("click"));
    await waitFor(() => opened.length === 4, 2000);
    assert.deepEqual(opened[3].state, { view: "detail", jobId: slowId, query: "" });

    // kill <id> stops it.
    await cmd.handler(`kill ${slowId}`, ctx);
    assert.match(notes.at(-1)!, new RegExp(`Killing ${slowId}`));
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("/shell-bg autocomplete: arguments are served on Tab too, and accepting a subcommand reopens the list", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-ext-ac-"));
  const { id: sid, regDir } = uniqueSession();
  const h = harness();
  let wrapperFactory: any;
  let triggered = 0;
  let editorText = "";
  const editor = {
    tryTriggerAutocomplete: () => triggered++,
    isShowingAutocomplete: () => false,
    getText: () => editorText,
  };
  const fakeTui = { getFocusedComponent: () => editor, terminal: { columns: 120, rows: 40 }, requestRender: () => {} };
  const base = makeCtx(cwd, true, sid) as any;
  const ctx = {
    ...base,
    mode: "tui",
    ui: {
      ...base.ui,
      setWidget: (_k: string, factory: any) => factory?.(fakeTui),
      addAutocompleteProvider: (f: any) => (wrapperFactory = f),
    },
  } as unknown as ExtensionContext;
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    assert.ok(wrapperFactory, "an autocomplete wrapper is registered");

    const bash = h.tools.get("bash")!;
    const slow = await bash.execute("t1", { command: "sleep 30", background: true }, undefined, undefined, ctx);
    const slowId = slow.details.id as string;

    // The base provider: file paths for anything forced, and a plain line edit to apply.
    const baseCalls: string[] = [];
    const baseProvider = {
      triggerCharacters: ["@"],
      getSuggestions: async (lines: string[]) => {
        baseCalls.push(lines[0]!);
        return { items: [{ value: "some/file", label: "file" }], prefix: "" };
      },
      applyCompletion: (lines: string[], line: number, col: number, item: any, prefix: string) => {
        const cur = lines[line]!;
        const next = cur.slice(0, col - prefix.length) + item.value + cur.slice(col);
        return { lines: [next], cursorLine: 0, cursorCol: col - prefix.length + item.value.length };
      },
      shouldTriggerFileCompletion: () => false,
    };
    const p = wrapperFactory(baseProvider);
    const signal = new AbortController().signal;
    assert.deepEqual(p.triggerCharacters, ["@"], "other properties pass through");

    // A forced (Tab) request after "/shell-bg kill " gets the running jobs, not file paths.
    const line = "/shell-bg kill ";
    assert.equal(p.shouldTriggerFileCompletion([line], 0, line.length), true);
    const s = await p.getSuggestions([line], 0, line.length, { signal, force: true });
    assert.deepEqual(s.items.map((i: any) => i.value), [`kill ${slowId}`]);
    assert.equal(s.prefix, "kill ");
    assert.deepEqual(baseCalls, [], "the base provider is not asked about /shell-bg arguments");

    // Anything else goes to the base provider.
    await p.getSuggestions(["hello @src"], 0, 10, { signal });
    assert.deepEqual(baseCalls, ["hello @src"]);

    // Accepting the "kill " subcommand reopens the list once the editor is done with the key.
    const typed = "/shell-bg k";
    const verb = (await p.getSuggestions([typed], 0, typed.length, { signal })).items[0];
    const applied = p.applyCompletion([typed], 0, typed.length, verb, "k");
    assert.equal(applied.lines[0], "/shell-bg kill ");
    editorText = applied.lines[0];
    await sleep(20);
    assert.equal(triggered, 1, "the editor's completion list was reopened");

    // Accepting a job id does not reopen anything.
    p.applyCompletion(["/shell-bg kill b"], 0, 16, { value: `kill ${slowId}`, label: slowId }, "kill b");
    editorText = `/shell-bg kill ${slowId}`;
    await sleep(20);
    assert.equal(triggered, 1);
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("a second /reload while an adopted job runs does not touch the stale ctx (crash: 'ctx is stale')", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-reload2-"));
  const { id: sid, regDir } = uniqueSession();
  const [a, b, c] = [harness(), harness(), harness()];
  // pi's ctx throws on any access once its runtime was replaced; model that for B.
  let bStale = false;
  const ctxB = new Proxy(makeCtx(cwd, false, sid) as any, {
    get(target, prop, recv) {
      if (bStale) throw new Error("This extension ctx is stale after session replacement or reload.");
      return Reflect.get(target, prop, recv);
    },
  }) as ExtensionContext;
  const ctxA = makeCtx(cwd, false, sid);
  const ctxC = makeCtx(cwd, false, sid);
  const errors: unknown[] = [];
  const onError = (e: unknown) => errors.push(e);
  process.on("uncaughtException", onError);
  try {
    shellBackground(a.pi);
    await a.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctxA);
    await a.tools.get("bash")!.execute("t1", { command: "sleep 4", background: true }, undefined, undefined, ctxA);

    await a.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, ctxA);
    shellBackground(b.pi);
    await b.handlers.get("session_start")!({ type: "session_start", reason: "reload" }, ctxB); // B adopts, starts its poller

    await b.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, ctxB);
    bStale = true;
    shellBackground(c.pi);
    await c.handlers.get("session_start")!({ type: "session_start", reason: "reload" }, ctxC);

    await sleep(2500); // B's adoption poller ticks every second
    assert.deepEqual(errors, [], "nothing threw from the old instance's timers");
  } finally {
    process.off("uncaughtException", onError);
    await teardown(c, ctxC);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

// ── issue #3: a kill is reported once, and a manual kill never wakes the model ──

/** A harness that also records sendMessage options, plus the /shell-bg command. */
function killHarness(cwd: string, sid: string) {
  const h = harness();
  const opts: any[] = [];
  (h.pi as any).sendMessage = (m: unknown, o: unknown) => {
    h.sent.push(m);
    opts.push(o);
  };
  const commands = new Map<string, any>();
  (h.pi as any).registerCommand = (n: string, o: unknown) => commands.set(n, o);
  const ctx = { ...(makeCtx(cwd, true, sid) as any), mode: "tui" } as ExtensionContext;
  return { h, opts, commands, ctx };
}

const allStopped = (h: Harness) => async () =>
  /^0 running/.test(String((await h.tools.get("shell_status")!.execute("p", {})).content[0].text));

test("issue #3: shell_kill reports the kill in its result, and nothing is delivered after the turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-kill3-"));
  const { id: sid, regDir } = uniqueSession();
  const { h, ctx } = killHarness(cwd, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    await h.handlers.get("agent_start")!({ type: "agent_start" }, ctx);
    const r = await h.tools.get("bash")!.execute("t1", { command: "sleep 60", background: true }, undefined, undefined, ctx);
    const id = r.details.id as string;
    const k = await h.tools.get("shell_kill")!.execute("t2", { id });
    assert.equal(k.details.status, "killed", "shell_kill waited for the exit");
    assert.match(k.content[0].text, new RegExp(`\\[${id} · killed`));
    assert.match(k.content[0].text, /\[stopped with shell_kill\]/);
    assert.equal(k.structuredContent?.status, "killed");
    await h.handlers.get("agent_settled")!({ type: "agent_settled" }, ctx);
    await sleep(50);
    assert.equal(h.sent.length, 0, "the kill is not delivered again as a follow-up");
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("issue #3: a job that ignores SIGTERM is still reported once, after the SIGKILL escalation", { skip: process.platform === "win32" }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-kill3-term-"));
  const { id: sid, regDir } = uniqueSession();
  const { h, ctx } = killHarness(cwd, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    await h.handlers.get("agent_start")!({ type: "agent_start" }, ctx);
    const r = await h.tools
      .get("bash")!
      .execute("t1", { command: "trap '' TERM; echo ready; while :; do sleep 0.1; done", background: true }, undefined, undefined, ctx);
    // Kill only once the trap is set, or the shell dies to SIGTERM before it ever ignores it.
    await waitFor(async () => /ready/.test(String((await h.tools.get("shell_status")!.execute("p", { id: r.details.id })).content[0].text)), 5000);
    const started = Date.now();
    const k = await h.tools.get("shell_kill")!.execute("t2", { id: r.details.id });
    assert.equal(k.details.status, "killed");
    assert.ok(Date.now() - started >= 2500, `it really ignored SIGTERM and died to the SIGKILL (${Date.now() - started}ms)`);
    await h.handlers.get("agent_settled")!({ type: "agent_settled" }, ctx);
    await sleep(50);
    assert.equal(h.sent.length, 0);
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("issue #3: shell_kill on a job adopted after /reload is reported once too", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-kill3-adopt-"));
  const { id: sid, regDir } = uniqueSession();
  const a = killHarness(cwd, sid);
  const b = killHarness(cwd, sid);
  try {
    shellBackground(a.h.pi);
    await a.h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, a.ctx);
    const r = await a.h.tools.get("bash")!.execute("t1", { command: "sleep 60", background: true }, undefined, undefined, a.ctx);
    const id = r.details.id as string;
    await a.h.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, a.ctx);
    shellBackground(b.h.pi);
    await b.h.handlers.get("session_start")!({ type: "session_start", reason: "reload" }, b.ctx);

    await b.h.handlers.get("agent_start")!({ type: "agent_start" }, b.ctx);
    const k = await b.h.tools.get("shell_kill")!.execute("t2", { id });
    assert.equal(k.details.status, "killed", "the adoption poller's status flip is seen within the wait");
    await b.h.handlers.get("agent_settled")!({ type: "agent_settled" }, b.ctx);
    await sleep(1200); // one more adoption tick: it must not deliver either
    assert.equal(b.h.sent.length + a.h.sent.length, 0);
  } finally {
    await teardown(b.h, b.ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("issue #3: a manual /shell-bg kill while idle tells the model with the next message, without starting a turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-kill3-user-"));
  const { id: sid, regDir } = uniqueSession();
  const { h, opts, commands, ctx } = killHarness(cwd, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    await h.handlers.get("agent_start")!({ type: "agent_start" }, ctx);
    const r = await h.tools.get("bash")!.execute("t1", { command: "sleep 60", background: true }, undefined, undefined, ctx);
    await h.handlers.get("agent_settled")!({ type: "agent_settled" }, ctx); // the turn is over: idle
    const id = r.details.id as string;

    await commands.get("shell-bg").handler(`kill ${id}`, ctx);
    await waitFor(allStopped(h), 5000);
    await waitFor(() => h.sent.length > 0, 2000);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(opts[0], { deliverAs: "nextTurn" }, "queued for the next user message; no triggerTurn");
    assert.match(h.sent[0].content, /stopped by the user/);
    assert.match(h.sent[0].content, /The user stopped it themselves/);
    assert.match(h.sent[0].content, /Do not restart it/);
    assert.doesNotMatch(h.sent[0].content, /it has just finished/);

    // shell_status says so too, should the model look.
    const s = await h.tools.get("shell_status")!.execute("s", { id });
    assert.match(s.content[0].text, new RegExp(`\\[${id} · killed · stopped by the user`));
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("issue #3: a manual kill during a turn is held to the turn's end, then queued without a new turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "sbg-kill3-user-turn-"));
  const { id: sid, regDir } = uniqueSession();
  const { h, opts, commands, ctx } = killHarness(cwd, sid);
  try {
    shellBackground(h.pi);
    await h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
    await h.handlers.get("agent_start")!({ type: "agent_start" }, ctx);
    const r = await h.tools.get("bash")!.execute("t1", { command: "sleep 60", background: true }, undefined, undefined, ctx);
    await commands.get("shell-bg").handler(`kill ${r.details.id}`, ctx);
    await waitFor(allStopped(h), 5000);
    await sleep(50);
    assert.equal(h.sent.length, 0, "nothing mid-turn");
    await h.handlers.get("agent_settled")!({ type: "agent_settled" }, ctx);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(opts[0], { deliverAs: "nextTurn" });
  } finally {
    await teardown(h, ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});

test("a job adopted after /reload and killed there reads as killed, even when it exits with a plain code (as on Windows)", { skip: process.platform === "win32" }, async () => {
  // On Windows taskkill leaves exit code 1 and no signal. The old instance,
  // which settles the job, never saw the kill and recorded "failed". This shell
  // exits the same way on SIGTERM, so POSIX runs the same path.
  const cwd = mkdtempSync(join(tmpdir(), "sbg-kill3-code-"));
  const { id: sid, regDir } = uniqueSession();
  const a = killHarness(cwd, sid);
  const b = killHarness(cwd, sid);
  try {
    shellBackground(a.h.pi);
    await a.h.handlers.get("session_start")!({ type: "session_start", reason: "startup" }, a.ctx);
    const r = await a.h.tools
      .get("bash")!
      .execute("t1", { command: "trap 'exit 1' TERM; echo ready; while :; do sleep 0.1; done", background: true }, undefined, undefined, a.ctx);
    const id = r.details.id as string;
    await waitFor(async () => /ready/.test(String((await a.h.tools.get("shell_status")!.execute("p", { id })).content[0].text)), 5000);
    await a.h.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "reload" }, a.ctx);
    shellBackground(b.h.pi);
    await b.h.handlers.get("session_start")!({ type: "session_start", reason: "reload" }, b.ctx);

    const k = await b.h.tools.get("shell_kill")!.execute("t2", { id });
    assert.equal(k.details.status, "killed", "not failed: the kill came from this instance");
    assert.equal(k.details.exitCode, 1);
  } finally {
    await teardown(b.h, b.ctx);
    await rmDir(cwd);
    await rmDir(regDir);
  }
});
