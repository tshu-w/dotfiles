const assert = require("node:assert/strict");
const { test, before } = require("node:test");
const { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync, realpathSync, statSync, symlinkSync, renameSync, linkSync } = require("node:fs");
const { join, dirname } = require("node:path");
const { pathToFileURL } = require("node:url");
const { tmpdir } = require("node:os");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { createNativeTrajectoryDb, decodeProtoFields: fields, protoFieldAt: at, readDbRows: rows } = require("./antigravity-helpers.cjs");
let prepareHistory, writeHistory, HISTORY_IMPORT_POLICY, formatOmission, boundedToolResultText;
before(async () => ({ prepareHistory, writeHistory, HISTORY_IMPORT_POLICY, formatOmission, boundedToolResultText } = await import("../core/history.ts")));
const prepareSteps = (...args) => prepareHistory(...args)?.steps;
const user = (text) => ({ role: "user", content: text, timestamp: 0 });
const assistant = (content, stopReason = "stop") => ({ role: "assistant", content, stopReason, timestamp: 0 });
const text = (text) => ({ type: "text", text });
const png = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" };
const pair = (name = "echo", result = "COMPLETED_中文") => [
  assistant([{ type: "toolCall", id: "original-call", name, arguments: { text: "ARGUMENT_中文" } }], "toolUse"),
  { role: "toolResult", toolCallId: "original-call", toolName: name, isError: false, content: [text(result)], timestamp: 0 },
];

function target(t, constraint = "") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-history-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionId = randomUUID(), trajectoryId = randomUUID();
  const path = join(root, "conversations", sessionId + ".db");
  const imageDirectory = join(root, "brain", sessionId, ".user_uploaded");
  createNativeTrajectoryDb(path, { sessionId, trajectoryId, stepsConstraint: constraint, metadataLabel: "synthetic-native-metadata" });
  return { root, path, sessionId, trajectoryId, imageDirectory, identity: statSync(path) };
}
function importAndRead(t, input) {
  const before = structuredClone(input);
  const prepared = prepareSteps(input);
  assert.ok(prepared);
  const fixture = target(t);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity), true);
  assert.deepEqual(input, before);
  return { fixture, prepared, written: rows(fixture.path) };
}

test("writes complete visible text into an existing empty native target without changing its identity", (t) => {
  const fixture = target(t);
  const messages = [user('中文 "quoted"\n'), assistant([{ type: "thinking", thinking: "private", thinkingSignature: "opaque" }, { ...text("visible\nanswer"), textSignature: "signed" }])];
  const prepared = prepareSteps(messages);
  assert.ok(prepared);
  const identity = rows(fixture.path, "trajectory_meta");
  const metadata = rows(fixture.path, "trajectory_metadata_blob");
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity), true);
  const written = rows(fixture.path);
  assert.deepEqual(written.map(r => [r.idx, r.step_type, r.status]), [[0, 14, 3], [1, 15, 3]]);
  assert.equal(at(written[0].step_payload, 19, 2).toString(), messages[0].content);
  assert.equal(at(written[0].step_payload, 19, 3, 1).toString(), messages[0].content);
  assert.equal(at(written[1].step_payload, 20, 1).toString(), "visible\nanswer");
  assert.equal(at(written[1].step_payload, 20, 8).toString(), "visible\nanswer");
  for (const row of written) {
    assert.deepEqual(Buffer.from(row.metadata), at(row.step_payload, 5));
    assert.equal(at(row.metadata, 20, 1).toString(), fixture.trajectoryId);
    assert.equal(at(row.metadata, 20, 2), row.idx);
    assert.equal(at(row.metadata, 20, 4).toString(), fixture.sessionId);
    for (const omitted of ["private", "opaque", "signed"]) assert.equal(Buffer.from(row.step_payload).includes(Buffer.from(omitted)), false);
  }
  assert.deepEqual(rows(fixture.path, "trajectory_meta"), identity);
  assert.deepEqual(rows(fixture.path, "trajectory_metadata_blob"), metadata);
  assert.deepEqual(rows(fixture.path, "gen_metadata"), []);
});

test("writes one completed text tool pair with fresh shared identity and exact Pi namespacing", (t) => {
  for (const name of ["echo", "mcp_pi_echo"]) {
    const input = [user("中文\n".repeat(24000)), assistant([text("before")]), ...pair(name, "receipt中文\n".repeat(2200)), assistant([text("after")])];
    const { written } = importAndRead(t, input);
    assert.deepEqual(written.map(r => r.step_type), [14, 15, 15, 132, 15]);
    assert.equal(at(written[0].step_payload, 19, 2).toString(), input[0].content);
    assert.equal(at(written[1].step_payload, 20, 1).toString(), "before");
    assert.equal(at(written[4].step_payload, 20, 1).toString(), "after");
    const callId = at(written[2].step_payload, 20, 7, 1).toString();
    assert.match(callId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    assert.notEqual(callId, "original-call");
    assert.equal(at(written[3].metadata, 4, 1).toString(), callId);
    for (const tuple of [at(written[2].step_payload, 20, 7), at(written[3].metadata, 4)]) {
      assert.equal(at(tuple, 2).toString(), "mcp_pi_" + name);
      assert.deepEqual(JSON.parse(at(tuple, 3).toString()), { text: "ARGUMENT_中文" });
    }
    assert.equal(at(written[3].step_payload, 133, 2, 1, 2).toString(), "pi/" + name);
    assert.equal(at(written[3].step_payload, 140, 1, 1).toString(), "text");
    assert.equal(at(written[3].step_payload, 140, 1, 2).toString(), "ARGUMENT_中文");
    assert.equal(at(written[3].step_payload, 140, 2, 1).toString(), input[3].content[0].text);
    assert.equal(written.every(row => row.status === 3 && row.has_subtrajectory === 0), true);
    assert.ok(Buffer.byteLength(input[0].content) + Buffer.byteLength(input[3].content[0].text) > 185000);
    const other = target(t);
    assert.equal(writeHistory(other.path, other.sessionId, prepareSteps(input), undefined, other.identity), true);
    assert.notEqual(at(rows(other.path)[2].step_payload, 20, 7, 1).toString(), callId);
  }
});

test("encodes observed JSON arguments and two sequential pairs without losing value types", (t) => {
  const fixture = target(t);
  const args = { text: "JSON_ARGUMENT_中文", count: 7.5, flag: false, empty: null, items: ["x", 2, true, null, { inner: "中" }], nested: { a: 1, b: { ok: true } }, toolSummary: "Synthetic mixed JSON echo" };
  const first = pair();
  first[0].content[0].arguments = args;
  const second = pair("echo", "SECOND_RESULT_中文");
  second[0].content[0].id = second[1].toolCallId = "second-source-call";
  const prepared = prepareSteps([user("start"), ...first, ...second, assistant([text("done")])]);
  assert.ok(prepared);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity), true);
  const written = rows(fixture.path);
  assert.deepEqual(written.map(r => r.step_type), [14, 15, 132, 15, 132, 15]);
  assert.deepEqual(JSON.parse(at(written[1].step_payload, 20, 7, 3).toString()), args);
  const entries = Object.fromEntries(fields(at(written[2].step_payload, 140)).filter(([number]) => number === 1).map(([, value]) => [at(value, 1).toString(), at(value, 2).toString()]));
  // Literal representations observed in native 1.5.15 payload140->1.
  assert.deepEqual(entries, { text: "JSON_ARGUMENT_中文", count: "7.5", flag: "false", empty: "", items: '["x",2,true,null,{"inner":"中"}]', nested: '{"a":1,"b":{"ok":true}}', toolSummary: "Synthetic mixed JSON echo" });
  const ids = [1, 3].map(index => at(written[index].step_payload, 20, 7, 1).toString());
  assert.notEqual(ids[0], ids[1]);
  assert.equal(ids.some(id => ["original-call", "second-source-call"].includes(id)), false);
  assert.equal(at(written[2].metadata, 4, 1).toString(), ids[0]);
  assert.equal(at(written[4].metadata, 4, 1).toString(), ids[1]);
  assert.equal(at(written[4].step_payload, 140, 2, 1).toString(), "SECOND_RESULT_中文");
});

test("writes only the proven Text then PNG layout with explicit target resource authority", (t) => {
  const fixture = target(t);
  const attachment = 'EXACT_TEXT_ATTACHMENT_中文\n<file name="note.txt">content</file>\n';
  const prepared = prepareSteps([user([text("caption before image"), png]), assistant([text("seen")]), user([text(attachment)])]);
  assert.ok(prepared);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity), false);
  const outside = join(fixture.root, "not-authorized");
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, outside, fixture.identity), false);
  assert.equal(existsSync(outside), false);
  assert.deepEqual(rows(fixture.path), []);
  mkdirSync(fixture.imageDirectory, { recursive: true });
  writeFileSync(join(fixture.imageDirectory, "keep.txt"), "preexisting");
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, fixture.imageDirectory, fixture.identity), true);
  const written = rows(fixture.path);
  assert.deepEqual(written.map(r => r.step_type), [14, 15, 14]);
  assert.equal(at(written[0].step_payload, 19, 2).toString(), "caption before image");
  assert.equal(at(written[0].step_payload, 19, 9, 1).toString(), "image/png");
  assert.deepEqual(at(written[0].step_payload, 19, 9, 2), Buffer.from(png.data, "base64"));
  const imagePath = at(written[0].step_payload, 19, 9, 5).toString();
  assert.equal(dirname(imagePath), fixture.imageDirectory);
  assert.deepEqual(readFileSync(imagePath), Buffer.from(png.data, "base64"));
  assert.equal(at(written[2].step_payload, 19, 2).toString(), attachment);
  assert.equal(readFileSync(join(fixture.imageDirectory, "keep.txt"), "utf8"), "preexisting");
  assert.equal(readdirSync(fixture.imageDirectory).length, 2);
});

// Real 2×2 images in each format agy takes, made with sips and cwebp.
const realImages = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=",
  jpeg: "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAqADAAQAAAABAAAAAgAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAgACAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A/n/ooooA/9k=",
  webp: "UklGRhoAAABXRUJQVlA4TA4AAAAvAUAAAAcQEf0PRET/Aw==",
  gif: "R0lGODdhAgACAIAAAAAAAP///yH5BAQAAAAALAAAAAACAAIAAAIChFEAOw==",
  heic: "AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABh21ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAOdpcHJwAAAAxmlwY28AAAATY29scm5jbHgAAgACAAaAAAAADGNsbGkAywBAAAAAFGlzcGUAAAAAAAAAAgAAAAIAAAAJaXJvdAAAAAAQcGl4aQAAAAADCAgIAAAAcmh2Y0MBA3AAAACwAAAAAAAe8AD8/fj4AAALA6AAAQAXQAEMAf//A3AAAAMAsAAAAwAAAwAecCShAAEAJEIBAQNwAAADALAAAAMAAAMAHqAUIEHAoQQYh7kWVTcCAgYAgKIAAQAJRAHAYXLIQFMkAAAAGWlwbWEAAAAAAAAAAQABBoECAwWGhAAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAG7AAAAtwAAAAFtZGF0AAAAAAAAAMcAAACzKAGvoRSQRpbf//EoVxwUWpvcAAGUu8ac4AFj8ADeAJ5qAAcuuJAgAjUsAAWmwruIAAGwHt/bqGAAK1CMUvEAGgkhC2WyMCABm223fj72PQA622tyTJJ/8ewC9gTZjEADpzELIAATC4AHAAUWugAFKLTdQAIPWAAKqHRlmAAmgsBlDlwAEe9aGoIAMX/5S2WxncAKckkotJlAUAOBkiaPD7ofKVlYH9vaJf+gOnvEP0gIku4=",
  bmp: "Qk1GAAAAAAAAADYAAAAoAAAAAgAAAP7///8BABgAAAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
};
const image = (mimeType, bytes) => ({ type: "image", mimeType, data: Buffer.from(bytes).toString("base64") });
const real = (format) => ({ type: "image", mimeType: `image/${format}`, data: realImages[format] });
const [jpeg, webp, gif, heic, bmp] = ["jpeg", "webp", "gif", "heic", "bmp"].map(real);
// A PNG of the given size in its header and of the given byte length: IHDR, an IDAT of filler (or none), IEND. Only
// its structure and limits are checked, so the filler need not decode.
const pngOf = (width, height, size = 58, idat = true) => {
  const ihdr = Buffer.alloc(25); ihdr.writeUInt32BE(13, 0); ihdr.write("IHDR", 4, "latin1"); ihdr.writeUInt32BE(width, 8); ihdr.writeUInt32BE(height, 12);
  const data = Buffer.alloc(idat ? size - 57 + 12 : 0); if (idat) { data.writeUInt32BE(size - 57, 0); data.write("IDAT", 4, "latin1"); }
  return image("image/png", Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), ihdr, data, Buffer.from("0000000049454e44ae426082", "hex")]));
};
const PLACEHOLDER = "[Pi omitted an image]";
const mediaOf = (payload) => fields(at(payload, 19)).filter(([n]) => n === 9).map(([, v]) => ({ mime: at(v, 1).toString(), bytes: at(v, 2), path: at(v, 5).toString() }));

test("imports Pi Roam's mention of an image: its text blocks joined in order, the image as native media", (t) => {
  // The message of issue #9, as Pi Roam 1.10 sends an @-mentioned image.
  const mention = user([
    text('<sender kind="person" person="p1" name="Ann"/>'), text("@image.png "),
    text('<mention n="1" type="pi__files__file" path="image.png">'), png, text("</mention>"),
  ]);
  const prepared = prepareHistory([mention, assistant([text("seen")]), user("next")]);
  assert.ok(prepared);
  assert.deepEqual(prepared.losses, { toolResultsTruncated: 0, toolResultsMissing: 0, toolImagesOmitted: 0, userImagesOmitted: 0 });
  const fixture = target(t);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared.steps, fixture.imageDirectory, fixture.identity), true);
  const [first] = rows(fixture.path);
  assert.equal(at(first.step_payload, 19, 2).toString(), '<sender kind="person" person="p1" name="Ann"/>@image.png <mention n="1" type="pi__files__file" path="image.png"></mention>');
  const media = mediaOf(first.step_payload);
  assert.equal(media.length, 1);
  assert.equal(media[0].mime, "image/png");
  assert.deepEqual(readFileSync(media[0].path), Buffer.from(png.data, "base64"));
});

test("imports several images of one message in order, each with its format, and an image-only message", (t) => {
  const formats = [jpeg, webp, gif, heic, bmp, png];
  const prepared = prepareHistory([user([text("look: "), ...formats.flatMap((im, i) => [im, text(` ${i}`)])]), assistant([text("seen")]), user([png])]);
  assert.ok(prepared);
  assert.equal(prepared.losses.userImagesOmitted, 0);
  const fixture = target(t);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared.steps, fixture.imageDirectory, fixture.identity), true);
  const [first, , last] = rows(fixture.path);
  assert.equal(at(first.step_payload, 19, 2).toString(), "look:  0 1 2 3 4 5");
  const media = mediaOf(first.step_payload);
  assert.deepEqual(media.map(m => m.mime), ["image/jpeg", "image/webp", "image/gif", "image/heic", "image/bmp", "image/png"]);
  assert.deepEqual(media.map(m => m.path.split(".").at(-1)), ["jpeg", "webp", "gif", "heic", "bmp", "png"]);
  media.forEach((m, i) => { assert.deepEqual(m.bytes, Buffer.from(formats[i].data, "base64")); assert.deepEqual(readFileSync(m.path), m.bytes); });
  assert.equal(at(last.step_payload, 19, 2).toString(), "");
  assert.equal(mediaOf(last.step_payload).length, 1);
});

test("keeps an animated WebP and a JPEG with data after its end marker (a motion photo)", () => {
  const chunk = (type, body) => { const h = Buffer.alloc(8); h.write(type, 0, "latin1"); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body, Buffer.alloc(body.length & 1)]); };
  const still = Buffer.from(realImages.webp, "base64"), frame = still.subarray(12);
  const vp8x = Buffer.alloc(10); vp8x[0] = 0x02; vp8x.writeUIntLE(1, 4, 3); vp8x.writeUIntLE(1, 7, 3);
  // A 2×2 frame (sizes minus one at bytes 6 and 9), as the still image is.
  const anmf = Buffer.alloc(16); anmf.writeUIntLE(1, 6, 3); anmf.writeUIntLE(1, 9, 3);
  const body = Buffer.concat([chunk("VP8X", vp8x), chunk("ANIM", Buffer.alloc(6)), chunk("ANMF", Buffer.concat([anmf, frame]))]);
  const riff = Buffer.alloc(12); riff.write("RIFF", 0, "latin1"); riff.writeUInt32LE(body.length + 4, 4); riff.write("WEBP", 8, "latin1");
  const motion = Buffer.concat([Buffer.from(realImages.jpeg, "base64"), Buffer.from("0000001866747970697336", "hex"), Buffer.alloc(64)]);
  const prepared = prepareHistory([user([image("image/webp", Buffer.concat([riff, body])), image("image/jpeg", motion)])]);
  assert.equal(prepared.losses.userImagesOmitted, 0);
  assert.deepEqual(prepared.steps[0].images.map(i => i.mimeType), ["image/webp", "image/jpeg"]);
});

test("a HEIC of many meta boxes is checked without searching past each box", () => {
  // Its `ftyp`, then 12-byte `meta` boxes without an image size, and a `mdat` whose data holds "ispe" bytes.
  const n = 300_000, boxes = Buffer.alloc(12 * n);
  for (let i = 0; i < n; i++) { boxes.writeUInt32BE(12, i * 12); boxes.write("meta", i * 12 + 4, "latin1"); }
  const ftyp = Buffer.from(realImages.heic, "base64"), size = ftyp.readUInt32BE(0);
  const mdat = Buffer.concat([Buffer.from("0000001c6d646174", "hex"), Buffer.from("00000014697370650000000000000002", "hex"), Buffer.alloc(4)]);
  const data = Buffer.concat([ftyp.subarray(0, size), boxes, mdat]);
  const started = performance.now(), prepared = prepareHistory([user([image("image/heic", data)])]);
  assert.ok(performance.now() - started < 2000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(prepared?.losses.userImagesOmitted, 1);
});

test("an image agy would refuse becomes a placeholder where it was, counted as omitted", () => {
  const big = (size) => pngOf(10, 10, size);
  const refused = [
    image("image/tiff", Buffer.from("49492a000800000000000000", "hex")),
    { ...png, data: "not base64!" },
    image("image/png", Buffer.from("not an image at all")),
    pngOf(40000, 1),
    pngOf(1, 32769),
    pngOf(0, 1),
    pngOf(1, 1, 45, false),
    pngOf(1, 1, 57),
    image("image/gif", Buffer.concat([Buffer.from("GIF89a"), Buffer.from([2, 0, 2, 0, 0, 0, 0, 0x21, 0xfe, 1, 0x2c, 0, 0x3b])])),
    (() => { const b = Buffer.from(realImages.bmp, "base64"); b.writeUInt32LE(0, 10); return image("image/bmp", b); })(),
    // A BMP whose DIB header has no known size.
    (() => { const b = Buffer.from(realImages.bmp, "base64"); b.writeUInt32LE(0, 14); return image("image/bmp", b); })(),
    (() => { const b = Buffer.from(realImages.webp, "base64"); b.writeUInt32LE(b.readUInt32LE(16) + 4, 16); return image("image/webp", b); })(),
    image("image/gif", Buffer.concat([Buffer.from("GIF89a"), Buffer.from([2, 0, 2, 0, 0, 0, 0, 0x3b])])),
    (() => { const b = Buffer.alloc(30); b.write("RIFF", 0); b.writeUInt32LE(22, 4); b.write("WEBP", 8); b.write("VP8X", 12); b.writeUInt32LE(10, 16); return image("image/webp", b); })(),
    big(20_000_001),
    image("image/png", Buffer.from(realImages.png, "base64").subarray(0, -12)),
    image("image/jpeg", Buffer.from(realImages.jpeg, "base64").subarray(0, -2)),
    image("image/webp", Buffer.from(realImages.webp, "base64").subarray(0, -1)),
    // A JPEG cut inside its scan header, an FF D9 after the cut.
    image("image/jpeg", Buffer.concat([Buffer.from(realImages.jpeg, "base64").subarray(0, 755), Buffer.from([0xff, 0xd9])])),
    image("image/bmp", Buffer.from(realImages.bmp, "base64").subarray(0, -1)),
    image("image/heic", Buffer.from(realImages.heic, "base64").subarray(0, -1)),
    image("image/heic", Buffer.from(Buffer.from(realImages.heic, "base64").toString("latin1").replaceAll("heic", "avif"), "latin1")),
  ];
  for (const im of refused) {
    const prepared = prepareHistory([user([text("a "), im, text(" b")])]);
    assert.ok(prepared);
    assert.deepEqual(prepared.steps, [{ role: "user", text: `a ${PLACEHOLDER} b` }]);
    assert.equal(prepared.losses.userImagesOmitted, 1);
  }
  // Up to 30 MB of images in one message: the ones after go.
  const kept = prepareHistory([user([big(15_000_000), big(15_000_000), big(1000), text("end")])]);
  assert.equal(kept.losses.userImagesOmitted, 1);
  assert.equal(kept.steps[0].role, "image");
  assert.equal(kept.steps[0].text, `${PLACEHOLDER}end`);
  assert.equal(kept.steps[0].images.length, 2);
  // Base64 wrapped across lines, as the live prompt accepts it, is the same image.
  const wrapped = prepareHistory([user([{ ...png, data: png.data.replace(/.{16}/g, (line) => line + "\n") }])]);
  assert.equal(wrapped.losses.userImagesOmitted, 0);
  assert.deepEqual(wrapped.steps[0].images[0].data, Buffer.from(png.data, "base64"));
  // Each omitted image counts, also two in one message.
  const tiff = image("image/tiff", Buffer.from("49492a00", "hex"));
  assert.equal(prepareHistory([user([tiff, text(" "), tiff])]).losses.userImagesOmitted, 2);
  // A message whose images all go is plain text.
  assert.deepEqual(prepareHistory([user([image("image/tiff", Buffer.from("49492a00", "hex"))])]).steps, [{ role: "user", text: PLACEHOLDER }]);
});

test("writes multiple text blocks using the native MCP newline separator", (t) => {
  const input = pair();
  input[1].content = [text("BLOCK_A_甲\nEND_A"), text("BLOCK_B_乙\nEND_B"), text("BLOCK_C_丙\nEND_C")];
  const { written } = importAndRead(t, input);
  assert.equal(at(written[1].step_payload, 140, 2, 1).toString(), "BLOCK_A_甲\nEND_A\nBLOCK_B_乙\nEND_B\nBLOCK_C_丙\nEND_C");
});

test("writes failed MCP results with native error status and matching error details", (t) => {
  const input = pair("echo", "SYNTHETIC_FAILURE_错误_SENTINEL");
  input[1].isError = true;
  const { written: [, result] } = importAndRead(t, input);
  assert.equal(result.status, 7);
  assert.equal(at(result.step_payload, 4), 7);
  assert.deepEqual(Buffer.from(result.error_details), at(result.step_payload, 31));
  assert.equal(at(result.error_details, 2).toString(), "SYNTHETIC_FAILURE_错误_SENTINEL");
  assert.equal(at(result.error_details, 3).toString(), "SYNTHETIC_FAILURE_错误_SENTINEL");
  assert.ok(at(result.step_payload, 140, 2));
  assert.equal(at(result.step_payload, 140, 2, 1), undefined);
});

test("keeps assistant text and its call in one native planner step", (t) => {
  const input = pair();
  input[0].content.unshift(text("ASSISTANT_BEFORE_CALL_甲_SENTINEL"));
  const { written } = importAndRead(t, input);
  assert.deepEqual(written.map(row => row.step_type), [15, 132]);
  assert.equal(at(written[0].step_payload, 20, 1).toString(), "ASSISTANT_BEFORE_CALL_甲_SENTINEL");
  assert.equal(at(written[0].step_payload, 20, 8).toString(), "ASSISTANT_BEFORE_CALL_甲_SENTINEL");
  assert.equal(at(written[0].step_payload, 20, 7, 1).toString(), at(written[1].metadata, 4, 1).toString());
});

test("keeps a parallel tool batch grouped with results normalized to call order", (t) => {
  const first = pair(), second = pair("echo", "SECOND_RESULT_中文");
  first[0].content[0].arguments = { slot: "one" };
  second[0].content[0].arguments = { slot: "two" };
  second[0].content[0].id = second[1].toolCallId = "second-source-call";
  const group = assistant([text("GROUP_LEADING_乙"), first[0].content[0], second[0].content[0]], "toolUse");
  const { written } = importAndRead(t, [group, second[1], first[1]]);
  assert.deepEqual(written.map(row => row.step_type), [15, 132, 132]);
  const calls = fields(at(written[0].step_payload, 20)).filter(([number]) => number === 7).map(([, value]) => value);
  assert.deepEqual(calls.map(call => JSON.parse(at(call, 3).toString())), [{ slot: "one" }, { slot: "two" }]);
  const ids = calls.map(call => at(call, 1).toString());
  assert.equal(new Set(ids).size, 2);
  assert.equal(ids.some(id => ["original-call", "second-source-call"].includes(id)), false);
  assert.equal(at(written[0].step_payload, 20, 1).toString(), "GROUP_LEADING_乙");
  assert.equal(at(written[0].step_payload, 20, 8).toString(), "GROUP_LEADING_乙");
  assert.equal(at(written[1].metadata, 4, 1).toString(), ids[0]);
  assert.equal(at(written[2].metadata, 4, 1).toString(), ids[1]);
  assert.equal(at(written[1].step_payload, 140, 2, 1).toString(), "COMPLETED_中文");
  assert.equal(at(written[2].step_payload, 140, 2, 1).toString(), "SECOND_RESULT_中文");
  assert.deepEqual(prepareSteps([group, first[1]]).slice(1).map(step => [step.text, step.isError]), [["COMPLETED_中文", false], ["No result provided", true]]);
  for (const results of [[first[1], first[1]], [first[1], user("gap"), second[1]]]) {
    assert.equal(prepareSteps([group, ...results]), undefined);
  }
});

test("replaces tool-result images with explicit text placeholders without image files", (t) => {
  const input = pair();
  input[1].content = [text("IMAGE_BEFORE"), png, text("IMAGE_AFTER"), png];
  const { fixture, written: [, result] } = importAndRead(t, input);
  assert.equal(at(result.step_payload, 140, 2, 1).toString(), "IMAGE_BEFORE\n[Pi omitted an image]\nIMAGE_AFTER\n[Pi omitted an image]");
  assert.equal(at(result.step_payload, 140, 2, 4), undefined);
  assert.equal(existsSync(fixture.imageDirectory), false);
});

test("imports retired tool names while validating call names and IDs", (t) => {
  const { written } = importAndRead(t, pair("retired_tool"));
  assert.equal(at(written[0].step_payload, 20, 7, 2).toString(), "mcp_pi_retired_tool");
  assert.equal(at(written[1].metadata, 4, 2).toString(), "mcp_pi_retired_tool");
  for (const name of ["", 42, "\ud800"]) assert.equal(prepareSteps(pair(name)), undefined);
  for (const id of ["", 42]) {
    const invalid = pair();
    invalid[0].content[0].id = invalid[1].toolCallId = id;
    assert.equal(prepareSteps(invalid), undefined);
  }
});

test("imports what Pi keeps of a turn: a cut-off answer, split text, namespaced calls, calls without results, empty results", (t) => {
  const call = (id, extra = {}) => ({ type: "toolCall", id, name: "echo", arguments: { text: id }, ...extra });
  const result = (id, content = [text("done " + id)]) => ({ role: "toolResult", toolCallId: id, toolName: "echo", isError: false, content, timestamp: 0 });
  const input = [
    user("start"), assistant([text("cut off")], "length"),
    user("again"), assistant([text("one "), text("answer")]),
    assistant([text("before"), call("a"), text("after")], "toolUse"), result("a"),
    assistant([call("b", { namespace: "other" }), call("c")], "toolUse"), result("c", []),
    assistant([call("d")], "toolUse"), user("next"),
  ];
  const before = structuredClone(input), prepared = prepareHistory(input);
  assert.deepEqual(input, before);
  assert.deepEqual(prepared.losses, { toolResultsTruncated: 0, toolResultsMissing: 2, toolImagesOmitted: 0, userImagesOmitted: 0 });
  assert.deepEqual(prepared.steps.map((s) => s.role === "result" ? [s.role, s.text, s.isError] : [s.role, s.text]), [
    ["user", "start"], ["assistant", "cut off"], ["user", "again"], ["assistant", "one answer"],
    ["call", "before\n\nafter"], ["result", "done a", false],
    ["call", undefined], ["result", "No result provided", true], ["result", "", false],
    ["call", undefined], ["result", "No result provided", true], ["user", "next"],
  ]);
  assert.deepEqual(prepared.steps[6].calls.map((c) => c.name), ["echo", "echo"]);
  assert.equal(prepareSteps([assistant([text("do not"), call("e"), text(""), text("retry")], "toolUse"), result("e")])[0].text, "do not\n\nretry");
  const fixture = target(t);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared.steps, undefined, fixture.identity), true);
  const written = rows(fixture.path);
  assert.equal(at(written[7].error_details, 2).toString(), "No result provided");
  assert.equal(at(written[8].step_payload, 140, 2, 1).toString(), "");
});

test("rejects the entire history for unsupported visible layouts, states, arguments or pairings", () => {
  let deepArguments = { text: "leaf" };
  for (let i = 0; i < 6000; i++) deepArguments = { nested: deepArguments };
  const invalid = [
    [pair()[0], { ...pair()[1], isError: undefined }],
    [...pair(), ...pair()],
    [assistant([text("partial")], "pending")],
    [{ ...assistant([text("deferred")]), deferred: { id: "token" } }],
    [assistant([{ ...pair()[0].content[0], arguments: { count: NaN } }], "toolUse"), pair()[1]],
    [assistant([{ ...pair()[0].content[0], arguments: { count: -0 } }], "toolUse"), pair()[1]],
    [assistant([{ ...pair()[0].content[0], arguments: deepArguments }], "toolUse"), pair()[1]],
    [assistant([{ ...pair()[0].content[0], argumentsError: "invalid JSON" }], "toolUse"), pair()[1]],
    pair(""),
  ];
  invalid.forEach((messages, i) => assert.equal(prepareSteps([user("valid prefix"), ...messages]), undefined, `case ${i}`));
  assert.equal(prepareSteps([user([text("a"), text("b")])])[0].text, "ab");
  assert.equal(prepareSteps([]), undefined);
  assert.equal(prepareSteps([assistant([{ type: "thinking", thinking: "hidden" }])]), undefined);
  assert.ok(prepareSteps([user([text("visible")]), assistant([{ type: "thinking", thinking: "hidden" }]), ...pair()]));
});

test("bounds only the target tool result with exact UTF-8 head, omission count and original tail", (t) => {
  const boundary = "中".repeat(16384);
  assert.equal(prepareSteps(pair("echo", boundary))[1].text, boundary);
  assert.equal(prepareSteps(pair("echo", boundary + "!"))[1].text,
    "中".repeat(8181) + "\n<truncated 66 of 49153 bytes from the middle of the output>\n" + "中".repeat(8181) + "!");
  const footer = "\n\n[896 more lines in file. Use offset=129 to continue.]";
  const input = pair("echo", "😀".repeat(20000) + footer);
  const original = structuredClone(input);
  const prepared = prepareSteps(input);
  assert.ok(prepared);
  const expected = "😀".repeat(6136) + "\n<truncated 30968 of 80055 bytes from the middle of the output>\n" + "😀".repeat(6122) + footer;
  assert.equal(prepared[1].text, expected);
  assert.equal(Buffer.byteLength(expected), 49151);
  assert.ok(expected.isWellFormed());
  assert.equal(expected.includes("\ufffd"), false);
  assert.equal(80055 - 6136 * 4 - (6122 * 4 + 55), 30968);
  const fixture = target(t);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity), true);
  assert.equal(at(rows(fixture.path)[1].step_payload, 140, 2, 1).toString(), expected);
  assert.deepEqual(input, original);
});

test("reserves the native error prefix before clipping to preserve the original tail", (t) => {
  const prefix = "Encountered error in tool execution: ";
  const footer = "\n\n[896 more lines in file. Use offset=129 to continue.]";
  const input = pair("echo", prefix + "😀".repeat(20000) + footer);
  input[1].isError = true;
  const before = structuredClone(input);
  const prepared = prepareSteps(input);
  const expected = prefix + "😀".repeat(6122) + "\n<truncated 31044 of 80092 bytes from the middle of the output>\n" + "😀".repeat(6117) + footer;
  assert.equal(Buffer.byteLength(prepared[1].text), 49112);
  assert.equal(prepared[1].text, expected);
  assert.equal(Buffer.byteLength(expected), 49112);
  assert.equal(Buffer.byteLength(prefix + expected), 49149);
  const fixture = target(t);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity), true);
  assert.equal(at(rows(fixture.path)[1].error_details, 2).toString(), expected);
  assert.equal(at(rows(fixture.path)[1].error_details, 3).toString(), expected);
  assert.deepEqual(input, before);
});

const outputsOf = (fixture) => join(fixture.root, "brain", fixture.sessionId, ".system_generated", "steps");
const SAVED = "\n\nThe output was large and was saved to: ";

test("saves an over-limit tool result where agy saves its own and points to it after the kept head and tail", (t) => {
  for (const isError of [false, true]) {
    const body = "HEAD" + "😀".repeat(20000) + "TAIL";
    const input = [user("start"), ...pair("echo", body)];
    input[2].isError = isError;
    const prepared = prepareHistory(input), before = structuredClone(prepared.steps);
    assert.equal(prepared.losses.toolResultsTruncated, 1);
    const fixture = target(t), file = join(outputsOf(fixture), "2", "output.txt"), saved = [];
    assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared.steps, undefined, fixture.identity, "pi", outputsOf(fixture), () => saved.push(file)), true);
    assert.deepEqual(saved, [file]);
    assert.equal(readFileSync(file, "utf8"), body);
    const sentence = SAVED + pathToFileURL(file).href, row = rows(fixture.path)[2];
    const written = (isError ? at(row.error_details, 2) : at(row.step_payload, 140, 2, 1)).toString();
    assert.equal(written, boundedToolResultText(body, isError, Buffer.byteLength(sentence)) + sentence);
    assert.ok(Buffer.byteLength(written) <= 48 * 1024 - (isError ? 37 : 0));
    assert.ok(written.startsWith("HEAD") && written.includes("TAIL" + sentence));
    assert.match(written, new RegExp(`\\n<truncated \\d+ of ${Buffer.byteLength(body)} bytes from the middle of the output>\\n`));
    assert.deepEqual(prepared.steps, before);
  }
});

test("keeps the shortened result without a file when its file cannot be written where agy keeps its own", (t) => {
  const body = "x".repeat(60000), prepared = prepareSteps([user("start"), ...pair("echo", body)]), shortened = prepared[2].text;
  const written = (fixture, outputs) => {
    assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity, "pi", outputs, () => assert.fail("nothing saved")), true);
    return at(rows(fixture.path)[2].step_payload, 140, 2, 1).toString();
  };
  const elsewhere = target(t), other = join(elsewhere.root, "elsewhere");
  assert.equal(written(elsewhere, other), shortened);
  assert.equal(existsSync(other), false);
  const taken = target(t), file = join(outputsOf(taken), "2", "output.txt");
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, "agy's own");
  assert.equal(written(taken, outputsOf(taken)), shortened);
  assert.equal(readFileSync(file, "utf8"), "agy's own");
  for (const level of ["brain", "session", "generated", "steps", "step"]) {
    const fixture = target(t), outside = join(fixture.root, "outside");
    mkdirSync(outside);
    const directory = { brain: join(fixture.root, "brain"), session: join(fixture.root, "brain", fixture.sessionId), generated: dirname(outputsOf(fixture)), steps: outputsOf(fixture), step: join(outputsOf(fixture), "2") }[level];
    mkdirSync(dirname(directory), { recursive: true });
    symlinkSync(outside, directory, "dir");
    assert.equal(written(fixture, outputsOf(fixture)), shortened, level);
    assert.deepEqual(readdirSync(outside), [], level);
  }
  const small = target(t);
  assert.equal(writeHistory(small.path, small.sessionId, prepareSteps(pair()), undefined, small.identity, "pi", outputsOf(small)), true);
  assert.equal(at(rows(small.path)[1].step_payload, 140, 2, 1).toString(), "COMPLETED_中文");
  assert.equal(existsSync(join(small.root, "brain")), false);
});

test("removes the result files it wrote if any insertion fails", (t) => {
  const fixture = target(t, "CHECK (idx <> 3)");
  const prepared = prepareSteps([user("start"), ...pair("echo", "x".repeat(60000)), assistant([text("after")])]);
  assert.throws(() => writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity, "pi", outputsOf(fixture)), /CHECK constraint failed/);
  assert.deepEqual(rows(fixture.path), []);
  assert.equal(existsSync(join(outputsOf(fixture), "2", "output.txt")), false);
});

test("splits historical users losslessly while preserving full assistant text", (t) => {
  for (const body of ["x".repeat(185001), "中文".repeat(40000), "😀".repeat(50000) + "\n\nFINAL instruction"]) {
    const input = [user(body)], original = structuredClone(input);
    const prepared = prepareHistory(input);
    assert.equal(prepared.steps.map(step => step.text).join(""), body);
    assert.ok(prepared.steps.every(step => step.role === "user" && Buffer.byteLength(step.text) <= 185000 && step.text.isWellFormed()));
    assert.deepEqual(prepared.losses, { toolResultsTruncated: 0, toolResultsMissing: 0, toolImagesOmitted: 0, userImagesOmitted: 0 });
    const fixture = target(t);
    assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared.steps, undefined, fixture.identity), true);
    assert.equal(rows(fixture.path).map(row => at(row.step_payload, 19, 2).toString()).join(""), body);
    assert.deepEqual(input, original);
  }
  const body = "a".repeat(180000) + "\r\n\r\n" + "中".repeat(4000) + "\n\nEND";
  const prepared = prepareSteps([user(body)]);
  assert.equal(prepared[0].text, "a".repeat(180000) + "\r\n\r\n");
  assert.equal(prepared.map(step => step.text).join(""), body);
  const longAssistant = "乙".repeat(100000);
  assert.equal(prepareSteps([assistant([text(longAssistant)])])[0].text, longAssistant);
  assert.equal(prepareSteps([user("x".repeat(185000))])[0].text.length, 185000);
});

test("preserves more than 500 KB across complete turns and parallel tool batches", (t) => {
  assert.deepEqual(HISTORY_IMPORT_POLICY, { revision: 6 });
  const input = [];
  for (let turn = 0; turn < 3; turn++) {
    const calls = ["one", "two"].map(name => ({ type: "toolCall", id: turn + name, name: "echo", arguments: { value: name.repeat(30000) } }));
    input.push(user("u".repeat(110000)), assistant([text("a".repeat(100000))]), assistant(calls, "toolUse"),
      ...[...calls].reverse().map(call => ({ role: "toolResult", toolCallId: call.id, toolName: "echo", isError: false, content: [text(call.id)], timestamp: 0 })),
      assistant([text("end " + turn)]));
  }
  const original = structuredClone(input), prepared = prepareHistory(input);
  assert.ok(prepared.steps.reduce((sum, step) => sum + Buffer.byteLength(step.text ?? ""), 0) > 500000);
  assert.deepEqual(prepared.steps.map(step => step.role), Array.from({ length: 3 }, () => ["user", "assistant", "call", "result", "result", "assistant"]).flat());
  assert.deepEqual(prepared.losses, { toolResultsTruncated: 0, toolResultsMissing: 0, toolImagesOmitted: 0, userImagesOmitted: 0 });
  const fixture = target(t);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared.steps, undefined, fixture.identity), true);
  const written = rows(fixture.path);
  assert.equal(written.length, input.length);
  for (let turn = 0; turn < 3; turn++) {
    const offset = turn * 6;
    assert.equal(at(written[offset].step_payload, 19, 2).toString(), input[offset].content);
    assert.equal(at(written[offset + 1].step_payload, 20, 1).toString(), input[offset + 1].content[0].text);
    assert.deepEqual(prepared.steps[offset + 2].calls.map(call => call.arguments), input[offset + 2].content.map(call => call.arguments));
    assert.deepEqual(prepared.steps.slice(offset + 3, offset + 5).map(step => step.text), [turn + "one", turn + "two"]);
    assert.equal(at(written[offset + 5].step_payload, 20, 1).toString(), "end " + turn);
  }
  assert.deepEqual(input, original);
});

test("preserves user text above 1 MB in bounded UTF-8 chunks without changing delimiters or tail instructions", (t) => {
  for (const body of ["x".repeat(1100000), ("中文😀\r\n\r\n").repeat(80000) + "FINAL instruction"]) {
    assert.ok(Buffer.byteLength(body) > 1000000);
    const input = [user(body)], original = structuredClone(input), prepared = prepareHistory(input);
    assert.ok(prepared.steps.every(step => step.role === "user" && step.text.isWellFormed() && Buffer.byteLength(step.text) <= 185000));
    assert.equal(prepared.steps.map(step => step.text).join(""), body);
    const fixture = target(t);
    assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared.steps, undefined, fixture.identity), true);
    assert.equal(rows(fixture.path).map(row => at(row.step_payload, 19, 2).toString()).join(""), body);
    assert.deepEqual(input, original);
  }
});

test("shared tool normalization preserves the exact native byte limits and error prefix budget", () => {
  for (const isError of [false, true]) {
    const limit = 48 * 1024 - (isError ? 37 : 0);
    const exact = "x".repeat(limit);
    assert.equal(boundedToolResultText(exact, isError), exact);
    const body = "😀".repeat(20000) + "FINAL";
    const bounded = boundedToolResultText(body, isError);
    assert.ok(Buffer.byteLength(bounded) <= limit);
    assert.ok(bounded.isWellFormed());
    assert.ok(bounded.endsWith("FINAL"));
    const input = pair("echo", body);
    input[1].isError = isError;
    assert.equal(prepareSteps(input)[1].text, bounded);
    const reserved = boundedToolResultText(body, isError, 100);
    assert.ok(Buffer.byteLength(reserved) <= limit - 100 && Buffer.byteLength(reserved) > limit - 110);
    assert.ok(reserved.endsWith("FINAL"));
  }
  assert.throws(() => prepareSteps([user([text("x".repeat(185001)), png])]), /Antigravity prompt is too long/);
});

test("omits validated empty assistant text but preserves whitespace and empty call-leading text", () => {
  const completed = pair();
  completed[0].content.unshift(text(""));
  const input = [user("task"), assistant([text("")]),
    assistant([{ type: "thinking", thinking: "hidden" }]),
    assistant([{ type: "thinking", thinking: "hidden" }, text("")]),
    assistant([text(" \n")]), ...completed];
  const before = structuredClone(input);
  const prepared = prepareSteps(input);
  assert.deepEqual(prepared.map(step => step.role), ["user", "assistant", "call", "result"]);
  assert.equal(prepared[1].text, " \n");
  assert.equal(prepared[2].text, "");
  assert.deepEqual(input, before);
  for (const invalid of [assistant([text("")], "toolUse"),
    { ...assistant([text("")]), errorMessage: "metadata" },
    { ...assistant([text("")]), deferred: { id: "token" } }]) {
    assert.equal(prepareSteps([user("task"), invalid]), undefined);
  }
  for (const empty of [assistant([text("")], "length"), assistant([text(""), text("")])]) assert.deepEqual(prepareSteps([user("task"), empty]), [{ role: "user", text: "task" }]);
  assert.equal(prepareSteps([assistant([text("")])]), undefined);
});

test("formats the omission marker as agy's own for a result cut in the middle", () => {
  assert.equal(formatOmission(1, 80055), "<truncated 1 of 80055 bytes from the middle of the output>");
  assert.equal(formatOmission(30968, 80055), "<truncated 30968 of 80055 bytes from the middle of the output>");
});

test("reports exact loss fields without counting literal markers or invisible assistants", () => {
  const literal = "[Pi omitted 1 byte]\n<truncated 1 of 2 bytes from the middle of the output>\n[Pi omitted 1 earlier message]\n[Pi omitted an image]";
  const input = [user(literal), assistant([{ type: "thinking", thinking: "hidden" }]),
    assistant([text("")]), ...pair("echo", literal)];
  const before = structuredClone(input);
  const prepared = prepareHistory(input);
  assert.deepEqual(Object.keys(prepared).sort(), ["losses", "steps"]);
  assert.deepEqual(prepared.losses, { toolResultsTruncated: 0, toolResultsMissing: 0, toolImagesOmitted: 0, userImagesOmitted: 0 });
  assert.equal(prepared.steps[0].text, literal);
  assert.equal(prepared.steps.at(-1).text, literal);
  assert.deepEqual(input, before);
});

test("counts only truncated result messages separately from source image blocks", () => {
  const first = pair(), second = pair();
  second[0].content[0].id = second[1].toolCallId = "second-call";
  first[1].content = [text("a".repeat(60000)), png];
  second[1].content = [png, text("b".repeat(60000))];
  second[1].isError = true;
  const input = [user("x".repeat(185001)), user([text("y".repeat(185000)), png]), ...first, ...second];
  const before = structuredClone(input);
  const prepared = prepareHistory(input);
  assert.deepEqual(prepared.losses, { toolResultsTruncated: 2, toolResultsMissing: 0, toolImagesOmitted: 2, userImagesOmitted: 0 });
  assert.deepEqual(prepared.steps.map(step => step.role), ["user", "user", "image", "call", "result", "call", "result"]);
  assert.ok(Buffer.byteLength(prepared.steps[4].text) <= 49152);
  assert.ok(Buffer.byteLength(prepared.steps[6].text) <= 49115);
  assert.deepEqual(input, before);
});

test("rejects unpaired UTF-16 surrogates instead of silently replacing visible data", () => {
  assert.equal(prepareSteps([user("lone \ud800")]), undefined);
  assert.equal(prepareSteps(pair("echo", "x".repeat(26000) + "\ud800" + "x".repeat(26000))), undefined);
  const malformed = assistant([{ ...pair()[0].content[0], arguments: { nested: { "\ud800": "\udfff" } } }], "toolUse");
  assert.equal(prepareSteps([user("valid prefix"), malformed, pair()[1]]), undefined);
  assert.ok(prepareSteps([user("paired 😀")]));
});

test("refuses missing, nonempty, wrong-identity or incompatible targets without changing files", (t) => {
  const prepared = prepareSteps([user("import")]);
  const fixture = target(t);
  const missing = join(fixture.root, "missing.db");
  assert.equal(writeHistory(missing, fixture.sessionId, prepared, undefined, fixture.identity), false);
  assert.equal(existsSync(missing), false);
  const mutations = [
    () => {},
    db => db.exec("INSERT INTO steps (idx) VALUES (0)"),
    db => db.exec("ALTER TABLE steps ADD COLUMN incompatible TEXT"),
  ];
  for (let i = 0; i < mutations.length; i++) {
    const targetFixture = target(t);
    const db = new DatabaseSync(targetFixture.path); mutations[i](db); db.close();
    const before = readFileSync(targetFixture.path);
    assert.equal(writeHistory(targetFixture.path, i === 0 ? "wrong-session" : targetFixture.sessionId, prepared, undefined, targetFixture.identity), false);
    assert.deepEqual(readFileSync(targetFixture.path), before);
  }
});

test("rejects replaced targets and symlinked database ancestors", (t) => {
  const fixture = target(t);
  const prepared = prepareSteps([user("import")]);
  renameSync(fixture.path, fixture.path + ".original");
  writeFileSync(fixture.path, readFileSync(fixture.path + ".original"));
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepared, undefined, fixture.identity), false);
  const alias = join(fixture.root, "alias");
  symlinkSync(dirname(fixture.path), alias, "dir");
  assert.equal(writeHistory(join(alias, fixture.sessionId + ".db"), fixture.sessionId, prepared, undefined, statSync(fixture.path)), false);
  assert.deepEqual(rows(fixture.path), []);
});

test("rejects a target hard-linked to a neighboring database", (t) => {
  const fixture = target(t);
  const neighbor = join(dirname(fixture.path), "neighbor.db");
  linkSync(fixture.path, neighbor);
  assert.equal(writeHistory(fixture.path, fixture.sessionId, prepareSteps([user("import")]), undefined, fixture.identity), false);
  assert.deepEqual(rows(fixture.path), []);
  assert.deepEqual(rows(neighbor), []);
});

test("rejects symlinks at every image directory level", (t) => {
  for (const level of ["brain", "session", "uploads"]) {
    const fixture = target(t);
    const outside = join(fixture.root, "outside");
    mkdirSync(outside);
    const directory = level === "brain" ? join(fixture.root, "brain")
      : level === "session" ? dirname(fixture.imageDirectory) : fixture.imageDirectory;
    mkdirSync(dirname(directory), { recursive: true });
    symlinkSync(outside, directory, "dir");
    assert.equal(writeHistory(fixture.path, fixture.sessionId, prepareSteps([user([text("one"), png])]), fixture.imageDirectory, fixture.identity), false);
    assert.deepEqual(rows(fixture.path), []);
    assert.deepEqual(readdirSync(outside), []);
  }
});

test("locks before inspecting an incompatible target and does not retry busy writes", (t) => {
  const fixture = target(t);
  const db = new DatabaseSync(fixture.path);
  try {
    db.exec("ALTER TABLE steps ADD COLUMN incompatible TEXT; BEGIN IMMEDIATE");
    assert.throws(() => writeHistory(fixture.path, fixture.sessionId, prepareSteps([user("import")]), undefined, fixture.identity), /locked|busy/i);
    db.exec("ROLLBACK");
    assert.equal(writeHistory(fixture.path, fixture.sessionId, prepareSteps([user("import")]), undefined, fixture.identity), false);
    assert.deepEqual(rows(fixture.path), []);
  } finally { db.close(); }
});

test("rolls back steps and removes only new image files if any insertion fails", (t) => {
  const fixture = target(t, "CHECK (idx <> 2)");
  const identity = rows(fixture.path, "trajectory_meta");
  mkdirSync(fixture.imageDirectory, { recursive: true });
  writeFileSync(join(fixture.imageDirectory, "keep.txt"), "preexisting");
  const prepared = prepareSteps([user([text("one"), png]), assistant([text("two")]), user("three")]);
  assert.ok(prepared);
  assert.throws(() => writeHistory(fixture.path, fixture.sessionId, prepared, fixture.imageDirectory, fixture.identity), /CHECK constraint failed/);
  assert.deepEqual(rows(fixture.path), []);
  assert.deepEqual(rows(fixture.path, "trajectory_meta"), identity);
  assert.deepEqual(readdirSync(fixture.imageDirectory), ["keep.txt"]);
  assert.equal(readFileSync(join(fixture.imageDirectory, "keep.txt"), "utf8"), "preexisting");
});

test("a turn that ended without text after it spoke through message_user imports as its tool pair", () => {
  const prepared = prepareSteps([user("tell me"), ...pair("message_user", "Message sent."), assistant([])]);
  assert.ok(prepared);
  assert.deepEqual(prepared.map((step) => step.role), ["user", "call", "result"]);
  assert.equal(prepareSteps([user("tell me"), assistant([], "toolUse")]), undefined);
});
