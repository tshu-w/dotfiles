#!/usr/bin/env node
/**
 * Explicit-state BFS model checker for the Antigravity bridge:
 *   config/pi/extensions/pi-custom/antigravity/bridge.ts   (createAntigravityBridge)
 *   config/pi/extensions/pi-custom/antigravity/transport.ts (session/request_permission, close)
 *   config/pi/extensions/pi-custom/antigravity.ts           (session_compact -> rebase, session_tree -> reset,
 *                                                            agent_settled -> settle)
 * Synced to commit: ad7fcc5
 *
 * Usage:
 *   node .pi/skills/verify-antigravity-bridge/scripts/verify.mjs
 *   node .pi/skills/verify-antigravity-bridge/scripts/verify.mjs --mutations
 *   node .pi/skills/verify-antigravity-bridge/scripts/verify.mjs --mode=<name> [--mutate=<name>]
 *
 * A transition is a synchronous run of bridge.ts up to its next modeled `await`, one native (agy)
 * event, or one Pi agent-loop step. Merged async stages: the import writer's session/new,
 * session/close and close() (one step, then its exit); session/new|resume with set_model and
 * thinking selection on the main connection (one step); transport close() until the process is
 * `stopped` (the AgyExits step). Messages are tokens: Un and Sn user, An assistant
 * text, T:x assistant tool call, R:x tool result.
 */

const argv = process.argv.slice(2);
const arg = (prefix, fallback) => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? fallback;
const MUTATIONS = argv.includes("--mutations");
const ONLY_MODE = arg("--mode=", "");
const MUTATE = arg("--mutate=", "none");
const MAX_STATES = Number(arg("--max-states=", "2000000"));

const CONTINUE = "continue";
const roleOf = (t) => (t.startsWith("U") || t.startsWith("S") ? "user" : t.startsWith("R:") ? "toolResult" : "assistant");
const resultId = (t) => (t?.startsWith("R:") ? t.slice(2) : null);
const sameArr = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const err = (kind, code) => ({ kind, code });
const recoverable = (e) => e.kind === "retryable" || e.kind === "overflow";
const FAILED_AFTER_TOOL = err("fatal", "failedAfterTool");

// Modes. Budgets bound the Pi environment and native nondeterminism.
const MODES = {
  // Session lifecycle: new/resume, checkpoint restore, -32002 fallback, config and model changes, crash, abort.
  lifecycle: {
    init: "fresh", users: 2, tools: 1, fails: 1, crashes: 1, aborts: 1, resumeErrs: 1,
    selChanges: 1, cfgChanges: 1, compacts: 0, retries: 1, navigates: 0,
  },
  // A checkpoint restored from a previous Pi session whose agy process is still exiting.
  restored: {
    init: "restored", users: 2, tools: 1, fails: 1, crashes: 1, aborts: 1, resumeErrs: 1,
    selChanges: 1, cfgChanges: 0, compacts: 0, retries: 1, navigates: 0,
  },
  // Tool rounds, compaction inside a tool round, retryable and overflow failures, abort.
  toolround: {
    init: "fresh", users: 2, tools: 2, fails: 1, crashes: 0, aborts: 1, resumeErrs: 0,
    selChanges: 0, cfgChanges: 0, compacts: 1, retries: 1, navigates: 0,
  },
  // session_tree navigation after a compaction inside a tool round.
  tree: {
    init: "fresh", users: 2, tools: 1, fails: 0, crashes: 0, aborts: 1, resumeErrs: 0,
    selChanges: 0, cfgChanges: 0, compacts: 1, retries: 0, navigates: 1,
  },
  // A second compaction (Pi overflow recovery or a threshold check) before the rebased continuation succeeds.
  rebase2: {
    init: "fresh", users: 1, tools: 1, fails: 2, crashes: 0, aborts: 0, resumeErrs: 0,
    selChanges: 0, cfgChanges: 0, compacts: 2, retries: 2, navigates: 0,
  },
};

// Violations of the current code, confirmed by replaying the counterexample against bridge.ts.
const FINDINGS = {};

function initialState(cfg) {
  const s = {
    // bridge.ts closure
    gen: 0, conn: null, sessionId: null, configuration: null, selection: null,
    checkpoint: null, interrupted: null, rebased: null,
    stream: null, requestRun: 0, abortRun: 0,
    prompting: false, toolDelivered: false, tools: [], promptResp: null,
    promptUsage: 0, streamRev: 0, history: [], stopping: [], opening: null,
    // agy processes and native sessions
    procs: [], nextPid: 1, nextSid: 1,
    // start() continuations suspended at an await
    threads: [], nextTid: 1,
    // MCP tools/call requests parked in transport.ts until Pi releases a result
    callbacks: [],
    // Pi agent loop
    pi: { phase: "idle", run: 0, abortedRun: 0, ctx: [], rid: 0, owed: null, tool: null, cfg: "c1", sel: "s1" },
    requests: {}, nextRid: 1, counter: 0, nextTok: 1,
    budget: { ...cfg },
    violations: [],
  };
  if (cfg.init === "restored") {
    s.pi.ctx = ["U0", "A0"];
    s.checkpoint = { sid: "N0", len: 2, key: ["U0", "A0"], cfg: "c1" };
    s.procs.push({ pid: "P0", sid: "N0", phase: "closing", writer: false, cfg: "c1", sel: "s1", prompt: false });
    s.stopping = ["P0"];
  }
  return s;
}

const clone = (s) => structuredClone(s);
function violate(s, code, detail) {
  if (!s.violations.some((v) => v.code === code)) s.violations.push({ code, detail });
}
const proc = (s, pid) => s.procs.find((p) => p.pid === pid);
const live = (s, pid) => proc(s, pid)?.phase === "live";
const runAborted = (s, run) => run !== 0 && s.pi.abortedRun === run;
class Thrown { constructor(e) { this.e = e; } }
const raise = (e) => { throw new Thrown(e); };

// bridge.ts: terminal()
function terminal(s, reason, e, token) {
  if (s.stream === null) return;
  const rid = s.stream;
  s.stream = null;
  if (reason !== "toolUse") s.abortRun = 0;
  if (reason === "error" || reason === "aborted") {
    endRequest(s, rid, { stop: reason, err: e });
  } else {
    s.history.push(token);
    if (reason !== "toolUse") {
      s.checkpoint = { sid: s.sessionId, len: s.history.length, key: [...s.history], cfg: s.configuration };
    }
    endRequest(s, rid, { stop: reason, token });
  }
}

// bridge.ts: reset()
function reset(s, e = err("fatal", "contextChanged"), mutate) {
  const userAborted = runAborted(s, s.requestRun);
  let surfaced = e;
  if (mutate !== "reset-allows-retry-after-tool" && !userAborted && s.toolDelivered && recoverable(e)) surfaced = FAILED_AFTER_TOOL;
  const pending = s.stream === null && s.toolDelivered ? s.tools.find((t) => t.emitted) : undefined;
  s.interrupted = pending ? { id: pending.id, err: surfaced } : null;
  s.gen++;
  if (mutate !== "reset-skips-terminal") terminal(s, userAborted ? "aborted" : "error", surfaced);
  s.abortRun = 0;
  if (mutate !== "reset-skips-tool-rejection") {
    for (const t of s.tools) {
      const cb = s.callbacks.find((c) => c.id === t.id);
      if (cb) cb.state = "rejected";
    }
  }
  s.tools = [];
  if (s.opening) { s.stopping.push(s.opening); s.opening = null; }
  if (s.conn) {
    const p = proc(s, s.conn);
    if (p.phase === "live") p.phase = "closing";
    if (mutate !== "reset-forgets-stopping") s.stopping.push(s.conn);
  }
  if (mutate === "reset-clears-rebased") s.rebased = null;
  s.conn = null; s.sessionId = null; s.configuration = null; s.selection = null;
  s.checkpoint = null; s.history = []; s.prompting = false; s.toolDelivered = false;
  s.promptUsage = 0; s.promptResp = null;
}

function endRequest(s, rid, result) {
  const req = s.requests[rid];
  if (!req || req.result) return;
  req.result = result;
  const e = result.err;
  if (e) {
    if (req.afterTool && result.stop === "error" && recoverable(e)) {
      violate(s, "INV_NO_RETRY_AFTER_TOOL", `request ${rid} (tail ${req.ctx.at(-1)}) surfaced recoverable ${e.code} after its tool ran`);
    }
    if (req.owed && (e.code === "cannotResume" || e.via === "interrupted")) {
      violate(s, "INV_REBASE_CONTINUES", `request ${rid} with compacted tail ${req.ctx.at(-1)} failed with ${e.code}`);
    }
  }
}

// streamSimple().catch handler
function threadThrew(s, th, e) {
  s.threads = s.threads.filter((t) => t.tid !== th.tid);
  const req = s.requests[th.rid];
  if (!req || req.result) return;
  const userAborted = runAborted(s, req.run);
  const unsafe = req.followsTool || (s.stream === th.rid && s.prompting && s.toolDelivered);
  const surfaced = !userAborted && unsafe && recoverable(e) ? FAILED_AFTER_TOOL : e;
  if (s.stream === th.rid) reset(s, surfaced, s.mutate);
  else {
    if (unsafe && req.origPrompt === s.promptUsage && req.origRev === s.streamRev) reset(s, surfaced, s.mutate);
    endRequest(s, th.rid, { stop: userAborted ? "aborted" : "error", err: surfaced });
  }
}

function step(s, th, fn) {
  try { fn(); } catch (x) { if (x instanceof Thrown) threadThrew(s, th, x.e); else throw x; }
}

function spawnProc(s, writer) {
  const pid = `P${s.nextPid++}`;
  s.procs.push({ pid, sid: null, phase: "opening", writer, cfg: null, sel: null, prompt: false });
  s.opening = pid;
  return pid;
}

// start(): synchronous part after `await settings.onPayload`, also entered by the -32002 recursion.
function startSync(s, th, recursion, mutate) {
  const req = s.requests[th.rid];
  if (recursion) {
    th.startedGen = s.gen; th.startedPrompt = s.promptUsage; th.startedRev = s.streamRev;
    th.followsTool = s.prompting && s.toolDelivered;
  }
  const messages = req.ctx;
  const hasResult = (id) => messages.includes(`R:${id}`);
  if (th.followsTool && (th.startedPrompt !== s.promptUsage || th.startedRev !== s.streamRev)) {
    if (s.interrupted && hasResult(s.interrupted.id)) raise({ ...s.interrupted.err, via: "interrupted" });
    raise(err("fatal", "staleContinuation"));
  }
  const interrupted = s.interrupted;
  s.interrupted = null;
  if (interrupted && hasResult(interrupted.id)) raise({ ...interrupted.err, via: "interrupted" });
  if (th.startedGen !== s.gen) raise(err("fatal", "contextChanged"));
  let boundary = messages.length;
  while (boundary > 0 && roleOf(messages[boundary - 1]) === "user") boundary--;
  const tail = messages.at(-1);
  if (mutate !== "keep-stale-rebased" && resultId(tail) !== s.rebased) s.rebased = null;
  const continuing = s.rebased !== null;
  if (req.owed && !continuing) {
    violate(s, "INV_REBASE_CONTINUES", `request ${th.rid} with compacted tail ${tail} is not a rebased continuation`);
  }
  if (s.stream !== null) raise(err("fatal", "activeStream"));
  if (s.conn && !s.prompting && (!live(s, s.conn) || (mutate !== "keep-conn-on-model-change" && s.selection !== req.sel))) {
    const saved = s.checkpoint;
    reset(s, undefined, mutate);
    s.checkpoint = saved;
  }
  const prefix = messages.length >= s.history.length && sameArr(messages.slice(0, s.history.length), s.history);
  const suffix = prefix ? messages.slice(s.history.length) : messages;
  const pending = s.tools.find((t) => t.emitted);
  const continuation = pending && suffix[0] === `R:${pending.id}` && suffix.slice(1).every((m) => roleOf(m) === "user");
  if (s.conn && ((mutate !== "reuse-ignores-configuration" && s.configuration !== req.cfg) || !prefix
    || (s.prompting ? !continuation || s.selection !== req.sel : !suffix.length || !suffix.every((m) => roleOf(m) === "user")))) {
    reset(s, undefined, mutate);
  }
  th.epoch = s.gen;
  s.stream = th.rid;
  s.streamRev++;
  s.requestRun = req.run;
  s.abortRun = req.run;
  if (runAborted(s, req.run)) raise(err("fatal", "aborted"));
  const fresh = !s.conn;
  const cp = s.checkpoint;
  const restored = fresh && cp && cp.cfg === req.cfg && messages.length > cp.len
    && sameArr(messages.slice(0, cp.len), cp.key) && messages.slice(cp.len).every((m) => roleOf(m) === "user") ? cp : null;
  s.checkpoint = null;
  Object.assign(th, { restored, continuing, boundary, fresh, importedSession: null, importedLength: 0, suffix });
  if (fresh && !restored && messages.some((m) => roleOf(m) !== "user")) {
    const prepared = boundary < messages.length || continuing;
    if (!continuing && boundary === messages.length && roleOf(tail) === "toolResult") raise(err("fatal", "cannotResume"));
    if (!prepared) raise(err("fatal", "cannotImport"));
    th.pid = spawnProc(s, true);
    th.pc = "importOpen";
    return;
  }
  mainBegin(s, th);
}

function mainBegin(s, th) {
  if (!s.conn) {
    if (th.restored) {
      th.waitFor = [...s.stopping];
      th.pc = "waitStopping";
      return;
    }
    openMain(s, th);
    return;
  }
  afterSession(s, th);
}

function openMain(s, th) {
  if (th.epoch !== s.gen) raise(err("fatal", "aborted"));
  th.pid = spawnProc(s, false);
  th.pc = "mainOpen";
}

function afterSession(s, th) {
  if (th.epoch !== s.gen) { s.threads = s.threads.filter((t) => t.tid !== th.tid); return; }
  const req = s.requests[th.rid];
  const p = proc(s, s.conn);
  if (s.prompting) {
    // Release the parked MCP call with the transcript's tool result.
    const tool = s.tools.find((t) => t.emitted);
    s.history = [...req.ctx];
    s.tools = s.tools.filter((t) => t !== tool);
    const cb = s.callbacks.find((c) => c.id === tool.id);
    if (cb.state !== "pending" || cb.pid !== s.conn) {
      violate(s, "INV_CALLBACK_SETTLED", `tool result ${tool.id} released to ${s.conn} but its MCP call is ${cb.state} on ${cb.pid}`);
    }
    cb.state = "released";
    if (p.cfg !== req.cfg || p.sel !== req.sel) {
      violate(s, "INV_CONFIG_MATCH", `tool result for request ${th.rid} (${req.cfg},${req.sel}) released to ${p.pid} (${p.cfg},${p.sel})`);
    }
    s.threads = s.threads.filter((t) => t.tid !== th.tid);
    return;
  }
  s.history = [...req.ctx];
  s.prompting = true;
  s.toolDelivered = false;
  s.promptUsage = ++s.counter;
  const promptKind = th.continuing ? CONTINUE : "user";
  if (req.owed && !(th.importedSession && s.sessionId === th.importedSession && promptKind === CONTINUE)) {
    violate(s, "INV_REBASE_CONTINUES", `owed request ${th.rid} sent a ${promptKind} prompt to ${s.sessionId} instead of "${CONTINUE}" to its imported session`);
  }
  if (promptKind === CONTINUE && roleOf(req.ctx.at(-1)) !== "toolResult") {
    violate(s, "INV_PROMPT_INPUT", `request ${th.rid} sent "${CONTINUE}" instead of its user message ${req.ctx.at(-1)}`);
  }
  if (p.cfg !== req.cfg || p.sel !== req.sel) {
    violate(s, "INV_CONFIG_MATCH", `request ${th.rid} (${req.cfg},${req.sel}) prompted on ${p.pid} (${p.cfg},${p.sel})`);
  }
  if (!live(s, s.conn)) raise(err("fatal", "connClosed"));
  p.prompt = true;
  s.promptResp = { pid: s.conn, tid: th.tid };
  th.pc = "awaitPrompt";
  th.pid = s.conn;
}

// Thread transitions: one resumed await each.
function threadTransitions(s, cfg, out) {
  const mutate = cfg.mutate;
  for (const th0 of s.threads) {
    const push = (label, fn) => {
      const ns = clone(s);
      const th = ns.threads.find((t) => t.tid === th0.tid);
      step(ns, th, () => fn(ns, th));
      out.push({ action: `${label}[${th0.rid}]`, state: ns });
    };
    switch (th0.pc) {
      case "payload":
        push("StartAfterPayload", (ns, th) => startSync(ns, th, false, mutate));
        break;
      case "importOpen":
        push("ImportOpened", (ns, th) => {
          if (ns.opening === th.pid) ns.opening = null;
          const p = proc(ns, th.pid);
          if (th.epoch !== ns.gen) { p.phase = "closing"; raise(err("fatal", "aborted")); }
          p.phase = "live";
          ns.conn = th.pid;
          th.pc = "importNew";
        });
        break;
      case "importNew": {
        const respond = (label, ok) => push(label, (ns, th) => {
          const p = proc(ns, th.pid);
          if (!ok || th.epoch !== ns.gen) {
            if (p.phase === "live") p.phase = "closing";
            raise(th.epoch !== ns.gen ? err("fatal", "aborted") : err("fatal", "importFailed"));
          }
          p.sid = `N${ns.nextSid++}`;
          // session/close then created.close(): the writer must exit before its database is written.
          p.phase = "closing";
          th.pc = "importExit";
          if (mutate === "import-skips-writer-exit") importDone(ns, th);
        });
        respond("ImportSessionNew", live(s, th0.pid));
        break;
      }
      case "importExit":
        if (proc(s, th0.pid).phase === "exited") push("ImportWriterExited", (ns, th) => importDone(ns, th));
        break;
      case "waitStopping":
        if (mutate === "skip-await-stopping" || th0.waitFor.every((pid) => proc(s, pid).phase === "exited")) {
          push("StoppingSettled", (ns, th) => {
            if (th.epoch !== ns.gen) raise(err("fatal", "aborted"));
            openMain(ns, th);
          });
        }
        break;
      case "mainOpen":
        push("AgyOpened", (ns, th) => {
          if (ns.opening === th.pid) ns.opening = null;
          const p = proc(ns, th.pid);
          if (th.epoch !== ns.gen) { p.phase = "closing"; raise(err("fatal", "aborted")); }
          p.phase = "live";
          ns.conn = th.pid;
          const resumeId = th.restored?.sid ?? th.importedSession;
          th.resumeId = resumeId;
          if (resumeId) {
            const other = ns.procs.find((q) => q.pid !== p.pid && q.sid === resumeId && q.phase !== "exited");
            if (other) violate(ns, "INV_SINGLE_WRITER", `session/resume ${resumeId} on ${p.pid} while ${other.pid} is ${other.phase}`);
            p.sid = resumeId;
          }
          th.pc = "mainSession";
        });
        break;
      case "mainSession": {
        const alive = live(s, th0.pid);
        const ok = (ns, th) => {
          if (th.epoch !== ns.gen) { ns.threads = ns.threads.filter((t) => t.tid !== th.tid); return; }
          const p = proc(ns, th.pid);
          if (!th.resumeId) p.sid = `N${ns.nextSid++}`;
          ns.sessionId = p.sid;
          ns.configuration = ns.requests[th.rid].cfg;
          ns.selection = ns.requests[th.rid].sel;
          p.cfg = ns.configuration;
          p.sel = ns.selection;
          afterSession(ns, th);
        };
        const fail = (code) => (ns, th) => {
          const p = proc(ns, th.pid);
          const fallback = mutate === "fallback-on-any-error" ? !!th.restored
            : mutate === "never-fallback" ? false
            : !!th.restored && code === -32002;
          // The error classification point: only -32002 on a checkpoint resume rebuilds from Pi history.
          if (fallback !== (!!th.restored && code === -32002)) {
            violate(ns, "INV_RESUME_FALLBACK", `resume of ${th.resumeId} failed with ${code} and ${fallback ? "fell back to import" : "surfaced without fallback"}`);
          }
          if (!fallback) raise(err("fatal", code === -32002 ? "resume32002" : "resumeError"));
          if (mutate === "fallback-leaks-agy") {
            restartAfterFallback(ns, th, mutate);
            return;
          }
          if (p.phase === "live") p.phase = "closing";
          th.pc = "fallbackExit";
        };
        if (!alive) push("SessionRequestRejected", fail("closed"));
        else {
          push("SessionOk", ok);
          if (s.budget.resumeErrs > 0) {
            const spend = (fn) => (ns, th) => { ns.budget.resumeErrs--; fn(ns, th); };
            if (th0.resumeId && th0.restored) push("Resume-32002", spend(fail(-32002)));
            push("SessionError-32603", spend(fail(-32603)));
          }
        }
        break;
      }
      case "fallbackExit":
        if (proc(s, th0.pid).phase === "exited") {
          push("FallbackAgyExited", (ns, th) => {
            if (th.epoch !== ns.gen) { ns.threads = ns.threads.filter((t) => t.tid !== th.tid); return; }
            restartAfterFallback(ns, th, mutate);
          });
        }
        break;
      case "awaitPrompt":
        if (!live(s, th0.pid)) {
          // transport close() rejects the sent prompt with an AbortError
          push("PromptRejectedByClose", (ns, th) => promptFailed(ns, th, err("fatal", "connClosed")));
        }
        break;
      default:
        throw new Error(`unknown pc ${th0.pc}`);
    }
  }
}

function importDone(s, th) {
  const p = proc(s, th.pid);
  if (th.epoch !== s.gen) raise(err("fatal", "aborted"));
  if (runAborted(s, s.requests[th.rid].run)) raise(err("fatal", "aborted"));
  s.conn = null;
  th.importedSession = p.sid;
  th.importedLength = th.boundary;
  mainBegin(s, th);
}

function restartAfterFallback(s, th, mutate) {
  s.conn = null;
  s.stream = null;
  th.pid = null;
  startSync(s, th, true, mutate);
}

function promptFailed(s, th, e) {
  s.threads = s.threads.filter((t) => t.tid !== th.tid);
  const p = proc(s, th.pid);
  if (p) p.prompt = false;
  if (th.epoch === s.gen && s.promptResp?.tid === th.tid) reset(s, e, s.mutate);
}

// Native agy events for the prompt in flight, transport permission checks, and process exits.
function nativeTransitions(s, cfg, out) {
  const mutate = cfg.mutate;
  const pr = s.promptResp;
  const th0 = pr && s.threads.find((t) => t.tid === pr.tid);
  if (pr && th0 && live(s, pr.pid)) {
    // transport.ts session/request_permission for a Pi tool, then the MCP tools/call
    if (s.budget.tools > 0 && s.stream !== null && s.tools.length === 0) {
      const ns = clone(s);
      ns.budget.tools--;
      const id = `x${ns.nextTok++}`;
      ns.tools.push({ id, pid: pr.pid, emitted: false });
      ns.callbacks = ns.callbacks.filter((c) => c.state === "pending");
      ns.callbacks.push({ id, pid: pr.pid, state: "pending" });
      // emitTool()
      const tool = ns.tools[0];
      tool.emitted = true;
      ns.toolDelivered = true;
      terminal(ns, "toolUse", undefined, `T:${id}`);
      out.push({ action: `AgyCallsTool(${pr.pid},${id})`, state: ns });
    }
    // prompt resolves end_turn; start() resumes after `await sent; await queue`
    {
      const ns = clone(s);
      const th = ns.threads.find((t) => t.tid === pr.tid);
      ns.threads = ns.threads.filter((t) => t.tid !== th.tid);
      proc(ns, pr.pid).prompt = false;
      if (th.epoch === ns.gen && ns.promptResp?.tid === th.tid) {
        ns.promptResp = null;
        if (ns.tools.length || ns.stream === null) reset(ns, err("fatal", "finishedWhileToolPending"), mutate);
        else {
          ns.prompting = false;
          ns.promptUsage = 0;
          terminal(ns, "stop", undefined, `A${ns.nextTok++}`);
        }
      }
      out.push({ action: `AgyEndTurn(${pr.pid})`, state: ns });
    }
    if (s.budget.fails > 0) {
      for (const kind of ["retryable", "overflow", "fatal"]) {
        const ns = clone(s);
        ns.budget.fails--;
        const th = ns.threads.find((t) => t.tid === pr.tid);
        const e = kind === "overflow" && ns.toolDelivered ? err("fatal", "overBudgetAfterTool")
          : err(kind, kind === "retryable" ? "529" : kind === "overflow" ? "contextOverflow" : "aborted");
        promptFailed(ns, th, e);
        out.push({ action: `AgyPromptFails(${pr.pid},${kind})`, state: ns });
      }
    }
  }
  // session/request_permission probes on every live worker: its own or another session ID, a Pi tool or a foreign one.
  for (const p of s.procs) {
    if (p.phase !== "live" || p.writer) continue;
    for (const sid of [p.sid, "other"]) {
      for (const owned of [true, false]) {
        // transport.ts decision: a pending session/prompt for params.sessionId, and an owned Pi tool.
        const activePrompt = mutate === "permission-ignores-prompt" ? true
          : p.prompt && (mutate === "permission-ignores-session" || sid === p.sid);
        const allow = activePrompt && (mutate === "permission-ignores-tool-owner" || owned);
        // Independent check against the bridge: the grant must be for this connection's in-flight prompt.
        const prompted = p.pid === s.conn && s.promptResp?.pid === p.pid && sid === s.sessionId
          && s.threads.some((t) => t.pc === "awaitPrompt" && t.pid === p.pid);
        if (allow && !(owned && prompted)) {
          const ns = clone(s);
          violate(ns, "INV_PERMISSION", `${p.pid} granted ${owned ? "a Pi" : "a foreign"} tool for session ${sid} (prompt in flight: ${prompted})`);
          out.push({ action: `AgyRequestsPermission(${p.pid},${sid},owned=${owned})`, state: ns });
        }
      }
    }
  }
  // agy crash: stdout closes, transport close() rejects every pending request
  if (s.budget.crashes > 0 && s.conn && live(s, s.conn)) {
    const ns = clone(s);
    ns.budget.crashes--;
    proc(ns, ns.conn).phase = "exited";
    out.push({ action: `AgyCrashes(${s.conn})`, state: ns });
  }
  for (const p of s.procs) {
    if (p.phase !== "closing") continue;
    const ns = clone(s);
    proc(ns, p.pid).phase = "exited";
    ns.stopping = ns.stopping.filter((pid) => pid !== p.pid);
    out.push({ action: `AgyExits(${p.pid})`, state: ns });
  }
}

// Pi agent loop (pi-coding-agent agent-session.ts) driving antigravity.ts handlers.
function issueRequest(s) {
  const rid = s.nextRid++;
  const ctx = [...s.pi.ctx];
  const tailId = resultId(ctx.at(-1));
  const owed = tailId !== null && s.pi.owed === tailId;
  s.requests[rid] = {
    run: s.pi.run, ctx, cfg: s.pi.cfg, sel: s.pi.sel, owed, afterTool: tailId !== null && !owed,
    followsTool: s.prompting && s.toolDelivered, origPrompt: s.promptUsage, origRev: s.streamRev, result: null,
  };
  s.threads.push({
    tid: s.nextTid++, rid, pc: "payload", startedGen: s.gen, startedPrompt: s.promptUsage, startedRev: s.streamRev,
    followsTool: s.prompting && s.toolDelivered,
  });
  s.pi.rid = rid;
  s.pi.phase = "wait";
}

// bridge.settle() on agent_settled
function settle(s, mutate) {
  s.interrupted = null;
  if (s.prompting && s.stream === null) reset(s, err("fatal", "stoppedWhilePending"), mutate);
}

// bridge.rebase() on session_compact; Pi keeps the tool round after the summary.
function compact(s, mutate) {
  const id = resultId(s.pi.ctx.at(-1));
  const parked = s.callbacks.some((c) => c.id === id && c.state === "pending");
  const owed = id !== null && (parked || s.pi.owed === id) ? id : null;
  reset(s, undefined, mutate);
  if (mutate !== "rebase-drops-tool") s.rebased = s.interrupted?.id ?? (mutate === "rebase-drops-kept-tool" ? null : s.rebased);
  s.interrupted = null;
  s.budget.compacts--;
  s.pi.ctx = [`S${s.nextTok++}`, `T:${id}`, `R:${id}`];
  s.pi.owed = owed;
}

function endRun(s, mutate) {
  s.pi.phase = "idle";
  s.pi.owed = null;
  s.pi.tool = null;
  settle(s, mutate);
}

function piTransitions(s, cfg, out) {
  const mutate = cfg.mutate;
  const pi = s.pi;
  const gc = (ns) => {
    for (const rid of Object.keys(ns.requests)) {
      if (Number(rid) !== ns.pi.rid && !ns.threads.some((t) => t.rid === Number(rid))) delete ns.requests[rid];
    }
  };
  const push = (action, fn) => { const ns = clone(s); fn(ns); gc(ns); out.push({ action, state: ns }); };
  if (pi.phase === "idle" && s.budget.navigates > 0) {
    // session_tree: bridge.reset() (exported, clears rebasedTool), then Pi moves to another leaf.
    const lastResult = pi.ctx.findLastIndex((m) => roleOf(m) === "toolResult");
    for (const ctx of [[], ...(lastResult >= 0 ? [pi.ctx.slice(0, lastResult + 1)] : [])]) {
      push(`PiNavigatesTree(${ctx.at(-1) ?? "root"})`, (ns) => {
        ns.budget.navigates--;
        if (mutate === "tree-navigation-rebases") {
          reset(ns, undefined, mutate);
          ns.rebased = ns.interrupted?.id ?? ns.rebased;
          ns.interrupted = null;
        } else {
          ns.rebased = null;
          reset(ns, undefined, mutate);
        }
        if (ns.rebased !== null) violate(ns, "INV_TREE_CLEARS_REBASE", `session_tree kept rebasedTool ${ns.rebased} for another branch`);
        ns.pi.ctx = ctx;
        ns.pi.owed = null;
      });
    }
  }
  if (pi.phase === "idle" && s.budget.users > 0) {
    const variants = [["same", () => {}]];
    if (s.budget.selChanges > 0 && s.pi.ctx.length) variants.push(["model", (ns) => { ns.budget.selChanges--; ns.pi.sel = ns.pi.sel === "s1" ? "s2" : "s1"; }]);
    if (s.budget.cfgChanges > 0 && s.pi.ctx.length) variants.push(["prompt", (ns) => { ns.budget.cfgChanges--; ns.pi.cfg = ns.pi.cfg === "c1" ? "c2" : "c1"; }]);
    for (const [label, change] of variants) {
      push(`PiUserTurn(${label})`, (ns) => {
        change(ns);
        ns.budget.users--;
        ns.pi.run++;
        ns.pi.ctx.push(`U${ns.nextTok++}`);
        ns.pi.owed = null;
        issueRequest(ns);
      });
    }
  }
  if (pi.phase === "wait") {
    const req = s.requests[pi.rid];
    if (req?.result) {
      push(`PiReceives(${req.result.stop}${req.result.err ? `:${req.result.err.code}` : ""})`, (ns) => {
        const r = req.result;
        ns.pi.rid = 0;
        if (r.stop === "toolUse") {
          ns.pi.ctx.push(r.token);
          ns.pi.owed = null;
          ns.pi.tool = r.token.slice(2);
          ns.pi.phase = "tool";
        } else if (r.stop === "stop") {
          ns.pi.ctx.push(r.token);
          endRun(ns, mutate);
        } else if (r.stop === "error" && r.err.kind === "retryable" && ns.budget.retries > 0) {
          ns.pi.phase = "retry";
        } else if (r.stop === "error" && r.err.kind === "overflow" && ns.budget.retries > 0 && ns.budget.compacts > 0
          && resultId(ns.pi.ctx.at(-1))) {
          compact(ns, mutate);
          ns.pi.phase = "retry";
        } else {
          endRun(ns, mutate);
        }
      });
    }
  }
  if (pi.phase === "tool") {
    push("PiToolDone", (ns) => { ns.pi.ctx.push(`R:${ns.pi.tool}`); ns.pi.phase = "ready"; });
  }
  if (pi.phase === "ready" || pi.phase === "retry") {
    const spend = (ns) => { if (ns.pi.phase === "retry") ns.budget.retries--; };
    push("PiRequests", (ns) => { spend(ns); issueRequest(ns); });
    if (s.budget.compacts > 0 && resultId(pi.ctx.at(-1))) {
      push("PiCompactsThenRequests", (ns) => { spend(ns); compact(ns, mutate); issueRequest(ns); });
    }
  }
  if (s.budget.aborts > 0 && ["wait", "tool", "ready", "retry"].includes(pi.phase)) {
    push("PiAborts", (ns) => {
      ns.budget.aborts--;
      ns.pi.abortedRun = ns.pi.run;
      if (ns.abortRun === ns.pi.run) reset(ns, err("fatal", "aborted"), mutate);
      if (ns.pi.phase !== "wait") endRun(ns, mutate);
    });
  }
}

function checkState(s) {
  for (const c of s.callbacks) {
    if (c.state !== "pending") continue;
    if (!(c.pid === s.conn && s.prompting && s.tools.some((t) => t.id === c.id))) {
      violate(s, "INV_CALLBACK_SETTLED", `MCP call ${c.id} on ${c.pid} is still parked after its turn ended`);
    }
  }
  for (const p of s.procs) {
    if (p.phase !== "live" && p.phase !== "opening") continue;
    if (p.pid !== s.conn && !s.threads.some((t) => t.pid === p.pid)) {
      violate(s, "INV_NO_ORPHAN_AGY", `${p.pid} (${p.phase}, ${p.sid}) is neither the connection nor owned by a start()`);
    }
  }
  const bySid = new Map();
  for (const p of s.procs) {
    if (!p.sid || p.phase === "exited") continue;
    bySid.set(p.sid, [...(bySid.get(p.sid) ?? []), p.pid]);
  }
  for (const [sid, pids] of bySid) {
    if (pids.length > 1) violate(s, "INV_SINGLE_WRITER", `native session ${sid} is open in ${pids.join(", ")}`);
  }
}

function checkQuiescent(s) {
  if (s.pi.phase !== "idle" || s.threads.length) {
    violate(s, "INV_STREAM_CONVERGES", `no step enabled while Pi is ${s.pi.phase} with ${s.threads.length} suspended start()`);
  }
}

function successors(s, cfg) {
  const out = [];
  threadTransitions(s, cfg, out);
  nativeTransitions(s, cfg, out);
  piTransitions(s, cfg, out);
  for (const o of out) {
    // Drop exited processes nobody references, to keep the state space finite.
    o.state.procs = o.state.procs.filter((p) => p.phase !== "exited" || p.pid === o.state.conn
      || o.state.threads.some((t) => t.pid === p.pid || t.waitFor?.includes(p.pid)));
    for (const t of o.state.threads) if (t.waitFor) t.waitFor = t.waitFor.filter((pid) => o.state.procs.some((p) => p.pid === pid && p.phase !== "exited"));
    o.state.callbacks = o.state.callbacks.filter((c) => c.state === "pending");
    checkState(o.state);
  }
  return out;
}

function runBFS(modeName, mutate) {
  const cfg = { ...MODES[modeName], mutate };
  const t0 = Date.now();
  const init = initialState(cfg);
  init.mutate = mutate;
  // Queued states are stored as their JSON key; violating states are recorded but not expanded.
  const seen = new Set([JSON.stringify(init)]);
  const queue = [...seen];
  const parent = [-1], actions = [""];
  let head = 0, transitions = 0;
  const first = new Map();
  const traceOf = (i, last) => {
    const steps = last ? [last] : [];
    for (; i > 0; i = parent[i]) steps.push(actions[i]);
    return steps.reverse();
  };
  while (head < queue.length && head < MAX_STATES) {
    const index = head++;
    const s = JSON.parse(queue[index]);
    const next = successors(s, cfg);
    if (next.length === 0) {
      checkQuiescent(s);
      for (const v of s.violations) if (!first.has(v.code)) first.set(v.code, { detail: v.detail, trace: traceOf(index) });
    }
    for (const { action, state } of next) {
      transitions++;
      if (state.violations.length) {
        // The first trace per code in BFS order is a shortest one.
        for (const v of state.violations) if (!first.has(v.code)) first.set(v.code, { detail: v.detail, trace: traceOf(index, action) });
        continue;
      }
      const nk = JSON.stringify(state);
      if (seen.has(nk)) continue;
      seen.add(nk);
      parent.push(index);
      actions.push(action);
      queue.push(nk);
    }
  }
  return { mode: modeName, mutate, states: head, transitions, exhaustive: head === queue.length, ms: Date.now() - t0, violations: first };
}

function print(res) {
  console.log(`[${res.mode} | mutate=${res.mutate}] states=${res.states} transitions=${res.transitions} exhaustive=${res.exhaustive} time=${res.ms}ms`);
  if (!res.exhaustive) console.log(`  TRUNCATED: reached ${MAX_STATES} states`);
  for (const [code, info] of res.violations) {
    const known = res.mutate === "none" && FINDINGS[res.mode]?.includes(code);
    console.log(`  ${known ? "FINDING" : "FAIL"} ${code}: ${info.detail}`);
    info.trace.forEach((a, i) => console.log(`    ${i + 1}. ${a}`));
  }
  if (res.exhaustive && res.violations.size === 0) console.log("  PASS: all invariants held.");
}

const baselineOk = (res) => res.exhaustive
  && sameArr([...res.violations.keys()].sort(), [...(FINDINGS[res.mode] ?? [])].sort());

// Each mutation removes or reorders one guard of the code; `mode` is a mode with no FINDINGS.
const CASES = [
  { mutate: "skip-await-stopping", mode: "restored", expect: "INV_SINGLE_WRITER" },
  { mutate: "reset-forgets-stopping", mode: "lifecycle", expect: "INV_SINGLE_WRITER" },
  { mutate: "import-skips-writer-exit", mode: "lifecycle", expect: "INV_SINGLE_WRITER" },
  { mutate: "fallback-on-any-error", mode: "restored", expect: "INV_RESUME_FALLBACK" },
  { mutate: "never-fallback", mode: "restored", expect: "INV_RESUME_FALLBACK" },
  { mutate: "fallback-leaks-agy", mode: "restored", expect: "INV_NO_ORPHAN_AGY" },
  { mutate: "reuse-ignores-configuration", mode: "lifecycle", expect: "INV_CONFIG_MATCH" },
  { mutate: "keep-conn-on-model-change", mode: "lifecycle", expect: "INV_CONFIG_MATCH" },
  { mutate: "reset-skips-terminal", mode: "lifecycle", expect: "INV_STREAM_CONVERGES" },
  { mutate: "reset-allows-retry-after-tool", mode: "toolround", expect: "INV_NO_RETRY_AFTER_TOOL" },
  { mutate: "rebase-drops-tool", mode: "toolround", expect: "INV_REBASE_CONTINUES" },
  { mutate: "rebase-drops-kept-tool", mode: "rebase2", expect: "INV_REBASE_CONTINUES" },
  { mutate: "tree-navigation-rebases", mode: "tree", expect: "INV_TREE_CLEARS_REBASE" },
  { mutate: "reset-clears-rebased", mode: "toolround", expect: "INV_REBASE_CONTINUES" },
  { mutate: "keep-stale-rebased", mode: "toolround", expect: "INV_PROMPT_INPUT" },
  { mutate: "reset-skips-tool-rejection", mode: "toolround", expect: "INV_CALLBACK_SETTLED" },
  { mutate: "permission-ignores-prompt", mode: "lifecycle", expect: "INV_PERMISSION" },
  { mutate: "permission-ignores-session", mode: "lifecycle", expect: "INV_PERMISSION" },
  { mutate: "permission-ignores-tool-owner", mode: "lifecycle", expect: "INV_PERMISSION" },
];

if (MUTATIONS) {
  const baselines = new Map();
  let ok = true;
  for (const c of CASES) {
    if (!baselines.has(c.mode)) {
      const b = runBFS(c.mode, "none");
      baselines.set(c.mode, b);
      if (!b.exhaustive || b.violations.size) {
        console.log(`[mutations] baseline ${c.mode} is not clean; fix the model or move the case`);
        ok = false;
      }
    }
    const clean = baselines.get(c.mode).exhaustive && baselines.get(c.mode).violations.size === 0;
    const res = runBFS(c.mode, c.mutate);
    const others = [...res.violations.keys()].filter((k) => k !== c.expect);
    // CAUGHT: clean baseline, exhaustive run, and the violation set is exactly {expect}.
    const caught = clean && res.exhaustive && res.violations.has(c.expect) && others.length === 0;
    const steps = caught ? res.violations.get(c.expect).trace.length : "-";
    console.log(`[mutation] ${c.mutate} @${c.mode} expect=${c.expect} -> ${caught ? "CAUGHT" : "MISSED"} (steps=${steps}, states=${res.states}, exhaustive=${res.exhaustive}${others.length ? `, also=${others.join(",")}` : ""})`);
    if (!caught) ok = false;
  }
  if (!ok) process.exit(1);
  console.log(`MUTATIONS PASS: all ${CASES.length} single-guard variants caught.`);
} else {
  const modes = ONLY_MODE ? [ONLY_MODE] : Object.keys(MODES);
  let ok = true;
  for (const m of modes) {
    const res = runBFS(m, MUTATE);
    print(res);
    if (MUTATE === "none" ? !baselineOk(res) : !res.exhaustive || res.violations.size > 0) ok = false;
  }
  if (!ok) process.exit(1);
}
