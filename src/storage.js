import { LocalStorage } from "emdash/storage/local";

import { decryptSecret, readState, resolveStateFile } from "./state.js";

const MEDIA_ROUTE = "/_emdash/api/media/file";

/**
 * Build an S3Storage from the saved S3 state. The constructor is called
 * directly (not `emdash/storage/s3`'s createStorage) so S3_* environment
 * variables never override the saved configuration.
 */
export async function createS3(s3State) {
  if (!s3State || typeof s3State !== "object") {
    const error = new Error("Storage Manager S3 configuration is missing");
    error.code = "STATE_INVALID";
    throw error;
  }
  // Cloudflare R2 and other S3-compatible stores can reject the CRC32
  // checksum headers newer AWS SDK versions attach by default.
  process.env.AWS_REQUEST_CHECKSUM_CALCULATION ??= "WHEN_REQUIRED";
  const { S3Storage } = await import("emdash/storage/s3");
  return new S3Storage({
    endpoint: s3State.endpoint,
    bucket: s3State.bucket,
    region: s3State.region || "auto",
    accessKeyId: s3State.accessKeyId,
    secretAccessKey: decryptSecret(s3State.secret),
  });
}

export function createStorage(config) {
  if (!config || typeof config.directory !== "string" || !config.directory) {
    throw new Error("storageManager: `directory` is required");
  }
  const local = new LocalStorage({ directory: config.directory, baseUrl: MEDIA_ROUTE });
  const stateFile = resolveStateFile(config);
  const publicUrl =
    typeof config.publicUrl === "string" && config.publicUrl
      ? config.publicUrl.replace(/\/+$/, "")
      : null;

  let currentState = null;
  let s3Promise = null;

  function state() {
    const next = readState(stateFile);
    if (next !== currentState) {
      currentState = next;
      s3Promise = null;
    }
    return next;
  }

  function getS3(snapshot) {
    if (!s3Promise) {
      const promise = createS3(snapshot.s3);
      s3Promise = promise;
      promise.catch(() => {
        if (s3Promise === promise) s3Promise = null;
      });
    }
    return s3Promise;
  }

  return {
    async upload(options) {
      const snapshot = state();
      if (snapshot.mode === "local") return local.upload(options);
      return (await getS3(snapshot)).upload(options);
    },

    async download(key, options) {
      const snapshot = state();
      if (snapshot.mode === "local") return local.download(key, options);
      const s3 = await getS3(snapshot);
      try {
        return await s3.download(key, options);
      } catch (error) {
        if (error?.code === "NOT_FOUND") return local.download(key, options);
        throw error;
      }
    },

    async exists(key) {
      const snapshot = state();
      if (snapshot.mode === "local") return local.exists(key);
      const s3 = await getS3(snapshot);
      if (await s3.exists(key)) return true;
      return local.exists(key);
    },

    async delete(key) {
      const snapshot = state();
      if (snapshot.mode === "local") return local.delete(key);
      const s3 = await getS3(snapshot);
      await local.delete(key);
      await s3.delete(key);
    },

    async list(options) {
      const snapshot = state();
      if (snapshot.mode === "local") return local.list(options);
      return (await getS3(snapshot)).list(options);
    },

    async getSignedUploadUrl() {
      const error = new Error(
        "Storage Manager does not support signed upload URLs; uploads go through the server.",
      );
      error.code = "NOT_SUPPORTED";
      throw error;
    },

    getPublicUrl(key) {
      const snapshot = state();
      if (snapshot.mode === "s3" && publicUrl) return `${publicUrl}/${key}`;
      return `${MEDIA_ROUTE}/${key}`;
    },
  };
}
