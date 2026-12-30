import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { updateChatUploads, uploadDroppedItems } = await jiti.import("./chat-drop.ts");
const { enMessages } = await jiti.import("./i18n/messages/en.ts");
const { interpolateMessage } = await jiti.import("./i18n/format.ts");

const file = (name) => ({ kind: "file", file: new File(["x"], name) });

function chat() {
  const state = { uploads: [], mentions: [], notices: [], requests: [] };
  const target = {
    cwd: "/project",
    composerRef: { current: {
      updateUpload: (update) => { state.uploads = updateChatUploads(state.uploads, update); },
      insertText: (text) => state.mentions.push(text),
    } },
    addNotice: (notice) => state.notices.push(notice),
    t: (key, params) => interpolateMessage(enMessages[key], params),
    upload: (cwd, items, strategy, progress, signal) => {
      const response = Promise.withResolvers();
      signal.addEventListener("abort", () => response.reject(signal.reason), { once: true });
      state.requests.push({ cwd, items, strategy, progress, signal, ...response });
      return response.promise;
    },
  };
  return { state, drop: (items) => uploadDroppedItems(items, target) };
}

test("a chat upload starts at zero and waits for the response even at 100%", async () => {
  const { state, drop } = chat();
  const done = drop([file("notes.txt")]);
  await new Promise((resolve) => setImmediate(resolve));
  const [request] = state.requests;
  assert.equal(state.uploads[0].label, "Uploading notes.txt");
  assert.equal(state.uploads[0].progress, 0);
  request.progress(37);
  assert.equal(state.uploads[0].progress, 37);
  request.progress(100);
  assert.equal(state.uploads[0].progress, 100);
  assert.deepEqual(state.mentions, []);
  request.resolve({ status: 200, data: { uploaded: ["notes.txt"] } });
  await done;
  assert.deepEqual(state.uploads, []);
  assert.deepEqual(state.mentions, ["notes.txt "]);
});

test("cancelling a row aborts only that drop and gives a neutral notice", async () => {
  const { state, drop } = chat();
  const first = drop([file("one")]);
  const second = drop([file("two"), file("three")]);
  await new Promise((resolve) => setImmediate(resolve));
  const [single, batch] = state.requests;
  batch.progress(42);
  state.uploads[1].cancel();
  assert.equal(batch.signal.aborted, true);
  assert.equal(single.signal.aborted, false);
  await second;
  assert.deepEqual(state.uploads.map((row) => row.label), ["Uploading one"]);
  assert.deepEqual(state.notices, [{ type: "info", message: "Upload cancelled" }]);
  single.resolve({ status: 200, data: { uploaded: ["one"] } });
  await first;
  assert.deepEqual(state.mentions, ["one "]);
});

test("cancelling before a response is handled suppresses both uploaded and skipped paths", async () => {
  const { state, drop } = chat();
  const done = drop([file("one"), file("two")]);
  await new Promise((resolve) => setImmediate(resolve));
  state.requests[0].resolve({ status: 207, data: { uploaded: ["one"], skipped: ["two"] } });
  state.uploads[0].cancel();
  await done;
  assert.deepEqual(state.uploads, []);
  assert.deepEqual(state.mentions, []);
  assert.deepEqual(state.notices, [{ type: "info", message: "Upload cancelled" }]);
});

test("an overlapping drop can fail without clearing another drop's progress", async () => {
  const { state, drop } = chat();
  const first = drop([file("one"), file("two")]);
  const second = drop([file("three")]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.requests.length, 2);
  const [batch, single] = state.requests;
  assert.equal(batch.strategy, "skip");
  assert.deepEqual(batch.items.map((item) => item.path), ["one", "two"]);
  batch.progress(42);
  single.reject(new Error("offline"));
  await second;
  assert.equal(state.notices[0].type, "error");
  assert.deepEqual(state.uploads.map(({ label, progress }) => [label, progress]), [["Uploading 2 files", 42]]);
  batch.resolve({ status: 207, data: { uploaded: ["one"], skipped: ["two"] } });
  await first;
  assert.deepEqual(state.uploads, []);
  assert.deepEqual(state.mentions, ["one two "]);
});

test("folder progress counts the files being sent, even when only one remains", async () => {
  const { state, drop } = chat();
  const entries = ["a", ".hidden"].map((name) => ({ name, isFile: true, file: (read) => read(file(name).file) }));
  const entry = { name: "data", createReader: () => ({ readEntries: (read) => read(entries.splice(0)) }) };
  const done = drop([{ kind: "folder", name: "data", entry }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.uploads[0].label, "Uploading 1 file");
  state.requests[0].resolve({ status: 500, data: {} });
  await done;
  assert.deepEqual(state.uploads, []);
  assert.equal(state.notices[0].type, "error");
  assert.deepEqual(state.mentions, []);
});
