import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { LocalStorage } from "emdash/storage/local";

import { toBuffer } from "./bytes.js";
import { readState, resolveStateFile, writeState } from "./state.js";
import { createS3 } from "./storage.js";

const JOB_KEY = Symbol.for("emdash-storage-manager.job");
const MEDIA_ROUTE = "/_emdash/api/media/file";
const CONCURRENCY = 4;
const MAX_ERRORS = 20;
const MAX_VERIFY_PASSES = 5;
const SWEEP_FAILED_MESSAGE = "Some files could not be transferred. Run it again.";
const CHANGING_FILES_MESSAGE = "Files kept changing during the transfer. Run it again.";

function codeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function describeError(error) {
  const name = error?.name ?? "Error";
  const message = error?.message ?? String(error);
  const cause = error?.cause;
  const causeName = cause?.name ?? name;
  const causeMessage = cause?.message ?? message;
  return `${causeName}: ${causeMessage}`;
}

function md5Hex(bytes) {
  return createHash("md5").update(bytes).digest("hex");
}

function normalizeEtag(etag) {
  if (typeof etag !== "string") return undefined;
  return etag.replace(/^"+|"+$/g, "");
}

function isManagedKey(key) {
  if (typeof key !== "string" || key.length === 0) return false;
  if (key.endsWith("/")) return false;
  return !key.split("/").some((segment) => segment.startsWith("."));
}

/** Local listing: recursive, forward-slash keys, skips hidden path segments. */
export async function listLocal(directory) {
  const files = new Map();
  const root = path.resolve(directory);
  let entries;
  try {
    entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return files;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parent = entry.parentPath ?? entry.path;
    const absolute = parent ? path.join(parent, entry.name) : path.join(root, entry.name);
    const key = path.relative(root, absolute).split(path.sep).join("/");
    if (!isManagedKey(key)) continue;
    const stat = await fs.stat(absolute);
    files.set(key, { size: stat.size });
  }
  return files;
}

async function listS3(s3) {
  const files = new Map();
  let cursor;
  do {
    const page = await s3.list(cursor === undefined ? {} : { cursor });
    for (const file of page.files ?? []) {
      if (!isManagedKey(file.key)) continue;
      files.set(file.key, { size: file.size, etag: normalizeEtag(file.etag) });
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return files;
}

function currentJob() {
  return globalThis[JOB_KEY] ?? null;
}

export function getJob() {
  return currentJob();
}

export function isRunning() {
  const job = currentJob();
  return Boolean(job && job.status === "running");
}

export function cancelJob() {
  const job = currentJob();
  if (job && job.status === "running") job.cancelRequested = true;
  return job;
}

function pushError(job, key, message) {
  job.errorCount += 1;
  if (job.errors.length < MAX_ERRORS) job.errors.push({ key, message });
}

function finish(job, status, message = null) {
  job.status = status;
  job.message = message;
  job.finishedAt = new Date().toISOString();
}

async function runPool(items, limit, worker) {
  let next = 0;
  const size = Math.min(limit, items.length);
  if (size === 0) return;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        await worker(items[index]);
      }
    }),
  );
}

/**
 * Run one listing+copy pass. Normal passes process every source file (copying
 * or skipping matches); sweep passes only process source files absent from
 * the target and never overwrite existing target keys.
 */
async function runPass(job, options) {
  const { listSource, listTarget, copyFile, copied, sweep = false, ignoreCancel = false } = options;

  if (!ignoreCancel && job.cancelRequested) return 0;

  const sourceMap = await listSource();
  const targetMap = await listTarget();

  if (!ignoreCancel && job.cancelRequested) return 0;

  let totalBytes = 0;
  for (const entry of sourceMap.values()) totalBytes += entry.size;
  job.totalFiles = sourceMap.size;
  job.totalBytes = totalBytes;

  let items;
  if (sweep) {
    items = [];
    let missingBytes = 0;
    for (const [key, entry] of sourceMap) {
      if (targetMap.has(key)) continue;
      items.push([key, entry]);
      missingBytes += entry.size;
    }
    job.doneFiles = sourceMap.size - items.length;
    job.doneBytes = totalBytes - missingBytes;
  } else {
    items = [...sourceMap.entries()];
    job.doneFiles = 0;
    job.doneBytes = 0;
  }

  const countSkips = !sweep && job.phase === "copy";
  let copiedThisPass = 0;

  await runPool(items, CONCURRENCY, async ([key, sourceEntry]) => {
    if (!ignoreCancel && job.cancelRequested) return;
    const targetEntry = targetMap.get(key);
    try {
      const result = await copyFile(key, sourceEntry, targetEntry);
      if (result === "copied") {
        job.copied += 1;
        copiedThisPass += 1;
      } else if (result === "skipped") {
        if (countSkips) job.skipped += 1;
      }
    } catch (error) {
      if (error?.code === "NOT_FOUND") {
        // The source vanished mid-run; nothing left to transfer for this key.
        job.skipped += 1;
      } else {
        pushError(job, key, describeError(error));
      }
    }
    job.doneFiles += 1;
    job.doneBytes += sourceEntry.size;
  });

  return copiedThisPass;
}

async function runTransfer(job, action, config, stateFile) {
  if (job.cancelRequested) {
    finish(job, "cancelled");
    return;
  }

  const directory = config.directory;
  const local = new LocalStorage({ directory, baseUrl: MEDIA_ROUTE });
  const initialState = readState(stateFile);
  const s3 = await createS3(initialState.s3);
  const toS3 = action === "to-s3";
  const copied = new Map();

  async function listSource() {
    return toS3 ? listLocal(directory) : listS3(s3);
  }

  async function listTarget() {
    return toS3 ? listS3(s3) : listLocal(directory);
  }

  async function copyFile(key, sourceEntry, targetEntry) {
    if (toS3) {
      // Source is local disk; read bytes + content type through LocalStorage.
      const download = await local.download(key);
      const bytes = await toBuffer(download.body);
      const digest = md5Hex(bytes);
      if (
        targetEntry &&
        targetEntry.size === bytes.length &&
        (targetEntry.etag === digest ||
          (copied.has(key) && copied.get(key) === digest))
      ) {
        return "skipped";
      }
      await s3.upload({ key, body: bytes, contentType: download.contentType });
      copied.set(key, digest);
      return "copied";
    }

    // Target is local disk, source is S3.
    const fingerprint = sourceEntry.etag;
    if (
      targetEntry &&
      targetEntry.size === sourceEntry.size &&
      copied.has(key) &&
      copied.get(key) === fingerprint
    ) {
      return "skipped";
    }
    if (targetEntry && targetEntry.size === sourceEntry.size && typeof fingerprint === "string") {
      let targetDigest;
      try {
        const current = await local.download(key);
        targetDigest = md5Hex(await toBuffer(current.body));
      } catch (error) {
        if (error?.code !== "NOT_FOUND") throw error;
        // Target vanished after listing; fall through and copy from S3.
      }
      if (targetDigest !== undefined && targetDigest === fingerprint) return "skipped";
    }
    const download = await s3.download(key);
    const bytes = await toBuffer(download.body);
    await local.upload({ key, body: bytes, contentType: download.contentType });
    copied.set(key, fingerprint);
    return "copied";
  }

  // 1. Copy pass
  job.phase = "copy";
  await runPass(job, { listSource, listTarget, copyFile, copied });
  if (job.cancelRequested) {
    finish(job, "cancelled");
    return;
  }
  if (job.errorCount > 0) {
    finish(job, "failed", SWEEP_FAILED_MESSAGE);
    return;
  }

  // 2. Verify passes until one copies nothing
  job.phase = "verify";
  let verified = false;
  for (let pass = 0; pass < MAX_VERIFY_PASSES; pass++) {
    if (job.cancelRequested) {
      finish(job, "cancelled");
      return;
    }
    const copiedThisPass = await runPass(job, { listSource, listTarget, copyFile, copied });
    if (job.cancelRequested) {
      finish(job, "cancelled");
      return;
    }
    if (job.errorCount > 0) {
      finish(job, "failed", SWEEP_FAILED_MESSAGE);
      return;
    }
    if (copiedThisPass === 0) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    finish(job, "failed", CHANGING_FILES_MESSAGE);
    return;
  }

  // 3. Switch the active mode
  if (job.cancelRequested) {
    finish(job, "cancelled");
    return;
  }
  const latest = readState(stateFile);
  writeState(stateFile, { ...latest, mode: toS3 ? "s3" : "local" });

  // 4. Sweep files that landed in the source between the last pass and the switch.
  // Never overwrite existing target keys; sweep errors are recorded but do not fail the job.
  job.phase = "verify";
  try {
    await runPass(job, {
      listSource,
      listTarget,
      copyFile,
      copied,
      sweep: true,
      ignoreCancel: true,
    });
  } catch (error) {
    pushError(job, "*", describeError(error));
  }
  finish(job, "completed");
}

async function runCleanup(job, config, stateFile) {
  if (job.cancelRequested) {
    finish(job, "cancelled");
    return;
  }
  const directory = config.directory;
  const local = new LocalStorage({ directory, baseUrl: MEDIA_ROUTE });
  const state = readState(stateFile);
  const s3 = await createS3(state.s3);

  const localFiles = await listLocal(directory);
  const bucketFiles = await listS3(s3);
  let totalBytes = 0;
  for (const entry of localFiles.values()) totalBytes += entry.size;
  job.totalFiles = localFiles.size;
  job.totalBytes = totalBytes;
  job.doneFiles = 0;
  job.doneBytes = 0;

  for (const [key, entry] of localFiles) {
    if (job.cancelRequested) {
      finish(job, "cancelled");
      return;
    }
    try {
      if (bucketFiles.has(key)) {
        await local.delete(key);
        job.copied += 1;
      } else {
        job.skipped += 1;
        pushError(job, key, "Not in the bucket; kept on disk.");
      }
    } catch (error) {
      pushError(job, key, describeError(error));
    }
    job.doneFiles += 1;
    job.doneBytes += entry.size;
  }
  finish(job, "completed");
}

export function startJob(action, { config, stateFile } = {}) {
  if (!["to-s3", "to-local", "cleanup"].includes(action)) {
    throw codeError("INVALID_ACTION", `Unknown action: ${action}`);
  }
  if (isRunning()) throw codeError("JOB_RUNNING", "A storage job is already running");
  if (!config || typeof config.directory !== "string" || !config.directory) {
    throw codeError("INVALID_STATE", "Missing storage directory");
  }
  const file = stateFile ?? resolveStateFile(config);
  const state = readState(file);

  if (action === "to-s3") {
    if (state.mode !== "local" || !state.s3) {
      throw codeError("INVALID_STATE", "S3 is already active or not configured");
    }
  } else if (state.mode !== "s3" || !state.s3) {
    throw codeError("INVALID_STATE", "S3 storage is not active");
  }

  const job = {
    id: randomUUID(),
    action,
    status: "running",
    phase: "copy",
    totalFiles: 0,
    doneFiles: 0,
    totalBytes: 0,
    doneBytes: 0,
    copied: 0,
    skipped: 0,
    errorCount: 0,
    errors: [],
    message: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  Object.defineProperty(job, "cancelRequested", {
    value: false,
    writable: true,
    enumerable: false,
  });
  globalThis[JOB_KEY] = job;

  const run = action === "cleanup" ? runCleanup(job, config, file) : runTransfer(job, action, config, file);
  Promise.resolve()
    .then(run)
    .catch((error) => {
      finish(job, "failed", describeError(error));
    });

  return job;
}
