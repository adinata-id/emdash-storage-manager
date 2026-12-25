import { randomUUID } from "node:crypto";

import { definePlugin, PluginRouteError } from "emdash";

import { toBuffer } from "./bytes.js";
import { cancelJob, getJob, isRunning, listLocal, startJob } from "./jobs.js";
import { encryptSecret, hasEncryptionKey, readState, resolveStateFile, writeState } from "./state.js";
import { createS3 } from "./storage.js";

const ROUTE_STATUS = {
  INVALID_ACTION: 400,
  ENCRYPTION_KEY_MISSING: 400,
  MISSING_FIELD: 400,
  INVALID_ENDPOINT: 400,
  S3_TEST_FAILED: 400,
  JOB_RUNNING: 409,
  INVALID_STATE: 409,
  ACTIVE_BUCKET: 409,
  STATE_INVALID: 500,
  SECRET_UNREADABLE: 500,
};

function routeError(code, message, status) {
  return new PluginRouteError(code, message, status ?? ROUTE_STATUS[code] ?? 500);
}

function toRouteError(error) {
  if (
    error &&
    error.name === "PluginRouteError" &&
    typeof error.code === "string" &&
    typeof error.status === "number"
  ) {
    return error;
  }
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  const status = ROUTE_STATUS[code] ?? 500;
  const message = typeof error?.message === "string" ? error.message : String(error);
  return new PluginRouteError(code, message, status);
}

function wrapped(handler) {
  return async (ctx) => {
    try {
      return await handler(ctx);
    } catch (error) {
      throw toRouteError(error);
    }
  };
}

function testFailureMessage(error) {
  const cause = error?.cause ?? error;
  return `${cause?.name ?? "Error"}: ${cause?.message ?? String(cause)}`;
}

export function createPlugin(options = {}) {
  if (!options.directory) throw new Error("storageManager: `directory` is required");
  const directory = options.directory;
  const stateFile = resolveStateFile(options);
  const publicUrl =
    typeof options.publicUrl === "string" && options.publicUrl
      ? options.publicUrl.replace(/\/+$/, "")
      : null;

  async function statusHandler() {
    const state = readState(stateFile);
    let local = null;
    if (!isRunning()) {
      const files = await listLocal(directory);
      let bytes = 0;
      for (const entry of files.values()) bytes += entry.size;
      local = { files: files.size, bytes };
    }
    return {
      mode: state.mode,
      publicUrl,
      encryptionKey: hasEncryptionKey(),
      s3: state.s3
        ? {
            endpoint: state.s3.endpoint ?? "",
            bucket: state.s3.bucket ?? "",
            region: state.s3.region ?? "auto",
            accessKeyId: state.s3.accessKeyId ?? "",
          }
        : null,
      local,
      job: getJob(),
    };
  }

  async function configHandler(input) {
    if (isRunning()) {
      throw routeError("JOB_RUNNING", "A storage job is already running", 409);
    }
    if (!hasEncryptionKey()) {
      throw routeError("ENCRYPTION_KEY_MISSING", "EMDASH_ENCRYPTION_KEY is not configured", 400);
    }

    const raw = input && typeof input === "object" ? input : {};
    const field = (name) => (typeof raw[name] === "string" ? raw[name].trim() : "");
    const endpointRaw = field("endpoint");
    const bucket = field("bucket");
    const regionRaw = field("region");
    const accessKeyId = field("accessKeyId");
    const secretRaw = field("secretAccessKey");

    let endpoint;
    try {
      const url = new URL(endpointRaw);
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.pathname !== "/" ||
        url.search !== ""
      ) {
        throw new Error("invalid endpoint");
      }
      endpoint = url.origin;
    } catch {
      throw routeError(
        "INVALID_ENDPOINT",
        "Endpoint must be an http(s) URL with no path or query",
        400,
      );
    }

    if (!bucket || !accessKeyId) {
      throw routeError(
        "MISSING_FIELD",
        "Endpoint, bucket, access key ID, and secret access key are required",
        400,
      );
    }

    const current = readState(stateFile);
    const stored = current.s3 && typeof current.s3 === "object" ? current.s3 : null;

    let secret;
    if (secretRaw) secret = encryptSecret(secretRaw);
    else if (stored?.secret) secret = stored.secret;
    else throw routeError("MISSING_FIELD", "Secret access key is required", 400);

    if (
      current.mode === "s3" &&
      (!stored || stored.endpoint !== endpoint || stored.bucket !== bucket)
    ) {
      throw routeError(
        "ACTIVE_BUCKET",
        "Endpoint and bucket cannot be changed while S3 is active",
        409,
      );
    }

    const region = regionRaw || "auto";
    const candidate = { endpoint, bucket, region, accessKeyId, secret };

    const s3 = await createS3(candidate);
    const testKey = `.emdash-storage-manager-test-${randomUUID()}`;
    const testBody = Buffer.from(`emdash-storage-manager connectivity test: ${testKey}`);
    let uploaded = false;
    try {
      await s3.upload({ key: testKey, body: testBody, contentType: "text/plain" });
      uploaded = true;
      const downloaded = await s3.download(testKey);
      const bytes = await toBuffer(downloaded.body);
      if (!bytes.equals(testBody)) {
        throw new Error("Downloaded test object did not match the uploaded bytes");
      }
      const listed = await s3.list({ prefix: testKey });
      if (!(listed.files ?? []).some((file) => file.key === testKey)) {
        throw new Error("Uploaded test object was not returned by list");
      }
      await s3.delete(testKey);
      uploaded = false;
    } catch (error) {
      if (uploaded) {
        try {
          await s3.delete(testKey);
        } catch {
          // Best-effort cleanup; the reported failure is the test error.
        }
      }
      throw routeError("S3_TEST_FAILED", testFailureMessage(error), 400);
    }

    let foreignObjects = 0;
    if (current.mode === "local") {
      try {
        const page = await s3.list({});
        const localFiles = await listLocal(directory);
        for (const file of page.files ?? []) {
          if (!localFiles.has(file.key)) foreignObjects += 1;
        }
      } catch (error) {
        throw routeError("S3_TEST_FAILED", testFailureMessage(error), 400);
      }
    }

    writeState(stateFile, { ...current, s3: candidate });
    return { foreignObjects };
  }

  async function startHandler(input) {
    const action = input && typeof input === "object" ? input.action : undefined;
    if (action !== "to-s3" && action !== "to-local" && action !== "cleanup") {
      throw routeError("INVALID_ACTION", "Unknown action", 400);
    }
    return startJob(action, { config: options, stateFile });
  }

  async function cancelHandler() {
    return cancelJob();
  }

  return definePlugin({
    id: "storage-manager",
    version: "0.1.0",
    capabilities: [],
    admin: {
      entry: "emdash-storage-manager/admin",
      pages: [{ path: "/storage", label: "Media Storage", icon: "cloud-arrow-up" }],
    },
    routes: {
      status: { methods: ["GET"], handler: wrapped(() => statusHandler()) },
      config: { methods: ["POST"], handler: wrapped((ctx) => configHandler(ctx?.input)) },
      start: { methods: ["POST"], handler: wrapped((ctx) => startHandler(ctx?.input)) },
      cancel: { methods: ["POST"], handler: wrapped(() => cancelHandler()) },
    },
  });
}
