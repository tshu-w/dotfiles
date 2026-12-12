const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdirSync } = require("node:fs");
const { dirname } = require("node:path");
const { DatabaseSync } = require("node:sqlite");

function protoVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    const byte = Number(n & 127n);
    n >>= 7n;
    bytes.push(byte | (n ? 128 : 0));
  } while (n);
  return Buffer.from(bytes);
}

function protoField(tag, value) {
  if (typeof value === "number" || typeof value === "bigint") {
    return Buffer.concat([protoVarint(tag * 8), protoVarint(value)]);
  }
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([protoVarint(tag * 8 + 2), protoVarint(body.length), body]);
}

const protoBlob = (...fields) => Buffer.concat(fields);

// Independent reader of the two wire types emitted by the native history writer.
function decodeProtoFields(bytes) {
  const data = Buffer.from(bytes);
  let offset = 0;
  const readInt = () => {
    let value = 0, factor = 1, byte;
    do {
      byte = data[offset++];
      value += (byte & 127) * factor;
      factor *= 128;
    } while (byte & 128);
    return value;
  };
  const result = [];
  while (offset < data.length) {
    const key = readInt(), wire = key % 8;
    if (wire === 0) result.push([key >> 3, readInt()]);
    else {
      assert.equal(wire, 2);
      const size = readInt();
      result.push([key >> 3, data.subarray(offset, offset + size)]);
      offset += size;
    }
  }
  return result;
}

function protoFieldAt(bytes, ...path) {
  const value = decodeProtoFields(bytes).find(([number]) => number === path[0])?.[1];
  if (path.length > 1) assert.notEqual(value, undefined, `Missing protobuf field ${path[0]}`);
  return path.length === 1 ? value : protoFieldAt(value, ...path.slice(1));
}

function createNativeTrajectoryDb(dbPath, {
  sessionId = randomUUID(),
  trajectoryId = randomUUID(),
  stepsConstraint = "",
  metadataLabel = "native-fixture",
  badLayout = false,
} = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY ${stepsConstraint}, step_type INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 0, has_subtrajectory NUMERIC NOT NULL DEFAULT false,
        metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB,
        step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE battle_mode_infos (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY DEFAULT 'main', data BLOB);
    `);
    db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)").run(trajectoryId, sessionId);
    db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from(metadataLabel));
    if (badLayout) db.exec("CREATE TABLE unsupported (id INTEGER)");
  } finally {
    db.close();
  }
  return { sessionId, trajectoryId };
}

function readDbRows(dbPath, table = "steps") {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT * FROM ${table}`).all();
  } finally {
    db.close();
  }
}

module.exports = {
  protoVarint,
  protoField,
  protoBlob,
  decodeProtoFields,
  protoFieldAt,
  createNativeTrajectoryDb,
  readDbRows,
};
