#!/usr/bin/env node
/**
 * Explicit-state BFS model checker for config/pi/extensions/pi-custom/claude/bridge.ts
 * Synced to commit: 66605a8
 *
 * Usage:
 *   node .pi/skills/verify-claude-bridge/scripts/check.mjs
 *   node .pi/skills/verify-claude-bridge/scripts/check.mjs --self-test
 *   node .pi/skills/verify-claude-bridge/scripts/check.mjs --mode=full|dual [--mutate=<name>]
 */

const args = new Set(process.argv.slice(2));
const getArg = (prefix, fallback) => {
  const found = [...args].find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
};

const SELF_TEST = args.has("--self-test");
const SINGLE_MODE = getArg("--mode=", "");
const MUTATE = getArg("--mutate=", "none");
const MAX_STATES = Number(getArg("--max-states=", "500000"));

// Discrete history prefix DAG (monotone; no folding back to earlier turns):
//   H0 -> H0A (turn 1 result) -> H0A_U (turn 2 user) -> H0A_UA (turn 2 result)
//                                                    -> H0A_U1 (turn 2 toolCall gap) -> H0A_U2 (toolResult)
//   H0 -> H1  (main toolCall) -> H2  (pure toolResult)          -> H2A  (result)
//                             -> H2S (toolResult + steering)    -> H2SA (result)
//   H0 -> HF  (fork toolCall) -> HF2 (fork toolResult)          -> HF2A (result)
//   HD -> HDA (compacted / diverged history, unrelated prefix)
const PREFIX = {
  H0: ["H0"],
  H0A: ["H0", "H0A"],
  H0A_U: ["H0", "H0A", "H0A_U"],
  H0A_UA: ["H0", "H0A", "H0A_U", "H0A_UA"],
  H0A_U1: ["H0", "H0A", "H0A_U", "H0A_U1"],
  H0A_U2: ["H0", "H0A", "H0A_U", "H0A_U1", "H0A_U2"],
  H0A_U2A: ["H0", "H0A", "H0A_U", "H0A_U1", "H0A_U2", "H0A_U2A"],
  H1: ["H0", "H1"],
  H2: ["H0", "H1", "H2"],
  H2A: ["H0", "H1", "H2", "H2A"],
  H2S: ["H0", "H1", "H2S"],
  H2SA: ["H0", "H1", "H2S", "H2SA"],
  HF: ["H0", "HF"],
  HF2: ["H0", "HF", "HF2"],
  HF2A: ["H0", "HF", "HF2", "HF2A"],
  HD: ["HD"],
  HDA: ["HD", "HDA"],
};

const COMPLETED_HISTORY = {
  H0: "H0A",
  H0A_U: "H0A_UA",
  H0A_U2: "H0A_U2A",
  H2: "H2A",
  H2S: "H2SA",
  HF2: "HF2A",
  HD: "HDA",
};

function startsWith(incoming, base) {
  const a = PREFIX[incoming];
  const b = PREFIX[base];
  return a.length >= b.length && b.every((v, i) => a[i] === v);
}

function continuesPoint(point, incoming) {
  if (!startsWith(incoming, point.history)) return false;
  if (point.pending) {
    return (
      (point.history === "H1" && (incoming === "H2" || incoming === "H2S")) ||
      (point.history === "H0A_U1" && incoming === "H0A_U2") ||
      (point.history === "HF" && incoming === "HF2")
    );
  }
  return true;
}

function toolGapContinuationKind(owner, incoming) {
  if (owner.history === "H1" && incoming === "H2") return "pure";
  if (owner.history === "H1" && incoming === "H2S") return "steering";
  if (owner.history === "H0A_U1" && incoming === "H0A_U2") return "pure";
  if (owner.history === "HF" && incoming === "HF2") return "pure";
  return null;
}

function nextToolGapHistory(h, isMain) {
  if (h === "H0") return isMain ? "H1" : "HF";
  if (h === "H0A_U" && isMain) return "H0A_U1";
  return null;
}

function initialState() {
  return {
    nextQid: 1,
    nextSid: 1,
    generation: 0,
    mainGeneration: 0,
    compacts: 0,
    navigates: 0,
    pendingStarts: [],
    running: [],
    exiting: [],
    closing: {},
    saved: null,
    points: [],
    violations: [],
  };
}

function cloneState(s) {
  return {
    nextQid: s.nextQid,
    nextSid: s.nextSid,
    generation: s.generation,
    mainGeneration: s.mainGeneration,
    compacts: s.compacts,
    navigates: s.navigates,
    pendingStarts: s.pendingStarts.map((p) => ({ ...p })),
    running: s.running.map((q) => ({ ...q, gap: q.gap ? { ...q.gap } : null })),
    exiting: s.exiting.map((e) => ({ ...e, interrupted: e.interrupted ? { ...e.interrupted } : null })),
    closing: { ...s.closing },
    saved: s.saved ? { ...s.saved } : null,
    points: s.points.map((p) => ({ ...p })),
    violations: [...s.violations],
  };
}

function canonicalKey(s) {
  return JSON.stringify([
    s.nextQid,
    s.nextSid,
    s.generation,
    s.mainGeneration,
    s.compacts,
    s.navigates,
    s.pendingStarts,
    s.running,
    s.exiting,
    s.closing,
    s.saved,
    s.points,
    s.violations.map((v) => v.code),
  ]);
}

function recordViolation(s, code, detail) {
  if (!s.violations.some((v) => v.code === code)) {
    s.violations.push({ code, detail });
  }
}

function checkpoint(s, q, history, pending) {
  // claude/bridge.ts: checkpoint()
  const pt = {
    id: `${q.sessionId}@${history}:${pending ? "gap" : "done"}`,
    sessionId: q.sessionId,
    history,
    pending,
    answered: false,
  };
  s.saved = pt;
  s.points.push({ ...pt });
  if (s.points.length > 3) s.points.shift();
  return pt;
}

function settle(s, q) {
  // claude/bridge.ts: settle() (bridge.ts:348-354)
  if (!q.sessionId) return;
  if (q.expect === "gap" && q.recordedUses) {
    const previous = s.saved ? { ...s.saved } : null;
    const pt = checkpoint(s, q, q.history, true);
    q.gap = { pointId: pt.id, previous, history: q.history };
    q.expect = null;
  } else if (q.expect === "result" && q.recordedResults) {
    checkpoint(s, q, q.history, false);
    q.gap = null;
    q.expect = null;
  }
}

function release(s, q, mutate) {
  // claude/bridge.ts: release() (bridge.ts:320-325)
  const expectedTrackKey = q.sessionId && q.hasQuery ? q.sessionId : null;
  if (mutate !== "drop-closing-register" && expectedTrackKey && !q.closingKey) {
    q.closingKey = expectedTrackKey;
    s.closing[q.closingKey] = (s.closing[q.closingKey] ?? 0) + 1;
  }
  s.running = s.running.filter((x) => x.id !== q.id);
  if (q.hasQuery) {
    s.exiting.push({
      id: q.id,
      cliSessionId: q.cliSessionId,
      closingKey: q.closingKey ?? null,
      expectedClosingKey: expectedTrackKey,
      generation: q.generation,
      mainGeneration: q.mainGeneration,
      interrupted: q.interrupted ?? null,
    });
  }
}

function stopQuery(s, q, mutate) {
  // claude/bridge.ts: stop() (bridge.ts:356-371)
  if (q.stopped) return;
  q.stopped = true;
  if (q.gap && s.saved && s.saved.id === q.gap.pointId) {
    s.points = s.points.filter((p) => p.id !== q.gap.pointId);
    q.interrupted = q.gap;
    s.saved = q.gap.previous ? { ...q.gap.previous } : null;
  }
  release(s, q, mutate);
}

function checkStateInvariants(s) {
  // INV1: At most one active q.main in running
  const mains = s.running.filter((q) => q.main);
  if (mains.length > 1) {
    recordViolation(s, "INV1_MULTI_MAIN", `Multiple active q.main in running: ${mains.map((q) => q.id).join(", ")}`);
  }

  // INV2 (state form): At most one live or exiting CLI per cliSessionId
  const bySid = new Map();
  for (const q of s.running) {
    if (q.hasQuery) {
      const list = bySid.get(q.cliSessionId) ?? [];
      list.push(`running:${q.id}`);
      bySid.set(q.cliSessionId, list);
    }
  }
  for (const e of s.exiting) {
    const list = bySid.get(e.cliSessionId) ?? [];
    list.push(`exiting:${e.id}`);
    bySid.set(e.cliSessionId, list);
  }
  for (const [sid, owners] of bySid.entries()) {
    if (owners.length > 1) {
      recordViolation(s, "INV2_CONCURRENT_SAME_CLAUDE_SESSION", `Claude session ${sid} has multiple live/exiting CLIs: ${owners.join(", ")}`);
    }
  }

  // INV5: full key-set equality between s.closing and exiting CLIs that must be tracked
  const expectedClosing = {};
  for (const e of s.exiting) {
    if (e.expectedClosingKey) {
      expectedClosing[e.expectedClosingKey] = (expectedClosing[e.expectedClosingKey] ?? 0) + 1;
    }
  }
  const allKeys = new Set([...Object.keys(s.closing), ...Object.keys(expectedClosing)]);
  for (const k of allKeys) {
    const actual = s.closing[k] ?? 0;
    const expected = expectedClosing[k] ?? 0;
    if (actual !== expected || (k in s.closing && s.closing[k] <= 0)) {
      recordViolation(s, "INV5_CLOSING_DRIFT", `closing[${k}]=${actual}, expected=${expected}`);
    }
  }
}

function nextTransitions(s, cfg) {
  const { maxSpawned, maxPending, maxCompacts, maxNavigates, mutate } = cfg;
  const out = [];

  // 1. BeginStart: start() captures startedGeneration/startedMainGeneration and suspends at await onPayload/buildClaudeSystemPrompt
  if (s.pendingStarts.length < maxPending && s.nextQid <= maxSpawned) {
    const candidates = [
      { requester: "pi-main", side: false, history: "H0", config: "cfgA", label: "main(H0,cfgA)" },
      { requester: "pi-main", side: false, history: "H0A_U", config: "cfgA", label: "mainNext(H0A_U,cfgA)" },
      { requester: "pi-main", side: false, history: "H0A_U2", config: "cfgA", label: "mainNextGap(H0A_U2,cfgA)" },
      { requester: "pi-main", side: false, history: "H2", config: "cfgA", label: "mainPureRes(H2,cfgA)" },
      { requester: "pi-main", side: false, history: "H2S", config: "cfgA", label: "mainSteerRes(H2S,cfgA)" },
      { requester: "pi-main", side: false, history: "H2", config: "cfgB", label: "mainCfgChange(H2,cfgB)" },
      { requester: "pi-main", side: false, history: "HF2", config: "cfgB", label: "sameReqFork(HF2,cfgB)" },
      { requester: "pi-main", side: false, history: "HD", config: "cfgA", label: "mainDiverged(HD,cfgA)" },
      { requester: "other", side: false, history: "H0", config: "cfgA", label: "otherFork(H0,cfgA)" },
      { requester: "other", side: false, history: "HF2", config: "cfgB", label: "otherFork(HF2,cfgB)" },
    ];
    for (const c of candidates) {
      if (s.pendingStarts.some((p) => p.requester === c.requester && p.side === c.side && p.history === c.history && p.config === c.config)) {
        continue;
      }
      if (c.history === "H0A_U" && s.saved?.history !== "H0A" && !s.points.some((pt) => pt.history === "H0A")) continue;
      if (c.history === "H0A_U2" && !s.running.some((q) => q.history === "H0A_U1") && s.saved?.history !== "H0A_U1") continue;
      if ((c.history === "H2" || c.history === "H2S") && !s.running.some((q) => q.history === "H1") && s.saved?.history !== "H1") continue;
      if (c.history === "HF2" && !s.running.some((q) => q.history === "HF" && q.requester === c.requester)) continue;
      if (c.history === "HD" && s.running.length === 0 && !s.saved && s.compacts === 0) continue;
      if (c.requester === "other" && c.history === "H0" && s.running.length === 0 && !s.saved) continue;

      const ns = cloneState(s);
      ns.pendingStarts.push({
        requester: c.requester,
        side: c.side,
        history: c.history,
        config: c.config,
        startedGeneration: s.generation,
        startedMainGeneration: s.mainGeneration,
        startedCompacts: s.compacts,
      });
      out.push({ action: `BeginStart(${c.label})`, state: ns });
    }
  }

  // 2. CompleteStart: start() resumes after await onPayload / buildClaudeSystemPrompt
  for (let i = 0; i < s.pendingStarts.length; i++) {
    const p = s.pendingStarts[i];
    const ns = cloneState(s);
    ns.pendingStarts.splice(i, 1);

    // generation check (bridge.ts:586)
    if (p.startedGeneration !== ns.generation) {
      out.push({ action: `CompleteStart(${p.requester},${p.history},${p.config}) -> rejected(gen)`, state: ns });
      continue;
    }

    const isMainSession = !p.side && p.requester === "pi-main";
    const owner = p.side
      ? undefined
      : ns.running.find((q) => q.phase === "tool_gap" && q.requester === p.requester && startsWith(p.history, q.history));

    // tool-gap reuse (bridge.ts:607-622):
    //   - pure tool results: synchronous attach + MCP release + expect={gap:false}
    //   - steering input: attach + await owner.input.push() (phase="reattaching"), expect=undefined
    const reuseKind = owner && owner.config === p.config ? toolGapContinuationKind(owner, p.history) : null;
    if (reuseKind === "pure") {
      owner.phase = "streaming";
      owner.history = p.history;
      owner.expect = owner.main ? "result" : null;
      owner.recordedResults = false;
      checkStateInvariants(ns);
      out.push({ action: `CompleteStart(${p.requester},${p.history},${p.config}) -> reusePure(${owner.id})`, state: ns });
      continue;
    }
    if (reuseKind === "steering") {
      owner.phase = "reattaching"; // suspended at await owner.input.push()
      owner.history = p.history;
      owner.expect = null;
      checkStateInvariants(ns);
      out.push({ action: `CompleteStart(${p.requester},${p.history},${p.config}) -> reattachSteer(${owner.id})`, state: ns });
      continue;
    }

    // compact() guard for non-owner main-session starts (bridge.ts:625-627)
    if (mutate !== "drop-compact-throw" && !owner && isMainSession && ns.mainGeneration !== p.startedMainGeneration) {
      out.push({ action: `CompleteStart(${p.requester},${p.history},${p.config}) -> rejected(mainGen)`, state: ns });
      continue;
    }

    // INV4a-strict: a pre-compaction !owner main-session start must be rejected after compact()
    if (!owner && isMainSession && p.startedCompacts < ns.compacts) {
      recordViolation(
        ns,
        "INV4A_STALE_PRE_COMPACT_NOT_REJECTED",
        `Pre-compaction !owner main-session start (${p.history}) was not rejected after compact()`,
      );
    }

    const mainBefore = ns.running.find((q) => q.main);
    const isForkConfigRebuild = Boolean((owner && !owner.main && owner.config !== p.config) || p.requester === "other");

    // owner / stale.main cleanup (bridge.ts:628-633)
    if (owner) {
      if (mutate === "stop-all-on-owner") {
        for (const q of [...ns.running]) if (q.phase === "tool_gap") stopQuery(ns, q, mutate);
      } else {
        stopQuery(ns, owner, mutate);
      }
    } else if (isMainSession) {
      if (mutate !== "no-stale-main-cleanup") {
        for (const stale of [...ns.running]) {
          if (stale.main && stale.phase === "tool_gap") stopQuery(ns, stale, mutate);
        }
      }
    }

    // INV3: fork config-change rebuild must never stop main query
    if (isForkConfigRebuild && mainBefore && !ns.running.some((q) => q.id === mainBefore.id)) {
      recordViolation(
        ns,
        "INV3_FORK_STOPPED_MAIN",
        `Fork config-change rebuild (${p.requester},${p.history},${p.config}) stopped main query ${mainBefore.id}`,
      );
    }

    // INV4b: diverged main-session request must not leave an idle (tool-gap) pre-divergence q.main
    if (isMainSession && p.history === "HD") {
      const zombieMain = ns.running.find((q) => q.main && q.phase === "tool_gap" && !startsWith(p.history, q.history));
      if (zombieMain) {
        recordViolation(
          ns,
          "INV4B_ZOMBIE_TOOLGAP_MAIN",
          `Diverged main-session request (${p.history},${p.config}) left tool-gap q.main=${zombieMain.id} (history=${zombieMain.history}) in running`,
        );
      }
    }

    if (ns.nextQid > maxSpawned) continue;

    // main role election (bridge.ts:635)
    const mainGenMatches = mutate === "drop-main-gen-election" ? true : ns.mainGeneration === p.startedMainGeneration;
    const singleMainOk = mutate === "no-single-main-guard" ? true : !ns.running.some((q) => q.main);
    const main = isMainSession && mainGenMatches && singleMainOk;

    // INV4a-main: pre-compaction start must never register as q.main after compact()
    if (main && p.startedCompacts < ns.compacts) {
      recordViolation(
        ns,
        "INV4A_PRE_COMPACT_ZOMBIE_MAIN",
        `Pre-compaction start (${p.history}) resumed after compact() and registered as q.main`,
      );
    }

    // resume vs fork selection (bridge.ts:645-649)
    let fork = false;
    const closingBlocked = mutate === "no-closing-guard" ? false : Boolean(ns.saved && ns.closing[ns.saved.sessionId]);
    let point = main && ns.saved && continuesPoint(ns.saved, p.history) && !closingBlocked ? ns.saved : null;
    if (!point) {
      fork = true;
      point = [...ns.points].reverse().find((c) => continuesPoint(c, p.history)) ?? null;
    }

    let resume = undefined;
    if (point) resume = point.sessionId;
    else fork = false;

    const inPlaceResume = Boolean(resume && !fork);
    const cliSessionId = inPlaceResume ? resume : `S${ns.nextSid++}`;

    // INV2 (action form): never in-place resume while old CLI is still running or exiting
    if (inPlaceResume) {
      const activeOld = ns.running.find((q) => q.hasQuery && q.cliSessionId === resume);
      const exitingOld = ns.exiting.find((e) => e.cliSessionId === resume);
      if (activeOld || exitingOld) {
        recordViolation(
          ns,
          "INV2_INPLACE_RESUME_BEFORE_EXIT",
          `In-place resume of ${resume} while ${activeOld ? `running:${activeOld.id}` : `exiting:${exitingOld.id}`} has not exited`,
        );
      }
    }

    const qid = `Q${ns.nextQid++}`;
    ns.running.push({
      id: qid,
      main,
      replay: p.side,
      requester: p.requester,
      history: p.history,
      config: p.config,
      phase: "awaiting_account",
      sessionId: resume ?? null,
      cliSessionId,
      hasQuery: true,
      closingKey: null,
      stopped: false,
      generation: ns.generation,
      mainGeneration: ns.mainGeneration,
      expect: null,
      recordedUses: false,
      recordedResults: false,
      gap: null,
      interrupted: null,
    });

    checkStateInvariants(ns);
    out.push({
      action: `CompleteStart(${p.requester},${p.history},${p.config}) -> spawn ${qid}(main=${main},resume=${resume ?? "none"},fork=${fork},cli=${cliSessionId})`,
      state: ns,
    });
  }

  // 3. Per-running-query transitions
  for (let i = 0; i < s.running.length; i++) {
    const q = s.running[i];

    // 3a. await accountInfo() -> streaming + system/init
    if (q.phase === "awaiting_account") {
      const ns = cloneState(s);
      ns.running[i].phase = "streaming";
      ns.running[i].sessionId = ns.running[i].cliSessionId;
      checkStateInvariants(ns);
      out.push({ action: `AccountInfoAndInit(${q.id}, sid=${q.cliSessionId})`, state: ns });
    }

    // 3b. await owner.input.push() completes -> streaming (bridge.ts:615-621)
    if (q.phase === "reattaching") {
      const ns = cloneState(s);
      ns.running[i].phase = "streaming";
      checkStateInvariants(ns);
      out.push({ action: `ReattachFinish(${q.id})`, state: ns });
    }

    // 3c. ToolGap (message_stop with toolCall): enters tool_gap; checkpoint waits on SDK assistant echo if not yet received (bridge.ts:481-486)
    const gapHist = q.phase === "streaming" && q.sessionId ? nextToolGapHistory(q.history, q.main) : null;
    if (gapHist) {
      const ns = cloneState(s);
      const nq = ns.running[i];
      nq.history = gapHist;
      if (nq.main) {
        nq.expect = "gap";
        settle(ns, nq);
      }
      nq.phase = "tool_gap";
      if (nq.replay) stopQuery(ns, nq, mutate);
      checkStateInvariants(ns);
      out.push({ action: `ToolGap(${q.id}, hist=${gapHist})`, state: ns });
    }

    // 3d. SDK assistant echo records tool_use and triggers settle() (bridge.ts:509-511)
    if (
      q.main &&
      q.sessionId &&
      !q.recordedUses &&
      (q.phase === "tool_gap" || (q.phase === "streaming" && (q.history === "H0" || q.history === "H0A_U")))
    ) {
      const ns = cloneState(s);
      const nq = ns.running[i];
      nq.recordedUses = true;
      settle(ns, nq);
      checkStateInvariants(ns);
      out.push({ action: `SdkAssistantEcho(${q.id})`, state: ns });
    }

    // 3e. SDK user tool_result echo triggers settle() for expect={gap:false} (bridge.ts:504-506)
    if (q.main && q.sessionId && q.phase === "streaming" && q.expect === "result" && !q.recordedResults) {
      const ns = cloneState(s);
      const nq = ns.running[i];
      nq.recordedResults = true;
      settle(ns, nq);
      checkStateInvariants(ns);
      out.push({ action: `SdkUserResultEcho(${q.id})`, state: ns });
    }

    // 3f. Normal completion (result): appends assistant output to q.history before checkpoint (bridge.ts:526-531)
    if (q.phase === "streaming" && q.sessionId) {
      const ns = cloneState(s);
      const nq = ns.running[i];
      nq.history = COMPLETED_HISTORY[nq.history] ?? nq.history;
      if (nq.main && nq.sessionId) checkpoint(ns, nq, nq.history, false);
      nq.stopped = true;
      release(ns, nq, mutate);
      checkStateInvariants(ns);
      out.push({ action: `CompleteResult(${q.id}, hist=${nq.history})`, state: ns });
    }

    // 3g. Abort / Error (possible in awaiting_account, reattaching, streaming, or tool_gap)
    {
      const ns = cloneState(s);
      stopQuery(ns, ns.running[i], mutate);
      checkStateInvariants(ns);
      out.push({ action: `AbortOrError(${q.id})`, state: ns });
    }
  }

  // 4. CliExit -> exited(q) + reanchor(q) (bridge.ts:328-334, 550-557)
  for (let i = 0; i < s.exiting.length; i++) {
    const e = s.exiting[i];
    const ns = cloneState(s);
    ns.exiting.splice(i, 1);
    if (e.closingKey) {
      if (ns.closing[e.closingKey] > 1) {
        if (mutate !== "drop-closing-decrement") ns.closing[e.closingKey]--;
      } else {
        if (mutate !== "drop-closing-delete") delete ns.closing[e.closingKey];
      }
    }
    const reanchorMainGenOk = mutate === "drop-reanchor-main-gen" ? true : e.mainGeneration === ns.mainGeneration;
    if (e.interrupted && e.generation === ns.generation && reanchorMainGenOk && e.cliSessionId) {
      const prevId = e.interrupted.previous?.id ?? null;
      const curId = ns.saved?.id ?? null;
      if (prevId === curId) {
        if (e.mainGeneration !== ns.mainGeneration) {
          recordViolation(
            ns,
            "INV4C_STALE_REANCHOR_AFTER_COMPACT",
            `Interrupted pre-compaction CLI ${e.id} reanchored saved after compact()`,
          );
        }
        const pt = {
          id: `${e.cliSessionId}@${e.interrupted.history}:answered`,
          sessionId: e.cliSessionId,
          history: e.interrupted.history,
          pending: false,
          answered: true,
        };
        ns.saved = pt;
        ns.points.push({ ...pt });
        if (ns.points.length > 3) ns.points.shift();
      }
    }
    checkStateInvariants(ns);
    out.push({ action: `CliExit(${e.id}, sid=${e.cliSessionId})`, state: ns });
  }

  // 5. Compact() (bridge.ts:798-801) — also reachable when only exiting CLIs remain
  if (s.compacts < maxCompacts && (s.running.length > 0 || s.pendingStarts.length > 0 || s.exiting.length > 0)) {
    const ns = cloneState(s);
    ns.compacts++;
    if (mutate !== "drop-compact-main-bump") ns.mainGeneration++;
    for (const q of [...ns.running]) if (q.main) stopQuery(ns, q, mutate);
    checkStateInvariants(ns);
    out.push({ action: "Compact()", state: ns });
  }

  // 6. Navigate() (bridge.ts:802-805) — also reachable when only exiting CLIs remain
  if (s.navigates < maxNavigates && (s.running.length > 0 || s.pendingStarts.length > 0 || s.exiting.length > 0)) {
    const ns = cloneState(s);
    ns.navigates++;
    ns.generation++;
    for (const q of [...ns.running]) stopQuery(ns, q, mutate);
    checkStateInvariants(ns);
    out.push({ action: "Navigate()", state: ns });
  }

  return out;
}

function runBFS(mode, mutate, stopOnCode = null) {
  const cfg = {
    maxSpawned: mode === "dual" ? 2 : 3,
    maxPending: mode === "dual" ? 2 : 1,
    maxCompacts: 1,
    maxNavigates: mode === "dual" ? 0 : 1,
    mutate,
  };

  const startTime = Date.now();
  const init = initialState();
  const visited = new Set([canonicalKey(init)]);
  const queue = [{ state: init, trace: [] }];
  let head = 0;

  const firstViolationByCode = new Map();
  let explored = 0;
  let transitions = 0;

  while (head < queue.length && explored < MAX_STATES) {
    const { state, trace } = queue[head++];
    explored++;

    for (const v of state.violations) {
      if (!firstViolationByCode.has(v.code)) {
        firstViolationByCode.set(v.code, { detail: v.detail, trace });
      }
    }
    if (stopOnCode && firstViolationByCode.has(stopOnCode)) break;

    for (const { action, state: next } of nextTransitions(state, cfg)) {
      transitions++;
      const key = canonicalKey(next);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ state: next, trace: [...trace, action] });
      }
    }
  }

  return {
    mode,
    mutate,
    explored,
    transitions,
    exhaustive: head === queue.length,
    elapsedMs: Date.now() - startTime,
    violations: firstViolationByCode,
  };
}

function printResult(res) {
  console.log(`[${res.mode} | mutate=${res.mutate}] states=${res.explored} transitions=${res.transitions} exhaustive=${res.exhaustive} time=${res.elapsedMs}ms`);
  if (!res.exhaustive) {
    console.log(`  TRUNCATED: reached state limit (${MAX_STATES}) before exhausting state space.`);
  } else if (res.violations.size === 0) {
    console.log("  PASS: all invariants held.");
  }
  for (const [code, info] of res.violations.entries()) {
    console.log(`  FAIL ${code}: ${info.detail}`);
    info.trace.forEach((step, idx) => console.log(`    ${idx + 1}. ${step}`));
  }
}

if (SELF_TEST) {
  // Each mutation removes a single guard and asserts the exact expected invariant fails.
  const cases = [
    { mutate: "no-single-main-guard", expect: "INV1_MULTI_MAIN" },
    { mutate: "no-closing-guard", expect: "INV2_INPLACE_RESUME_BEFORE_EXIT" },
    { mutate: "stop-all-on-owner", expect: "INV3_FORK_STOPPED_MAIN" },
    { mutate: "drop-compact-throw", expect: "INV4A_STALE_PRE_COMPACT_NOT_REJECTED" },
    { mutate: "drop-main-gen-election", expect: "INV4A_PRE_COMPACT_ZOMBIE_MAIN" },
    { mutate: "drop-compact-main-bump", expect: "INV4A_PRE_COMPACT_ZOMBIE_MAIN" },
    { mutate: "no-stale-main-cleanup", expect: "INV4B_ZOMBIE_TOOLGAP_MAIN" },
    { mutate: "drop-reanchor-main-gen", expect: "INV4C_STALE_REANCHOR_AFTER_COMPACT" },
    { mutate: "drop-closing-register", expect: "INV5_CLOSING_DRIFT" },
    { mutate: "drop-closing-decrement", expect: "INV5_CLOSING_DRIFT" },
    { mutate: "drop-closing-delete", expect: "INV5_CLOSING_DRIFT" },
  ];
  let ok = true;
  for (const c of cases) {
    const res = runBFS("full", c.mutate, c.expect);
    const caught = res.violations.has(c.expect);
    const steps = caught ? res.violations.get(c.expect).trace.length : "-";
    const status = caught ? "CAUGHT" : "MISSED";
    console.log(`[self-test] mutate=${c.mutate} expect=${c.expect} -> ${status} (steps=${steps}, states=${res.explored}, ${res.elapsedMs}ms)`);
    if (!caught) ok = false;
  }
  if (!ok) process.exit(1);
  console.log(`SELF-TEST PASS: all ${cases.length} single-point broken variants caught.`);
} else if (SINGLE_MODE) {
  const res = runBFS(SINGLE_MODE, MUTATE);
  printResult(res);
  if (!res.exhaustive || res.violations.size > 0) process.exit(1);
} else {
  const fullRes = runBFS("full", MUTATE);
  printResult(fullRes);
  const dualRes = runBFS("dual", MUTATE);
  printResult(dualRes);
  if (!fullRes.exhaustive || !dualRes.exhaustive || fullRes.violations.size > 0 || dualRes.violations.size > 0) {
    process.exit(1);
  }
}
