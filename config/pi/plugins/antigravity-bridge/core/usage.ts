import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type NativeGenerationUsage = { index: number; input: number; output: number; cacheRead: number; cacheWrite: number };
export type NativeContextIntegrity = { status: "intact" }
  | { status: "unknown"; generationIndex: number; reason: "invalid_context_metadata" | "missing_breakdown" | "missing_generation" }
  | { status: "truncated"; generationIndex: number; reason: "max_token_limit" }
  | { status: "over_budget"; generationIndex: number; reason: "estimated_over_max" };
export type NativeUsageSnapshot = Omit<NativeGenerationUsage, "index"> & {
  generationIndex: number; totalTokens: number; generations: NativeGenerationUsage[]; contextIntegrity: NativeContextIntegrity; trailingEmpty?: true;
};

type Fields = Map<number, Array<{ wire: number; value: number | bigint | Buffer }>>;
const NOT_VERIFIED = "Antigravity turn not verified";
function notVerified(reason = "malformed native record"): never { throw new Error(`${NOT_VERIFIED}: ${reason}`); }
function rethrow(error: unknown, reason: string): never { if (error instanceof Error && error.message.startsWith(NOT_VERIFIED)) throw error; return notVerified(reason); }

function readVarint(data: Buffer, state: { off: number }): number | bigint {
  let val = 0, mult = 1;
  for (let i = 0; i < 7; i++) {
    if (state.off >= data.length) notVerified();
    const b = data[state.off++]!; val += (b & 127) * mult;
    if (!(b & 128)) return val;
    mult *= 128;
  }
  let big = BigInt(val);
  for (let i = 7; i < 10; i++) {
    if (state.off >= data.length) notVerified();
    const b = data[state.off++]!; big |= BigInt(b & 127) << BigInt(i * 7);
    if (!(b & 128)) return big <= 0xffffffffffffffffn ? big : notVerified();
  }
  return notVerified();
}

function parse(bytes: Uint8Array): Fields {
  if (!(bytes instanceof Uint8Array)) notVerified();
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), fields: Fields = new Map(), st = { off: 0 };
  while (st.off < data.length) {
    const key = readVarint(data, st), num = typeof key === "number" ? Math.floor(key / 8) : Number(key >> 3n), wire = typeof key === "number" ? key & 7 : Number(key & 7n);
    if (num < 1 || num > 0x1fffffff) notVerified();
    let value: number | bigint | Buffer;
    if (wire === 0) value = readVarint(data, st);
    else {
      const raw = wire === 2 ? readVarint(data, st) : wire === 1 ? 8 : wire === 5 ? 4 : notVerified();
      const len = typeof raw === "bigint" ? (raw > BigInt(data.length - st.off) ? notVerified() : Number(raw)) : raw;
      if (len > data.length - st.off) notVerified();
      value = data.subarray(st.off, st.off += len);
    }
    const items = fields.get(num); if (items) items.push({ wire, value }); else fields.set(num, [{ wire, value }]);
  }
  return fields;
}

const scalar = (f: Fields, n: number, w: number) => { const it = f.get(n); if (!it) return undefined; if (it.length > 1 || it[0]!.wire !== w) notVerified(); return it[0]!.value; };
const child = (f: Fields, n: number): Fields => { const v = scalar(f, n, 2); return v instanceof Uint8Array ? parse(v) : notVerified(); };
const counter = (f: Fields, n: number): number => { const v = scalar(f, n, 0) ?? 0; return typeof v === "number" ? v : typeof v === "bigint" && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : notVerified(); };

function contextEvidence(fields: Fields, u: NativeGenerationUsage, verified?: string): { context: NativeContextIntegrity; witness?: string } {
  const generationIndex = u.index, invalid = { status: "unknown", generationIndex, reason: "invalid_context_metadata" } as const;
  try {
    const ctx = child(child(child(fields, 1), 9), 10), reason = counter(ctx, 2);
    if (reason === 2) return { context: { status: "truncated", generationIndex, reason: "max_token_limit" } };
    if (reason !== 0) return { context: invalid };
    const est = counter(ctx, 1), max = counter(ctx, 4);
    if (est <= 0 || est > 0x7fffffff || max <= 0 || max > 0x7fffffff) return { context: invalid };
    const evidence: NativeContextIntegrity = est > max ? { status: "over_budget", generationIndex, reason: "estimated_over_max" } : { status: "intact" };
    const counters = `${u.input}:${u.output}:${u.cacheRead}:${u.cacheWrite}:${est}:${max}`;
    if (!ctx.has(3)) return verified === counters ? { context: evidence } : { context: { status: "unknown", generationIndex, reason: "missing_breakdown" } };
    const breakdown = child(ctx, 3);
    if (counter(breakdown, 2) !== est) return { context: invalid };
    let sum = 0;
    for (const g of breakdown.get(1) ?? []) {
      if (g.wire !== 2 || !Buffer.isBuffer(g.value)) return { context: invalid };
      const c = counter(parse(g.value), 4);
      if (c < 0 || c > 0x7fffffff || !Number.isSafeInteger(sum += c)) return { context: invalid };
    }
    return sum === est ? { context: evidence, witness: counters } : { context: invalid };
  } catch { return { context: invalid }; }
}

function indices(fields: Fields): Set<number> {
  const result = new Set<number>(), add = (n: number) => { if (result.has(n)) notVerified(); result.add(n); };
  for (const item of fields.get(2) ?? []) {
    if (item.wire === 0 && (typeof item.value === "number" || typeof item.value === "bigint")) {
      if (typeof item.value === "bigint" ? item.value > 0xffffffffn : item.value > 0xffffffff) notVerified();
      add(Number(item.value));
    } else if (item.wire === 2 && Buffer.isBuffer(item.value)) {
      let value = 0, shift = 0;
      for (const byte of item.value) {
        if (shift > 28 || (shift === 28 && byte > 15)) notVerified();
        value += (byte & 127) * 2 ** shift;
        if (byte & 128) shift += 7;
        else { add(value); value = 0; shift = 0; }
      }
      if (shift) notVerified();
    } else notVerified();
  }
  return result;
}

function canonical(v: unknown): string {
  if (v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return notVerified();
}

function parseCall(fields: Fields) {
  if (fields.has(4) || fields.has(5)) notVerified();
  const id = scalar(fields, 1, 2), name = scalar(fields, 2, 2), encoded = scalar(fields, 3, 2);
  if (!Buffer.isBuffer(id) || !id.length || !Buffer.isBuffer(name) || !Buffer.isBuffer(encoded)) notVerified();
  const args: unknown = JSON.parse(encoded.toString("utf8"));
  if (!args || typeof args !== "object" || Array.isArray(args)) notVerified();
  return { key: id.toString("hex"), name: name.toString("utf8"), args: args as Record<string, unknown> };
}

function total(row: NativeGenerationUsage): number {
  const v = row.input + row.cacheRead + row.output;
  if (!Number.isSafeInteger(v) || row.cacheWrite !== 0) notVerified();
  return v;
}

export function createNativeUsageReader(profile: string, sessionId: string, serverName = "pi") {
  let identity: { dev: number; ino: number } | undefined, baseline: { generation: number; step: number } | undefined, missingGeneration: number | undefined;
  const consumedCalls = new Set<string>(), verifiedContexts = new Map<number, string>(), observedGenerations = new Set<number>();
  const file = join(profile, "conversations", `${sessionId}.db`);

  const check = () => {
    if (!isAbsolute(profile) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId)) notVerified("unsafe conversation file");
    const windows = process.platform === "win32", uid = process.getuid?.();
    const paths: string[] = [];
    const inspect = (p: string) => {
      const s = lstatSync(p);
      if (realpathSync(p) !== p || (!windows && (uid === undefined || s.uid !== uid))) notVerified("unsafe conversation file");
      if (windows) paths.push(p);
      return s;
    };
    for (const dir of [profile, join(profile, "conversations")]) if (!inspect(dir).isDirectory()) notVerified("unsafe conversation file");
    const ordinary = (p: string) => {
      const s = inspect(p);
      if (!s.isFile() || s.nlink !== 1) notVerified("unsafe conversation file");
      return s;
    };
    const stat = ordinary(file);
    if (identity && (stat.dev !== identity.dev || stat.ino !== identity.ino)) notVerified("conversation file was replaced");
    identity ??= { dev: stat.dev, ino: stat.ino };
    for (const suffix of ["-wal", "-shm", "-journal"]) try { ordinary(file + suffix); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    if (windows) {
      // Windows stat has no owner SID. Batch the paths once per check, never via PATH or a shell.
      const helper = join(homedir(), ".local", "bin", "agy-check-owner.exe");
      const result = spawnSync(helper, paths, { windowsHide: true, timeout: 3000, stdio: "ignore" });
      if (result.error || result.status === null) notVerified("cannot run agy-check-owner.exe; see Windows setup in the bridge README");
      if (result.status !== 0) notVerified("unsafe conversation file");
    }
  };

  const transaction = <T>(read: (db: DatabaseSync) => T): T => {
    let db: DatabaseSync | undefined;
    try {
      check(); db = new DatabaseSync(file, { readOnly: true }); db.exec("PRAGMA busy_timeout=0"); db.exec("BEGIN");
      const rows = db.prepare("SELECT cascade_id FROM trajectory_meta").all(); check();
      if (rows.length !== 1 || rows[0]!.cascade_id !== sessionId) notVerified("conversation ID mismatch");
      const result = read(db); check(); return result;
    } catch (e) { return rethrow(e, "cannot read conversation database"); }
    finally {
      try { if (db?.isTransaction) db.exec("ROLLBACK"); } catch { notVerified("cannot close conversation database"); }
      finally { try { db?.close(); } catch { notVerified("cannot close conversation database"); } }
    }
  };
  try { check(); } catch (e) { rethrow(e, "cannot read conversation file"); }

  function readGeneration(index: number, data: Uint8Array, witness?: string) {
    const fields = parse(data), u = child(child(fields, 1), 4);
    const usage = { index, input: counter(u, 2), output: counter(u, 3), cacheRead: counter(u, 5), cacheWrite: counter(u, 4) };
    total(usage);
    return { usage, steps: indices(fields), ...contextEvidence(fields, usage, witness) };
  }

  function fresh(db: DatabaseSync, withSteps: boolean) {
    if (!baseline) notVerified("prompt baseline missing");
    const genRows = db.prepare("SELECT idx FROM gen_metadata WHERE idx>? ORDER BY idx").all(baseline.generation);
    const stepRows = withSteps ? db.prepare("SELECT idx FROM steps WHERE idx>? ORDER BY idx").all(baseline.step) : [];
    if (!genRows.length) notVerified("no new generation");
    for (const [rows, lower] of [[genRows, baseline.generation], [stepRows, baseline.step]] as const) {
      let prev = lower; for (const r of rows) { if (!Number.isSafeInteger(r.idx) || Number(r.idx) <= prev) notVerified(); prev = Number(r.idx); }
    }
    const lastGenIdx = Number(genRows.at(-1)!.idx), getGen = db.prepare("SELECT data FROM gen_metadata WHERE idx=?");
    const generations = genRows.map((r) => {
      const s = getGen.get(r.idx); if (!(s?.data instanceof Uint8Array)) notVerified();
      const idx = Number(r.idx); return readGeneration(idx, s.data, idx < lastGenIdx ? verifiedContexts.get(idx) : undefined);
    });
    const getStep = withSteps ? db.prepare("SELECT status,step_type,metadata,step_payload FROM steps WHERE idx=?") : undefined;
    const steps = stepRows.map((r) => {
      const s = getStep!.get(r.idx); if (!(s?.metadata instanceof Uint8Array) || !(s.step_payload instanceof Uint8Array)) notVerified();
      return { index: Number(r.idx), status: Number(s.status ?? 0), type: s.step_type, metadata: parse(s.metadata), payload: parse(s.step_payload) };
    });
    return { generations, steps };
  }

  function record(entries: Array<{ index: number; row?: ReturnType<typeof readGeneration> }>) {
    const present = new Set(entries.map((e) => e.index));
    for (const i of observedGenerations) if (!present.has(i)) { missingGeneration ??= i; verifiedContexts.delete(i); }
    for (const { index, row } of entries) {
      observedGenerations.add(index);
      if (row?.witness) verifiedContexts.set(index, row.witness);
      else if (!row || row.context.status === "unknown" || row.context.status === "truncated") verifiedContexts.delete(index);
    }
  }

  function snapshot(generations: ReturnType<typeof fresh>["generations"], selected: NativeGenerationUsage, through = selected.index) {
    const observed = generations.filter((r) => r.usage.index <= through), present = new Set(observed.map((r) => r.usage.index));
    const missing = missingGeneration ?? [...observedGenerations].find((i) => !present.has(i));
    const contextIntegrity: NativeContextIntegrity = missing !== undefined ? { status: "unknown", generationIndex: missing, reason: "missing_generation" }
      : observed.find((r) => r.context.status === "truncated")?.context ?? observed.find((r) => r.context.status === "over_budget")?.context
      ?? observed.find((r) => r.context.status === "unknown")?.context ?? { status: "intact" };
    return { snapshot: { generationIndex: selected.index, input: selected.input, output: selected.output, cacheRead: selected.cacheRead,
      cacheWrite: selected.cacheWrite, totalTokens: total(selected), generations: observed.map((r) => ({ ...r.usage })), contextIntegrity }, observed };
  }

  return {
    beginPrompt() {
      baseline = undefined; consumedCalls.clear(); verifiedContexts.clear(); observedGenerations.clear(); missingGeneration = undefined;
      baseline = transaction((db) => {
        const g = db.prepare("SELECT MAX(idx) AS idx FROM gen_metadata").get()?.idx ?? -1, s = db.prepare("SELECT MAX(idx) AS idx FROM steps").get()?.idx ?? -1;
        if (!Number.isSafeInteger(g) || !Number.isSafeInteger(s) || Number(g) < -1 || Number(s) < -1) notVerified();
        return { generation: Number(g), step: Number(s) };
      });
    },
    observeContext() {
      if (!baseline) return;
      try {
        record(transaction((db) => db.prepare("SELECT idx, data FROM gen_metadata WHERE idx>? ORDER BY idx").all(baseline!.generation).map((s) => {
          if (!Number.isSafeInteger(s.idx)) notVerified();
          const index = Number(s.idx);
          try { return { index, row: s.data instanceof Uint8Array ? readGeneration(index, s.data, verifiedContexts.get(index)) : notVerified() }; } catch { return { index, row: undefined }; }
        })));
      } catch {}
    },
    readTool(name: string, args: unknown, declaresToolSummary: boolean): NativeUsageSnapshot {
      const result = transaction((db) => {
        if (typeof name !== "string" || !name || !args || typeof args !== "object" || Array.isArray(args) || (!declaresToolSummary && Object.hasOwn(args, "toolSummary"))) notVerified("invalid Pi tool call");
        const expected = canonical(args), { generations, steps } = fresh(db, true);
        const matches = (item: ReturnType<typeof parseCall>) => {
          const wrapped = item.name === "call_mcp_tool" && item.args.ServerName === serverName;
          if (wrapped ? item.args.ToolName !== name : item.name !== `mcp_${serverName}_${name}`) return false;
          const values = { ...(wrapped ? item.args.Arguments as Record<string, unknown> : item.args) };
          if (!declaresToolSummary) delete values.toolSummary;
          return canonical(values) === expected;
        };
        const plannerIds = new Set<string>(), planners: Array<{ step: number; call: ReturnType<typeof parseCall> }> = [];
        const genericById = new Map<string, { step: number; call: ReturnType<typeof parseCall> }>();
        for (const step of steps) {
          if (step.type !== 15 && !(step.type === 132 && step.status !== 4)) continue;
          if (counter(step.payload, 1) !== step.type || step.metadata.has(29)) notVerified();
          if (step.type === 15) {
            for (const item of child(step.payload, 20).get(7) ?? []) {
              if (item.wire !== 2 || !Buffer.isBuffer(item.value)) notVerified();
              const parsed = parseCall(parse(item.value));
              if (plannerIds.has(parsed.key)) notVerified("duplicate native tool call");
              plannerIds.add(parsed.key); planners.push({ step: step.index, call: parsed });
            }
          } else {
            child(step.payload, 140);
            const parsed = parseCall(child(step.metadata, 4));
            if (genericById.has(parsed.key)) notVerified("duplicate native tool call");
            genericById.set(parsed.key, { step: step.index, call: parsed });
          }
        }
        const pairs = planners.flatMap((p) => {
          const g = !consumedCalls.has(p.call.key) && matches(p.call) ? genericById.get(p.call.key) : undefined;
          return g && p.step < g.step && p.call.name === g.call.name && canonical(p.call.args) === canonical(g.call.args) ? [{ planner: p.step, generic: g.step, key: p.call.key }] : [];
        });
        const latest = generations.at(-1);
        if (!pairs.length) notVerified("tool call not found in native trajectory");
        if (!latest || total(latest.usage) <= 0) notVerified("latest generation has no usage");
        for (const pair of pairs) {
          const c = generations.filter((r) => r.steps.has(pair.planner) && r.steps.has(pair.generic));
          if (c.length !== 1 || c[0] !== latest) notVerified("tool call is not in the latest generation");
        }
        return { key: pairs[0]!.key, ...snapshot(generations, latest.usage) };
      });
      consumedCalls.add(result.key);
      record(result.observed.map((row) => ({ index: row.usage.index, row })));
      return result.snapshot;
    },
    readCompletion(used: number): NativeUsageSnapshot {
      const res = transaction((db) => {
        if (!Number.isSafeInteger(used) || used < 0) notVerified("invalid ACP usage");
        const { generations } = fresh(db, false), last = generations.at(-1)!;
        // agy 1.5.31 can end a silent post-tool turn with an empty generation and no new ACP usage update.
        const trailingEmpty = generations.length > 1 && total(last.usage) === 0 && last.steps.size === 0;
        const rows = trailingEmpty ? generations.slice(0, -1) : generations, c = rows.filter((r) => total(r.usage) === used);
        if (c.length !== 1 || c[0] !== rows.at(-1)) notVerified("no generation matches ACP usage");
        const result = snapshot(generations, c[0]!.usage, last.usage.index);
        return trailingEmpty ? { ...result, snapshot: { ...result.snapshot, trailingEmpty: true as const } } : result;
      });
      record(res.observed.map((row) => ({ index: row.usage.index, row })));
      return res.snapshot;
    },
  };
}
