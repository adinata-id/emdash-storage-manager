import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

import { cancelJob } from "../src/jobs.js";
import { createPlugin } from "../src/plugin.js";
import { readState } from "../src/state.js";
import { createS3, createStorage } from "../src/storage.js";
import { startStub } from "./s3-stub.js";

const TEST_KEY = `emdash_enc_v1_${randomBytes(32).toString("base64url")}`;

beforeEach(() => {
  process.env.EMDASH_ENCRYPTION_KEY = TEST_KEY;
  globalThis[Symbol.for("emdash-storage-manager.job")] = null;
});

function createWorkspace(t) {
  const root = mkdtempSync(path.join(tmpdir(), "sm-test-"));
  const uploads = path.join(root, "uploads");
  mkdirSync(uploads, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, uploads, stateFile: path.join(root, "storage-manager.json") };
}

function writeLocal(uploads, key, content) {
  const full = path.join(uploads, ...key.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function readLocal(uploads, key) {
  return readFileSync(path.join(uploads, ...key.split("/")));
}

async function callRoute(plugin, name, input) {
  return plugin.routes[name].handler({ input });
}

async function waitForJob(job, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (job.status === "running") {
    if (Date.now() > deadline) throw new Error("Job did not finish in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return job;
}

async function startAndWait(plugin, action) {
  const job = await callRoute(plugin, "start", { action });
  return waitForJob(job);
}

async function saveConfig(plugin, stub, overrides = {}) {
  return callRoute(plugin, "config", {
    endpoint: stub.url,
    bucket: "media",
    region: "",
    accessKeyId: "test-access-key",
    secretAccessKey: "super-secret-value",
    ...overrides,
  });
}

test("to-s3 copies nested keys with content types, pages lists, and switches mode", async (t) => {
  const stub = await startStub({ port: 0, pageSize: 2 });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });
  const files = new Map([
    ["a.txt", Buffer.from("alpha")],
    ["nested/b.png", Buffer.from("fake png bytes")],
    ["nested/deep/c.json", Buffer.from('{"ok":true}')],
    ["empty.bin", Buffer.alloc(0)],
    ["photo.jpg", Buffer.from("jpeg data")],
  ]);
  for (const [key, content] of files) writeLocal(ws.uploads, key, content);
  writeLocal(ws.uploads, ".hidden", Buffer.from("skip me"));
  writeLocal(ws.uploads, ".emdash-upload-x/body", Buffer.from("staging"));
  mkdirSync(path.join(ws.uploads, "empty-dir"), { recursive: true });

  const adapter = createStorage({ directory: ws.uploads });
  assert.equal(adapter.getPublicUrl("nested/b.png"), "/_emdash/api/media/file/nested/b.png");

  const saved = await saveConfig(plugin, stub);
  assert.deepEqual(saved, { foreignObjects: 0 });

  const job = await startAndWait(plugin, "to-s3");
  assert.equal(job.status, "completed");
  assert.equal(job.errorCount, 0);
  assert.equal(job.action, "to-s3");
  assert.equal(job.totalFiles, files.size);
  assert.equal(job.doneFiles, files.size);
  assert.equal(job.copied, files.size);
  assert.equal(job.skipped, 0);
  assert.ok(stub.stats.lists > 3, "expected paged S3 listings");
  assert.equal(stub.objects.size, files.size);
  for (const [key, content] of files) {
    const object = stub.objects.get(key);
    assert.ok(object, `missing S3 object ${key}`);
    assert.ok(object.body.equals(content), `content mismatch for ${key}`);
  }
  assert.equal(stub.objects.get("a.txt").contentType, "text/plain");
  assert.equal(stub.objects.get("nested/b.png").contentType, "image/png");
  assert.equal(stub.objects.get("nested/deep/c.json").contentType, "application/json");
  assert.equal(stub.objects.has(".hidden"), false);
  assert.equal(stub.objects.has(".emdash-upload-x/body"), false);
  assert.ok(
    [...stub.objects.keys()].every((key) => !key.startsWith(".")),
    "test objects must not remain in the bucket",
  );

  const state = readState(ws.stateFile);
  assert.equal(state.mode, "s3");
  assert.equal(state.s3.endpoint, stub.url);
  assert.equal(state.s3.bucket, "media");
  assert.equal(state.s3.region, "auto");

  // The adapter created before the transfer serves from S3 now and was not recreated.
  rmSync(path.join(ws.uploads, ..."nested/b.png".split("/")));
  const download = await adapter.download("nested/b.png");
  const bytes = Buffer.from(await new Response(download.body).arrayBuffer());
  assert.ok(bytes.equals(files.get("nested/b.png")));
  assert.equal(download.contentType, "image/png");
  assert.equal(adapter.getPublicUrl("nested/b.png"), "/_emdash/api/media/file/nested/b.png");
});

test("a same-key same-size replacement is copied again on the next run", async (t) => {
  const stub = await startStub({ port: 0, pageSize: 2 });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });
  const key = "16VYFGCA8QYN66GVVXQ2CZVBB2.png";
  writeLocal(ws.uploads, key, Buffer.from("AAAA"));
  await saveConfig(plugin, stub);

  const first = await startAndWait(plugin, "to-s3");
  assert.equal(first.status, "completed");
  assert.ok(stub.objects.get(key).body.equals(Buffer.from("AAAA")));

  const back = await startAndWait(plugin, "to-local");
  assert.equal(back.status, "completed");
  assert.equal(readState(ws.stateFile).mode, "local");
  assert.ok(stub.objects.get(key).body.equals(Buffer.from("AAAA")));

  writeLocal(ws.uploads, key, Buffer.from("BBBB"));
  const second = await startAndWait(plugin, "to-s3");
  assert.equal(second.status, "completed");
  assert.equal(second.copied, 1);
  assert.equal(second.skipped, 0);
  assert.ok(stub.objects.get(key).body.equals(Buffer.from("BBBB")));
  assert.equal(readState(ws.stateFile).mode, "s3");
});

test("one failing PUT fails the job, keeps local mode, and a re-run copies only the missing file", async (t) => {
  const stub = await startStub({
    port: 0,
    pageSize: 2,
    failPut: (key) => key === "nested/fail.png",
  });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });
  writeLocal(ws.uploads, "a.txt", Buffer.from("a"));
  writeLocal(ws.uploads, "nested/fail.png", Buffer.from("fail"));
  writeLocal(ws.uploads, "z.txt", Buffer.from("z"));
  await saveConfig(plugin, stub);

  const failing = await startAndWait(plugin, "to-s3");
  assert.equal(failing.status, "failed");
  assert.equal(failing.errorCount, 1);
  assert.equal(failing.errors.length, 1);
  assert.equal(failing.errors[0].key, "nested/fail.png");
  assert.match(failing.errors[0].message, /AccessDenied|Simulated PUT failure/);
  assert.equal(readState(ws.stateFile).mode, "local");
  assert.equal(stub.objects.has("nested/fail.png"), false);
  assert.equal(stub.objects.has("a.txt"), true);
  assert.equal(stub.objects.has("z.txt"), true);
  assert.equal(existsSync(path.join(ws.uploads, "nested", "fail.png")), true);

  stub.failPut = false;
  const resumed = await startAndWait(plugin, "to-s3");
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.copied, 1);
  assert.equal(resumed.skipped, 2);
  assert.equal(readState(ws.stateFile).mode, "s3");
  for (const key of ["a.txt", "nested/fail.png", "z.txt"]) {
    assert.equal(stub.objects.has(key), true);
  }
});

test("cancelling a running transfer leaves the mode unchanged", async (t) => {
  const stub = await startStub({ port: 0 });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });
  writeLocal(ws.uploads, "a.txt", Buffer.from("a"));
  await saveConfig(plugin, stub);

  const startPromise = callRoute(plugin, "start", { action: "to-s3" });
  cancelJob();
  const job = await startPromise;
  await waitForJob(job);
  assert.equal(job.status, "cancelled");
  assert.equal(readState(ws.stateFile).mode, "local");
  assert.equal(stub.objects.has("a.txt"), false);
});

test("in s3 mode local-only files are served, delete removes both copies, and uploads survive to-local", async (t) => {
  const stub = await startStub({ port: 0 });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });
  writeLocal(ws.uploads, "a.txt", Buffer.from("aaa"));
  writeLocal(ws.uploads, "b.txt", Buffer.from("bbb"));
  await saveConfig(plugin, stub);
  const toS3 = await startAndWait(plugin, "to-s3");
  assert.equal(toS3.status, "completed");
  assert.equal(readState(ws.stateFile).mode, "s3");

  writeLocal(ws.uploads, "local-only.txt", Buffer.from("local only"));
  const adapter = createStorage({ directory: ws.uploads });
  const servedLocal = await adapter.download("local-only.txt");
  assert.equal(
    Buffer.from(await new Response(servedLocal.body).arrayBuffer()).toString(),
    "local only",
  );
  assert.equal(await adapter.exists("local-only.txt"), true);
  assert.equal(await adapter.exists("missing.txt"), false);

  await adapter.delete("a.txt");
  assert.equal(stub.objects.has("a.txt"), false);
  assert.equal(existsSync(path.join(ws.uploads, "a.txt")), false);
  assert.equal(await adapter.exists("a.txt"), false);
  assert.equal(stub.objects.has("b.txt"), true);

  await adapter.upload({
    key: "new-upload.txt",
    body: Buffer.from("new upload"),
    contentType: "text/plain",
  });
  assert.equal(stub.objects.has("new-upload.txt"), true);
  assert.equal(stub.objects.get("new-upload.txt").body.toString(), "new upload");
  assert.equal(existsSync(path.join(ws.uploads, "new-upload.txt")), false);

  const back = await startAndWait(plugin, "to-local");
  assert.equal(back.status, "completed");
  assert.equal(readState(ws.stateFile).mode, "local");
  assert.equal(readLocal(ws.uploads, "new-upload.txt").toString(), "new upload");
  assert.equal(readLocal(ws.uploads, "b.txt").toString(), "bbb");
  assert.equal(existsSync(path.join(ws.uploads, "local-only.txt")), true);
  assert.equal(existsSync(path.join(ws.uploads, "a.txt")), false);
  assert.equal(stub.objects.has("new-upload.txt"), true);
  assert.equal(stub.objects.has("local-only.txt"), false);
});

test("cleanup deletes only local files present in the bucket", async (t) => {
  const stub = await startStub({ port: 0 });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });
  writeLocal(ws.uploads, "a.txt", Buffer.from("a"));
  writeLocal(ws.uploads, "b.txt", Buffer.from("b"));
  await saveConfig(plugin, stub);
  await startAndWait(plugin, "to-s3");

  writeLocal(ws.uploads, "orphan.txt", Buffer.from("orphan"));
  const job = await startAndWait(plugin, "cleanup");
  assert.equal(job.status, "completed");
  assert.equal(job.action, "cleanup");
  assert.equal(existsSync(path.join(ws.uploads, "a.txt")), false);
  assert.equal(existsSync(path.join(ws.uploads, "b.txt")), false);
  assert.equal(existsSync(path.join(ws.uploads, "orphan.txt")), true);
  assert.equal(stub.objects.has("a.txt"), true);
  assert.equal(stub.objects.has("b.txt"), true);
  assert.equal(stub.objects.has("orphan.txt"), false);
  assert.equal(existsSync(ws.uploads), true);
  assert.equal(job.errorCount, 1);
  assert.deepEqual(job.errors[0], { key: "orphan.txt", message: "Not in the bucket; kept on disk." });
});

test("transfers complete when S3 ETags are not MD5 hashes", async (t) => {
  const stub = await startStub({ port: 0, pageSize: 2, md5Etags: false });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });
  const files = { "a.txt": "aaa", "nested/b.png": "bbb", "c.txt": "ccc" };
  for (const [key, value] of Object.entries(files)) writeLocal(ws.uploads, key, Buffer.from(value));
  await saveConfig(plugin, stub);

  const toS3 = await startAndWait(plugin, "to-s3");
  assert.equal(toS3.status, "completed");
  assert.equal(toS3.errorCount, 0);
  assert.equal(toS3.copied, 3);
  assert.equal(readState(ws.stateFile).mode, "s3");
  for (const key of Object.keys(files)) assert.equal(stub.objects.has(key), true);

  const back = await startAndWait(plugin, "to-local");
  assert.equal(back.status, "completed");
  assert.equal(back.errorCount, 0);
  assert.equal(readState(ws.stateFile).mode, "local");
  for (const [key, value] of Object.entries(files)) {
    assert.equal(readLocal(ws.uploads, key).toString(), value);
  }
});

test("config validates endpoint, tests credentials, hides the secret, and locks bucket in s3 mode", async (t) => {
  const stub = await startStub({ port: 0 });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });
  writeLocal(ws.uploads, "a.txt", Buffer.from("a"));

  const savedKeyEnv = process.env.EMDASH_ENCRYPTION_KEY;
  delete process.env.EMDASH_ENCRYPTION_KEY;
  const noKey = await callRoute(plugin, "config", {
    endpoint: stub.url,
    bucket: "media",
    accessKeyId: "key-1",
    secretAccessKey: "super-secret-value",
  }).catch((error) => error);
  process.env.EMDASH_ENCRYPTION_KEY = savedKeyEnv;
  assert.equal(noKey.name, "PluginRouteError");
  assert.equal(noKey.code, "ENCRYPTION_KEY_MISSING");
  assert.equal(noKey.status, 400);

  const badEndpoint = await callRoute(plugin, "config", {
    endpoint: `${stub.url}/bucket`,
    bucket: "media",
    region: "",
    accessKeyId: "key-1",
    secretAccessKey: "super-secret-value",
  }).catch((error) => error);
  assert.equal(badEndpoint.name, "PluginRouteError");
  assert.equal(badEndpoint.code, "INVALID_ENDPOINT");
  assert.equal(badEndpoint.status, 400);
  assert.equal(readState(ws.stateFile).s3, null);
  assert.equal(existsSync(ws.stateFile), false);

  stub.failPut = true;
  const failedTest = await callRoute(plugin, "config", {
    endpoint: stub.url,
    bucket: "media",
    region: "",
    accessKeyId: "key-1",
    secretAccessKey: "super-secret-value",
  }).catch((error) => error);
  assert.equal(failedTest.name, "PluginRouteError");
  assert.equal(failedTest.code, "S3_TEST_FAILED");
  assert.equal(failedTest.status, 400);
  assert.match(failedTest.message, /AccessDenied|Simulated PUT failure/);
  assert.equal(readState(ws.stateFile).s3, null);
  assert.equal(existsSync(ws.stateFile), false);
  stub.failPut = false;

  const saved = await callRoute(plugin, "config", {
    endpoint: stub.url,
    bucket: "media",
    region: "",
    accessKeyId: "key-1",
    secretAccessKey: "super-secret-value",
  });
  assert.deepEqual(saved, { foreignObjects: 0 });
  const raw = readFileSync(ws.stateFile, "utf8");
  assert.equal(raw.includes("super-secret-value"), false);
  const state = readState(ws.stateFile);
  assert.equal(state.mode, "local");
  assert.equal(state.s3.endpoint, stub.url);
  assert.equal(state.s3.bucket, "media");
  assert.equal(state.s3.region, "auto");
  assert.equal(state.s3.accessKeyId, "key-1");
  assert.equal(typeof state.s3.secret.iv, "string");
  assert.equal(typeof state.s3.secret.tag, "string");
  assert.equal(typeof state.s3.secret.data, "string");
  assert.ok(stub.objects.size === 0, "test object must be deleted after the config test");

  const status = await callRoute(plugin, "status", undefined);
  assert.equal(status.mode, "local");
  assert.equal(status.encryptionKey, true);
  assert.deepEqual(status.s3, {
    endpoint: stub.url,
    bucket: "media",
    region: "auto",
    accessKeyId: "key-1",
  });
  assert.equal(JSON.stringify(status).includes("super-secret-value"), false);
  assert.equal(JSON.stringify(status).includes(state.s3.secret.data), false);

  // Foreign objects on the first page detect an already-used bucket, and an
  // empty secret field keeps the stored secret.
  const candidate = { ...readState(ws.stateFile).s3 };
  const s3 = await createS3(candidate);
  await s3.upload({
    key: "other/file.bin",
    body: Buffer.from("other"),
    contentType: "text/plain",
  });
  const savedAgain = await callRoute(plugin, "config", {
    endpoint: stub.url,
    bucket: "media",
    region: "",
    accessKeyId: "key-1",
    secretAccessKey: "",
  });
  assert.equal(savedAgain.foreignObjects, 1);
  assert.deepEqual(readState(ws.stateFile).s3.secret, state.s3.secret);

  const migrated = await startAndWait(plugin, "to-s3");
  assert.equal(migrated.status, "completed");
  assert.equal(readState(ws.stateFile).mode, "s3");

  const changedBucket = await callRoute(plugin, "config", {
    endpoint: stub.url,
    bucket: "different",
    region: "",
    accessKeyId: "key-1",
    secretAccessKey: "",
  }).catch((error) => error);
  assert.equal(changedBucket.name, "PluginRouteError");
  assert.equal(changedBucket.code, "ACTIVE_BUCKET");
  assert.equal(changedBucket.status, 409);
  assert.equal(readState(ws.stateFile).s3.bucket, "media");

  const changedEndpoint = await callRoute(plugin, "config", {
    endpoint: "http://127.0.0.1:9",
    bucket: "media",
    region: "",
    accessKeyId: "key-1",
    secretAccessKey: "",
  }).catch((error) => error);
  assert.equal(changedEndpoint.name, "PluginRouteError");
  assert.equal(changedEndpoint.code, "ACTIVE_BUCKET");
  assert.equal(changedEndpoint.status, 409);
  assert.equal(readState(ws.stateFile).s3.endpoint, stub.url);

  const rotated = await callRoute(plugin, "config", {
    endpoint: stub.url,
    bucket: "media",
    region: "auto",
    accessKeyId: "key-2",
    secretAccessKey: "new-super-secret",
  });
  assert.deepEqual(rotated, { foreignObjects: 0 });
  const rotatedState = readState(ws.stateFile);
  assert.equal(rotatedState.mode, "s3");
  assert.equal(rotatedState.s3.accessKeyId, "key-2");
  assert.equal(readFileSync(ws.stateFile, "utf8").includes("new-super-secret"), false);
});

test("start validates action and current mode", async (t) => {
  const stub = await startStub({ port: 0 });
  t.after(() => stub.close());
  const ws = createWorkspace(t);
  const plugin = createPlugin({ directory: ws.uploads });

  const badAction = await callRoute(plugin, "start", { action: "nope" }).catch((error) => error);
  assert.equal(badAction.name, "PluginRouteError");
  assert.equal(badAction.code, "INVALID_ACTION");
  assert.equal(badAction.status, 400);

  const noConfig = await callRoute(plugin, "start", { action: "to-s3" }).catch((error) => error);
  assert.equal(noConfig.code, "INVALID_STATE");
  assert.equal(noConfig.status, 409);

  const wrongMode = await callRoute(plugin, "start", { action: "to-local" }).catch((error) => error);
  assert.equal(wrongMode.code, "INVALID_STATE");
  assert.equal(wrongMode.status, 409);

  const wrongCleanup = await callRoute(plugin, "start", { action: "cleanup" }).catch(
    (error) => error,
  );
  assert.equal(wrongCleanup.code, "INVALID_STATE");
  assert.equal(wrongCleanup.status, 409);
});

test("a corrupt state file makes the adapter and status route fail with STATE_INVALID", async (t) => {
  const ws = createWorkspace(t);
  writeFileSync(ws.stateFile, "{ not json");
  const adapter = createStorage({ directory: ws.uploads });
  await assert.rejects(
    () => adapter.download("a.txt"),
    (error) => error?.code === "STATE_INVALID",
  );

  const plugin = createPlugin({ directory: ws.uploads });
  const statusError = await callRoute(plugin, "status", undefined).catch((error) => error);
  assert.equal(statusError.name, "PluginRouteError");
  assert.equal(statusError.code, "STATE_INVALID");
  assert.equal(statusError.status, 500);
});
