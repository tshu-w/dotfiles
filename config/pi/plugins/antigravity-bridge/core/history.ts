import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JsonObject, JsonValue, Message } from "@earendil-works/pi-ai";

export const MAX_PROMPT_TEXT_BYTES = 185_000;
export const HISTORY_IMPORT_POLICY = { revision: 6 } as const;
export const PROMPT_TOO_LONG = "Antigravity prompt is too long. Shorten the input or use another model.";
const ERROR_PREFIX_BYTES = Buffer.byteLength("Encountered error in tool execution: ");
const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex");

export function splitPromptText(text: string): string[] {
  if (text.length * 3 <= MAX_PROMPT_TEXT_BYTES || Buffer.byteLength(text, "utf8") <= MAX_PROMPT_TEXT_BYTES) return [text];
  const bytes = Buffer.from(text, "utf8"), chunks: string[] = [], trimmed = text.trimEnd();
  // The last chunk is sent as the prompt: it starts no later than the last non-whitespace character.
  const tail = trimmed ? Buffer.byteLength(trimmed) - Buffer.byteLength([...trimmed.slice(-2)].at(-1)!) : bytes.length;
  for (let start = 0; start < bytes.length;) {
    if (bytes.length - start <= MAX_PROMPT_TEXT_BYTES) { chunks.push(bytes.subarray(start).toString("utf8")); break; }
    let end = start + MAX_PROMPT_TEXT_BYTES;
    while ((bytes[end]! & 0xc0) === 0x80) end--;
    for (let p = end - 1; p > start; p--) {
      if (bytes[p] !== 0x0a) continue;
      const prev = bytes[p - 1] === 0x0d ? p - 2 : p - 1;
      if (prev >= start && bytes[prev] === 0x0a) { end = p + 1; break; }
    }
    if (end > tail && tail > start) end = tail;
    chunks.push(bytes.subarray(start, end).toString("utf8")); start = end;
  }
  return chunks;
}

type Call = { id: string; name: string; arguments: JsonObject };
export type PreparedHistory = readonly ({ role: "user"; text: string } | { role: "assistant"; text: string } | { role: "image"; text: string; data: string } | { role: "call"; calls: Call[]; text?: string } | { role: "result"; call: Call; text: string; isError: boolean })[];
export type ImportLosses = { toolResultsTruncated: number; toolImagesOmitted: number };
export const formatOmission = (count: number, unit: "byte"): string => `[Pi omitted ${count} ${unit}${count === 1 ? "" : "s"}]`;

const losslessJson = (v: JsonValue): boolean => typeof v === "string" ? v.isWellFormed()
  : typeof v === "number" ? Number.isFinite(v) && !Object.is(v, -0)
    : v === null || typeof v === "boolean" ? true
      : Array.isArray(v) ? v.every(losslessJson) : Object.entries(v).every(([k, x]) => k.isWellFormed() && losslessJson(x));

export function boundedToolResultText(text: string, isError: boolean): string {
  const limit = 48 * 1024 - (isError ? ERROR_PREFIX_BYTES : 0);
  if (text.length * 3 <= limit || Buffer.byteLength(text, "utf8") <= limit) return text;
  const bytes = Buffer.from(text, "utf8"), budget = limit - Buffer.byteLength(`\n\n${formatOmission(bytes.length, "byte")}\n\n`);
  let head = Math.floor(budget / 2), tail = bytes.length - Math.ceil(budget / 2);
  while ((bytes[head]! & 0xc0) === 0x80) head--;
  while ((bytes[tail]! & 0xc0) === 0x80) tail++;
  return `${bytes.subarray(0, head).toString("utf8")}\n\n${formatOmission(tail - head, "byte")}\n\n${bytes.subarray(tail).toString("utf8")}`;
}

export function prepareHistory(messages: readonly Message[]): { steps: PreparedHistory; losses: ImportLosses } | undefined {
  const steps: PreparedHistory[number][] = [], losses: ImportLosses = { toolResultsTruncated: 0, toolImagesOmitted: 0 }, pairedIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "user") {
      if (typeof m.content === "string") steps.push({ role: "user", text: m.content });
      else if (m.content.length && m.content.every((b) => b.type === "text")) steps.push({ role: "user", text: m.content.map((b) => b.text).join("") });
      else if (m.content.length === 2 && m.content[0]!.type === "text" && m.content[1]!.type === "image" && m.content[1]!.mimeType === "image/png") {
        const data = m.content[1]!.data, bytes = Buffer.from(data, "base64");
        if (bytes.toString("base64") !== data || !bytes.subarray(0, 8).equals(PNG_MAGIC)) return;
        steps.push({ role: "image", text: m.content[0]!.text, data });
      } else return;
    } else if (m.role === "assistant") {
      if (m.deferred !== undefined || m.errorMessage !== undefined) return;
      const visible = m.content.filter((b) => b.type !== "thinking");
      if (!visible.length) { if (m.stopReason === "stop") continue; return; }
      const first = visible[0]!;
      if (visible.length === 1 && first.type === "text") {
        if (m.stopReason !== "stop") return;
        if (first.text !== "") steps.push({ role: "assistant", text: first.text });
      } else {
        const leading = first.type === "text" ? first.text : undefined, blocks = first.type === "text" ? visible.slice(1) : visible;
        if (m.stopReason !== "toolUse" || !blocks.length || !blocks.every((b) => b.type === "toolCall")) return;
        const pending = new Map<string, Call>();
        for (const b of blocks) {
          if (typeof b.id !== "string" || !b.id || pairedIds.has(b.id) || typeof b.name !== "string" || !b.name || b.argumentsError !== undefined || b.namespace !== undefined) return;
          let args: JsonObject;
          try { if (!losslessJson(b.arguments)) return; args = structuredClone(b.arguments); JSON.stringify(args); } catch { return; }
          pending.set(b.id, { id: randomUUID(), name: b.name, arguments: args }); pairedIds.add(b.id);
        }
        const calls = [...pending.values()], completed = new Map<Call, { text: string; isError: boolean }>();
        steps.push({ role: "call", calls, text: leading });
        for (let rem = pending.size; rem > 0; rem--) {
          const res = messages[++i];
          if (res?.role !== "toolResult") return;
          const call = pending.get(res.toolCallId);
          if (!call || res.toolName !== call.name || typeof res.isError !== "boolean" || !res.content.length || !res.content.every((b) => b.type === "text" || b.type === "image")) return;
          let images = 0;
          const text = res.content.map((b) => b.type === "text" ? b.text : (images++, "[Pi omitted an image]")).join("\n");
          losses.toolImagesOmitted += images; completed.set(call, { text, isError: res.isError }); pending.delete(res.toolCallId);
        }
        for (const c of calls) steps.push({ role: "result", call: c, ...completed.get(c)! });
      }
    } else return;
  }
  if (!steps.length || steps.some((s) => ("text" in s && s.text !== undefined && !s.text.isWellFormed()) || ("call" in s && !s.call.name.isWellFormed()))) return;
  const projected: PreparedHistory[number][] = [];
  for (const s of steps) {
    if (s.role === "image" && Buffer.byteLength(s.text) > MAX_PROMPT_TEXT_BYTES) throw new Error(PROMPT_TOO_LONG);
    if (s.role === "result") { const b = boundedToolResultText(s.text, s.isError); if (b !== s.text) losses.toolResultsTruncated++; s.text = b; }
    if (s.role === "user") for (const text of splitPromptText(s.text)) projected.push({ role: "user", text });
    else projected.push(s);
  }
  return { steps: projected, losses };
}

function varint(n: number): Buffer {
  const b: number[] = [];
  do { const x = n & 127; n = Math.floor(n / 128); b.push(x | (n ? 128 : 0)); } while (n);
  return Buffer.from(b);
}
function field(num: number, v: number | string | Buffer): Buffer {
  if (typeof v === "number") return Buffer.concat([varint(num * 8), varint(v)]);
  const bytes = typeof v === "string" ? Buffer.from(v) : v;
  return Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes]);
}
const msg = (num: number, fields: Buffer[]) => field(num, Buffer.concat(fields));

const STEP_COLS = "idx:INTEGER:1:0,step_type:INTEGER:0:1,status:INTEGER:0:1,has_subtrajectory:NUMERIC:0:1,metadata:BLOB:0:0,error_details:BLOB:0:0,permissions:BLOB:0:0,task_details:BLOB:0:0,render_info:BLOB:0:0,step_payload:BLOB:0:0,step_format:INTEGER:0:1";
const META_COLS = "trajectory_id:TEXT:1:0,cascade_id:TEXT:0:0,trajectory_type:INTEGER:0:0,source:INTEGER:0:0";
const EMPTY_TABLES = ["steps", "gen_metadata", "executor_metadata", "parent_references", "battle_mode_infos"];
const EXPECTED_TABLES = JSON.stringify([...EMPTY_TABLES, "trajectory_meta", "trajectory_metadata_blob"].sort());

function emptyTarget(db: DatabaseSync, sessionId: string): string | undefined {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
  if (JSON.stringify(tables) !== EXPECTED_TABLES || db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' LIMIT 1").get()) return;
  const cols = (t: string) => db.prepare(`PRAGMA table_info(${t})`).all().map((r) => `${r.name}:${String(r.type).toUpperCase()}:${r.pk}:${r.notnull}`).join(",");
  if (cols("steps") !== STEP_COLS || cols("trajectory_meta") !== META_COLS || cols("trajectory_metadata_blob") !== "id:TEXT:1:0,data:BLOB:0:0") return;
  if (EMPTY_TABLES.some((t) => db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get())) return;
  const ids = db.prepare("SELECT * FROM trajectory_meta").all(), id = ids.length === 1 ? ids[0]! : undefined;
  const blobs = db.prepare("SELECT id, data FROM trajectory_metadata_blob").all();
  if (!id || id.cascade_id !== sessionId || id.trajectory_type !== 4 || id.source !== 17 || typeof id.trajectory_id !== "string" || !id.trajectory_id
    || blobs.length !== 1 || blobs[0]!.id !== "main" || !(blobs[0]!.data instanceof Uint8Array) || !blobs[0]!.data.length) return;
  return id.trajectory_id;
}

export function writeHistory(targetDatabasePath: string, sessionId: string, prepared: PreparedHistory, imageDirectory: string | undefined, expectedIdentity: { dev: number; ino: number }, serverName = "pi"): boolean {
  let db: DatabaseSync | undefined, committed = false, failed = false;
  const createdImages: string[] = [];
  const matchesTarget = () => {
    const s = lstatSync(targetDatabasePath, { throwIfNoEntry: false });
    return !!s?.isFile() && s.nlink === 1 && s.dev === expectedIdentity.dev && s.ino === expectedIdentity.ino && realpathSync(targetDatabasePath) === targetDatabasePath;
  };
  try {
    if (!prepared.length || !sessionId || !matchesTarget()) return false;
    db = new DatabaseSync(targetDatabasePath); db.exec("BEGIN IMMEDIATE");
    if (!matchesTarget()) return false;
    const trajectoryId = emptyTarget(db, sessionId);
    if (!trajectoryId) return false;
    if (prepared.some((s) => s.role === "image")) {
      const database = resolve(targetDatabasePath), profile = dirname(dirname(database));
      if (database !== join(profile, "conversations", `${sessionId}.db`) || !imageDirectory || resolve(imageDirectory) !== join(profile, "brain", sessionId, ".user_uploaded")) return false;
      imageDirectory = resolve(imageDirectory);
      for (const dir of [join(profile, "brain"), join(profile, "brain", sessionId), imageDirectory]) {
        if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
        if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) return false;
      }
    }
    const insert = db.prepare("INSERT INTO steps (idx,step_type,status,has_subtrajectory,metadata,error_details,step_payload,step_format) VALUES (?,?,?,0,?,?,?,0)"), runId = randomUUID();
    for (const [idx, step] of prepared.entries()) {
      const type = step.role === "user" || step.role === "image" ? 14 : step.role === "result" ? 132 : 15;
      const stamp = () => [field(1, Math.floor(Date.now() / 1000))];
      const calls = step.role === "call" ? step.calls : step.role === "result" ? [step.call] : [];
      const callFields = calls.map((c) => [field(1, c.id), field(2, `mcp_${serverName}_${c.name}`), field(3, JSON.stringify(c.arguments))]);
      const metadata = Buffer.concat([msg(1, stamp()), field(3, type === 14 ? 4 : 2), field(12, runId), msg(20, [field(1, trajectoryId), field(2, idx), field(4, sessionId)]), field(35, randomBytes(16).toString("hex")), ...(step.role === "result" ? [msg(4, callFields[0]!), msg(6, stamp()), msg(7, stamp()), msg(8, stamp())] : [])]);
      const error = step.role === "result" && step.isError ? Buffer.concat([field(2, step.text), field(3, step.text)]) : undefined, status = error ? 7 : 3;
      let body: Buffer;
      if (step.role === "user" || step.role === "image") {
        const fields = [field(2, step.text), msg(3, [field(1, step.text)]), field(4, "")];
        if (step.role === "image") {
          const path = join(imageDirectory!, `pi-history-${randomUUID()}.png`), bytes = Buffer.from(step.data, "base64"), fd = openSync(path, "wx", 0o600);
          createdImages.push(path); let written = false;
          try { writeFileSync(fd, bytes); written = true; } finally { try { closeSync(fd); } catch (e) { if (written) throw e; } }
          fields.push(msg(9, [field(1, "image/png"), field(2, bytes), field(5, path)]));
        }
        body = msg(19, fields);
      } else if (step.role === "assistant") body = msg(20, [field(1, step.text), field(8, step.text), field(12, 2)]);
      else if (step.role === "call") body = msg(20, [...(step.text === undefined ? [] : [field(1, step.text)]), ...callFields.map((f) => msg(7, f)), ...(step.text === undefined ? [] : [field(8, step.text)]), field(12, 2)]);
      else body = Buffer.concat([
        msg(133, [msg(2, [msg(1, [field(1, "mcp"), field(2, `${serverName}/${step.call.name}`)]), field(2, 1), field(5, "mcp"), field(6, `${serverName}/${step.call.name}`)])]),
        msg(140, [...Object.entries(step.call.arguments).map(([k, v]) => msg(1, [field(1, k), field(2, v === null ? "" : typeof v === "string" ? v : JSON.stringify(v))])), msg(2, step.isError ? [] : [field(1, step.text)])]),
      ]);
      insert.run(idx, type, status, metadata, error ?? null, Buffer.concat([field(1, type), field(4, status), field(5, metadata), ...(error ? [field(31, error)] : []), body]));
    }
    db.exec("COMMIT"); committed = true; return true;
  } catch (error) { failed = true; throw error; }
  finally {
    let cleanupError: unknown;
    try { if (db?.isTransaction) db.exec("ROLLBACK"); } catch (e) { cleanupError = e; }
    try { db?.close(); } catch (e) { cleanupError ??= e; }
    if (!committed) for (const p of createdImages) try { unlinkSync(p); } catch (e) { cleanupError ??= e; }
    if (!failed && cleanupError !== undefined) throw cleanupError;
  }
}
