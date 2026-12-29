import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { JsonObject, JsonValue, Message } from "@earendil-works/pi-ai";

export const MAX_PROMPT_TEXT_BYTES = 185_000;
export const HISTORY_IMPORT_POLICY = { revision: 6 } as const;
export const PROMPT_TOO_LONG = "Antigravity prompt is too long. Shorten the input or use another model.";
const ERROR_PREFIX_BYTES = Buffer.byteLength("Encountered error in tool execution: ");
const IMAGE_OMITTED = "[Pi omitted an image]";
// What agy takes in one message (agy 1.6.4): each image at most 20 MB and 32768 px a side, together at most 30 MB.
const MAX_IMAGE_BYTES = 20_000_000, MAX_MESSAGE_IMAGE_BYTES = 30_000_000, MAX_IMAGE_SIDE = 32768;

/**
 * The MIME type and size of an image in a format agy takes, for bytes whose structure (chunks, blocks, markers or boxes)
 * holds together to the end of the file and carries image data; undefined for any other bytes. Pixels are not decoded.
 */
function imageFormat(b: Buffer): { mimeType: string; width: number; height: number } | undefined {
  const ascii = (at: number, s: string) => at >= 0 && b.length >= at + s.length && b.toString("latin1", at, at + s.length) === s;
  const of = (mimeType: string, width: number, height: number, complete: boolean) => complete && width > 0 && height > 0 ? { mimeType, width, height } : undefined;
  if (b.length >= 33 && b[0] === 0x89 && ascii(1, "PNG\r\n\x1a\n") && ascii(12, "IHDR")) {
    // Chunks to IEND, the last; image data in a nonempty IDAT.
    let data = false, end = false;
    for (let at = 8; at < b.length && !end;) {
      if (at + 12 > b.length) return;
      const length = b.readUInt32BE(at), type = b.toString("latin1", at + 4, at + 8), next = at + 12 + length;
      if (next > b.length) return;
      if (type === "IDAT" && length > 0) data = true;
      end = type === "IEND"; at = next;
      if (end && at !== b.length) return;
    }
    return of("image/png", b.readUInt32BE(16), b.readUInt32BE(20), data && end);
  }
  if (b.length >= 13 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) {
    // Blocks to the trailer: extensions and images, each image a descriptor, its color table and nonempty data.
    const table = (flags: number) => flags & 0x80 ? 3 << ((flags & 7) + 1) : 0;
    const subBlocks = (at: number) => { while (at < b.length && b[at] !== 0) at += 1 + b[at]!; return at < b.length ? at + 1 : -1; };
    let at = 13 + table(b[10]!), images = 0;
    for (;;) {
      if (at >= b.length) return;
      if (b[at] === 0x3b) break;
      if (b[at] === 0x21) { at = at + 2 <= b.length ? subBlocks(at + 2) : -1; }
      else if (b[at] === 0x2c) {
        if (at + 11 > b.length) return;
        const start = at + 10 + table(b[at + 9]!) + 1;
        if (start >= b.length || b[start] === 0) return;
        at = subBlocks(start); images++;
      } else return;
      if (at < 0) return;
    }
    return of("image/gif", b.readUInt16LE(6), b.readUInt16LE(8), images > 0 && at === b.length - 1);
  }
  if (b.length >= 26 && ascii(0, "BM")) {
    // A DIB header of a known size, pixel data after the headers, the file as long as it says.
    const dib = b.readUInt32LE(14), offset = b.readUInt32LE(10);
    const complete = [12, 16, 40, 52, 56, 64, 108, 124].includes(dib) && b.readUInt32LE(2) === b.length && offset >= 14 + dib && offset < b.length;
    return dib === 12 ? of("image/bmp", b.readUInt16LE(18), b.readUInt16LE(20), complete) : of("image/bmp", Math.abs(b.readInt32LE(18)), Math.abs(b.readInt32LE(22)), complete);
  }
  if (b.length >= 20 && ascii(0, "RIFF") && ascii(8, "WEBP") && b.readUInt32LE(4) + 8 === b.length) {
    // Chunks to the end; image data in a nonempty VP8 or VP8L chunk, or an animation frame (ANMF) holding one; the size
    // from VP8X, else from that chunk.
    let size: [number, number] | undefined, data = false;
    for (let at = 12; at < b.length;) {
      if (at + 8 > b.length) return;
      const type = b.toString("latin1", at, at + 4), length = b.readUInt32LE(at + 4), body = at + 8, next = body + length + (length & 1);
      if (body + length > b.length) return;
      if (type === "VP8X" && length >= 10) size = [1 + b.readUIntLE(body + 4, 3), 1 + b.readUIntLE(body + 7, 3)];
      else if (type === "VP8L" && length >= 5 && b[body] === 0x2f) { data = true; const bits = b.readUInt32LE(body + 1); size ??= [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]; }
      else if (type === "VP8 " && length >= 10 && b[body + 3] === 0x9d && b[body + 4] === 0x01 && b[body + 5] === 0x2a) { data = true; size ??= [b.readUInt16LE(body + 6) & 0x3fff, b.readUInt16LE(body + 8) & 0x3fff]; }
      else if (type === "ANMF" && length > 24) {
        // Its frame's subchunks fill it exactly; each image chunk with the bitstream header of a still one.
        let f = body + 16;
        while (f + 8 <= body + length) {
          const kind = b.toString("latin1", f, f + 4), n = b.readUInt32LE(f + 4), at = f + 8;
          if (at + n > body + length) return;
          if (kind === "VP8L" ? n < 5 || b[at] !== 0x2f : kind === "VP8 " && (n < 10 || b[at + 3] !== 0x9d || b[at + 4] !== 0x01 || b[at + 5] !== 0x2a)) return;
          if (kind === "VP8 " || kind === "VP8L") data = true;
          f = at + n + (n & 1);
        }
        if (f !== body + length + (length & 1) && f !== body + length) return;
      }
      at = Math.min(next, b.length);
    }
    return size && of("image/webp", size[0], size[1], data);
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    // Marker segments, each within the file, a frame header, scans (SOS and their entropy-coded data, progressive ones
    // between further segments), and the first end marker (EOI) after a scan; data may follow it (a motion photo's video).
    let size: [number, number] | undefined, scanned = false;
    for (let i = 2; i + 2 <= b.length;) {
      if (b[i] !== 0xff) return;
      const marker = b[i + 1]!;
      if (marker === 0xff) { i++; continue; }
      if (marker === 0xd9) return size && of("image/jpeg", size[0], size[1], scanned);
      if (marker === 0xda) {
        // Entropy-coded data to the next marker: a stuffed FF 00 and restart markers (FF D0–D7) are part of it.
        if (i + 4 > b.length || i + 2 + b.readUInt16BE(i + 2) > b.length) return;
        let j = i + 2 + b.readUInt16BE(i + 2);
        while (j + 1 < b.length && !(b[j] === 0xff && b[j + 1] !== 0x00 && !(b[j + 1]! >= 0xd0 && b[j + 1]! <= 0xd7))) j++;
        if (j + 1 >= b.length) return;
        scanned = true; i = j; continue;
      }
      if (!size && marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (i + 9 > b.length) return;
        size = [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
      }
      if (i + 4 > b.length || i + 2 + b.readUInt16BE(i + 2) > b.length) return;
      i += 2 + b.readUInt16BE(i + 2);
    }
    return;
  }
  if (b.length >= 16 && ascii(4, "ftyp")) {
    // Top-level boxes, each within the file (size: 32-bit, 64-bit after a 1, or to the end for a 0): an `ftyp` with an
    // HEIC brand, major or compatible, a `meta` with the image items' sizes (`ispe`: the largest is the image's), and a
    // nonempty `mdat`.
    let brands: string[] | undefined, width = 0, height = 0, data = false;
    for (let at = 0; at < b.length;) {
      if (at + 8 > b.length) return;
      const size = b.readUInt32BE(at), header = size === 1 ? 16 : 8;
      if (at + header > b.length) return;
      const long = size === 1 ? b.readBigUInt64BE(at + 8) : 0n;
      if (long > BigInt(b.length)) return;
      const end = size === 1 ? at + Number(long) : size === 0 ? b.length : at + size, type = b.toString("latin1", at + 4, at + 8), body = at + header;
      if (end < body || end > b.length) return;
      if (type === "ftyp" && at === 0) { brands = []; for (let i = body; i + 4 <= end; i += 4) if (i !== body + 4) brands.push(b.toString("latin1", i, i + 4)); }
      if (type === "meta") {
        // Searched within this box only, so that many boxes do not each search the rest of the file.
        const meta = b.subarray(body, end);
        for (let i = meta.indexOf("ispe"); i >= 4 && i + 16 <= meta.length; i = meta.indexOf("ispe", i + 4)) {
          if (meta.readUInt32BE(i - 4) === 20) { width = Math.max(width, meta.readUInt32BE(i + 8)); height = Math.max(height, meta.readUInt32BE(i + 12)); }
        }
      }
      if (type === "mdat" && end > body) data = true;
      at = end;
    }
    if (!brands?.some((brand) => ["heic", "heix", "heim", "heis"].includes(brand))) return;
    return of("image/heic", width, height, data);
  }
}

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
export type PreparedHistory = readonly ({ role: "user"; text: string } | { role: "assistant"; text: string } | { role: "image"; text: string; images: { mimeType: string; data: Buffer }[] } | { role: "call"; calls: Call[]; text?: string } | { role: "result"; call: Call; text: string; isError: boolean; full?: string })[];
export type ImportLosses = { toolResultsTruncated: number; toolResultsMissing: number; toolImagesOmitted: number; userImagesOmitted: number };
// Pi's own result for a tool call left without one (pi-ai `transformMessages`).
export const NO_RESULT = "No result provided";
// agy's own marker where it keeps an output's head and tail (agy 1.6.4): `count` bytes left out of `total`.
export const formatOmission = (count: number, total: number): string => `<truncated ${count} of ${total} bytes from the middle of the output>`;

const losslessJson = (v: JsonValue): boolean => typeof v === "string" ? v.isWellFormed()
  : typeof v === "number" ? Number.isFinite(v) && !Object.is(v, -0)
    : v === null || typeof v === "boolean" ? true
      : Array.isArray(v) ? v.every(losslessJson) : Object.entries(v).every(([k, x]) => k.isWellFormed() && losslessJson(x));

/** The result's text within agy's limit for a replayed tool result, less `reserve` bytes: its head and tail. */
export function boundedToolResultText(text: string, isError: boolean, reserve = 0): string {
  const limit = 48 * 1024 - (isError ? ERROR_PREFIX_BYTES : 0) - reserve;
  if (text.length * 3 <= limit || Buffer.byteLength(text, "utf8") <= limit) return text;
  const bytes = Buffer.from(text, "utf8"), budget = limit - Buffer.byteLength(`\n${formatOmission(bytes.length, bytes.length)}\n`);
  let head = Math.floor(budget / 2), tail = bytes.length - Math.ceil(budget / 2);
  while ((bytes[head]! & 0xc0) === 0x80) head--;
  while ((bytes[tail]! & 0xc0) === 0x80) tail++;
  return `${bytes.subarray(0, head).toString("utf8")}\n${formatOmission(tail - head, bytes.length)}\n${bytes.subarray(tail).toString("utf8")}`;
}

/** The messages a history replays: all but failed and still deferred replies, which Pi Durable's context leaves out. */
export const replayed = <M extends Message>(messages: readonly M[]): M[] =>
  messages.filter((m) => m.role !== "assistant" || (m.stopReason !== "error" && m.stopReason !== "aborted" && m.stopReason !== "deferred"));

export function prepareHistory(messages: readonly Message[]): { steps: PreparedHistory; losses: ImportLosses } | undefined {
  const steps: PreparedHistory[number][] = [], losses: ImportLosses = { toolResultsTruncated: 0, toolResultsMissing: 0, toolImagesOmitted: 0, userImagesOmitted: 0 }, pairedIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "user") {
      if (typeof m.content === "string") steps.push({ role: "user", text: m.content });
      else if (m.content.every((b) => b.type === "text" || b.type === "image")) {
        // Text blocks are joined in order; an image agy would refuse is a placeholder where it was.
        const images: { mimeType: string; data: Buffer }[] = [];
        let text = "", total = 0;
        for (const b of m.content) {
          if (b.type === "text") { text += b.text; continue; }
          // Sizes first, from the base64 length: an image over them is not decoded.
          const base64 = b.data.replace(/\s+/g, ""), bytes = Math.floor(base64.length / 4) * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
          const fits = bytes <= MAX_IMAGE_BYTES && total + bytes <= MAX_MESSAGE_IMAGE_BYTES, data = fits ? Buffer.from(base64, "base64") : undefined;
          const format = data && data.toString("base64") === base64 ? imageFormat(data) : undefined;
          if (data && format && format.width <= MAX_IMAGE_SIDE && format.height <= MAX_IMAGE_SIDE) {
            images.push({ mimeType: format.mimeType, data }); total += data.length;
          } else { text += IMAGE_OMITTED; losses.userImagesOmitted++; }
        }
        steps.push(images.length ? { role: "image", text, images } : { role: "user", text });
      } else return;
    } else if (m.role === "assistant") {
      const visible = m.content.filter((b) => b.type !== "thinking"), blocks = visible.filter((b) => b.type === "toolCall");
      if (!visible.every((b) => b.type === "text" || b.type === "toolCall")) return;
      // Text blocks are joined in order, a call between two of them ending a paragraph.
      let text: string | undefined, afterCall = false;
      for (const b of visible) {
        if (b.type === "toolCall") { afterCall = text !== undefined; continue; }
        text = text === undefined ? b.text : text + (afterCall && text && b.text ? "\n\n" : "") + b.text; if (b.text) afterCall = false;
      }
      if (!blocks.length) {
        // An answer cut off at its length limit is what the model said.
        if (m.stopReason !== "stop" && m.stopReason !== "length") return;
        if (text) steps.push({ role: "assistant", text });
      } else {
        // A reply cut off at its length limit keeps its calls, each answered by Pi with an error: it ran none of them.
        if (m.stopReason !== "toolUse" && m.stopReason !== "length") return;
        const pending = new Map<string, Call>();
        // A call's namespace (OpenAI Responses') is not kept, as Pi's other providers do; one whose arguments were not
        // JSON keeps the `{}` Pi gave it, its result Pi's error.
        for (const b of blocks) {
          if (typeof b.id !== "string" || !b.id || pairedIds.has(b.id) || typeof b.name !== "string" || !b.name) return;
          let args: JsonObject;
          try { if (!losslessJson(b.arguments)) return; args = structuredClone(b.arguments); JSON.stringify(args); } catch { return; }
          pending.set(b.id, { id: randomUUID(), name: b.name, arguments: args }); pairedIds.add(b.id);
        }
        const calls = [...pending.values()], completed = new Map<Call, { text: string; isError: boolean }>();
        steps.push({ role: "call", calls, text });
        // The results that follow; a call left without one gets Pi's own, as an error.
        while (pending.size && messages[i + 1]?.role === "toolResult") {
          const res = messages[++i] as Extract<Message, { role: "toolResult" }>;
          const call = pending.get(res.toolCallId);
          if (!call || res.toolName !== call.name || typeof res.isError !== "boolean" || !res.content.every((b) => b.type === "text" || b.type === "image")) return;
          let images = 0;
          const text = res.content.map((b) => b.type === "text" ? b.text : (images++, IMAGE_OMITTED)).join("\n");
          losses.toolImagesOmitted += images; completed.set(call, { text, isError: res.isError }); pending.delete(res.toolCallId);
        }
        losses.toolResultsMissing += pending.size;
        for (const c of calls) steps.push({ role: "result", call: c, ...(completed.get(c) ?? { text: NO_RESULT, isError: true }) });
      }
    } else return;
  }
  if (!steps.length || steps.some((s) => ("text" in s && s.text !== undefined && !s.text.isWellFormed()) || ("call" in s && !s.call.name.isWellFormed()))) return;
  const projected: PreparedHistory[number][] = [];
  for (const s of steps) {
    if (s.role === "image" && Buffer.byteLength(s.text) > MAX_PROMPT_TEXT_BYTES) throw new Error(PROMPT_TOO_LONG);
    if (s.role === "result") { const b = boundedToolResultText(s.text, s.isError); if (b !== s.text) { losses.toolResultsTruncated++; s.full = s.text; } s.text = b; }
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

/**
 * Writes `prepared` into the empty native session `sessionId`. With `outputDirectory` (the session's
 * `brain/<id>/.system_generated/steps`), a shortened tool result's full text is saved where agy saves a large one,
 * `<step>/output.txt`, and its text ends with agy's pointer to it (`onSaved` told); without, or where that file cannot be
 * made, the shortened text alone.
 */
export function writeHistory(targetDatabasePath: string, sessionId: string, prepared: PreparedHistory, imageDirectory: string | undefined, expectedIdentity: { dev: number; ino: number }, serverName = "pi", outputDirectory?: string, onSaved?: () => void): boolean {
  let db: DatabaseSync | undefined, committed = false, failed = false;
  const created: string[] = [];
  const realDirectory = (dir: string) => {
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir);
    return lstatSync(dir).isDirectory() && realpathSync(dir) === dir;
  };
  // The result's text pointing to its full text saved for step `idx`, or undefined when that file cannot be made.
  const saved = (idx: number, full: string, isError: boolean): string | undefined => {
    const profile = dirname(dirname(resolve(targetDatabasePath))), steps = join(profile, "brain", sessionId, ".system_generated", "steps");
    if (resolve(outputDirectory!) !== steps) return;
    const dir = join(steps, String(idx)), path = join(dir, "output.txt");
    let fd: number | undefined;
    try {
      if (![join(profile, "brain"), join(profile, "brain", sessionId), dirname(steps), steps, dir].every(realDirectory)) return;
      fd = openSync(path, "wx", 0o600);
    } catch { return; }
    let written = false;
    try { writeFileSync(fd, full); written = true; } catch {} finally { try { closeSync(fd); } catch { written = false; } }
    if (!written) { try { unlinkSync(path); } catch {} return; }
    created.push(path); onSaved?.();
    const sentence = `\n\nThe output was large and was saved to: ${pathToFileURL(path).href}`;
    return boundedToolResultText(full, isError, Buffer.byteLength(sentence)) + sentence;
  };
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
      const result = step.role === "result" ? (step.full !== undefined && outputDirectory !== undefined && saved(idx, step.full, step.isError)) || step.text : undefined;
      const error = step.role === "result" && step.isError ? Buffer.concat([field(2, result!), field(3, result!)]) : undefined, status = error ? 7 : 3;
      let body: Buffer;
      if (step.role === "user" || step.role === "image") {
        const fields = [field(2, step.text), msg(3, [field(1, step.text)]), field(4, "")];
        if (step.role === "image") for (const { mimeType, data } of step.images) {
          const path = join(imageDirectory!, `pi-history-${randomUUID()}.${mimeType.slice("image/".length)}`), fd = openSync(path, "wx", 0o600);
          created.push(path); let written = false;
          try { writeFileSync(fd, data); written = true; } finally { try { closeSync(fd); } catch (e) { if (written) throw e; } }
          fields.push(msg(9, [field(1, mimeType), field(2, data), field(5, path)]));
        }
        body = msg(19, fields);
      } else if (step.role === "assistant") body = msg(20, [field(1, step.text), field(8, step.text), field(12, 2)]);
      else if (step.role === "call") body = msg(20, [...(step.text === undefined ? [] : [field(1, step.text)]), ...callFields.map((f) => msg(7, f)), ...(step.text === undefined ? [] : [field(8, step.text)]), field(12, 2)]);
      else body = Buffer.concat([
        msg(133, [msg(2, [msg(1, [field(1, "mcp"), field(2, `${serverName}/${step.call.name}`)]), field(2, 1), field(5, "mcp"), field(6, `${serverName}/${step.call.name}`)])]),
        msg(140, [...Object.entries(step.call.arguments).map(([k, v]) => msg(1, [field(1, k), field(2, v === null ? "" : typeof v === "string" ? v : JSON.stringify(v))])), msg(2, step.isError ? [] : [field(1, result!)])]),
      ]);
      insert.run(idx, type, status, metadata, error ?? null, Buffer.concat([field(1, type), field(4, status), field(5, metadata), ...(error ? [field(31, error)] : []), body]));
    }
    db.exec("COMMIT"); committed = true; return true;
  } catch (error) { failed = true; throw error; }
  finally {
    let cleanupError: unknown;
    try { if (db?.isTransaction) db.exec("ROLLBACK"); } catch (e) { cleanupError = e; }
    try { db?.close(); } catch (e) { cleanupError ??= e; }
    if (!committed) for (const p of created) try { unlinkSync(p); } catch (e) { cleanupError ??= e; }
    if (!failed && cleanupError !== undefined) throw cleanupError;
  }
}
