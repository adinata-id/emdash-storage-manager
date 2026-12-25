import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";

const KEY_PREFIX = "emdash_enc_v1_";
const KEY_PATTERN = /^emdash_enc_v1_[A-Za-z0-9_-]{43}$/;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const AAD = Buffer.from("emdash-storage-manager:v1", "utf8");

/** @type {Map<string, { ino?: number, mtimeMs?: number, size?: number, missing?: boolean, state: any }>} */
const stateCache = new Map();

function codeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function invalidState(file) {
  return codeError("STATE_INVALID", `Storage Manager state file is invalid: ${file}`);
}

function defaultState() {
  return { version: 1, mode: "local", s3: null };
}

export function resolveStateFile(config) {
  if (!config || typeof config !== "object") throw new Error("storageManager: config is required");
  if (config.stateFile) return path.resolve(config.stateFile);
  if (!config.directory) throw new Error("storageManager: `directory` is required");
  return path.join(path.dirname(path.resolve(config.directory)), "storage-manager.json");
}

function rememberMissing(file) {
  const cached = stateCache.get(file);
  if (cached?.missing) return cached.state;
  const state = defaultState();
  stateCache.set(file, { missing: true, state });
  return state;
}

export function readState(file) {
  let stat;
  try {
    stat = statSync(file);
  } catch (error) {
    if (error?.code === "ENOENT") return rememberMissing(file);
    throw error;
  }

  const cached = stateCache.get(file);
  if (
    cached &&
    !cached.missing &&
    cached.ino === stat.ino &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    return cached.state;
  }

  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return rememberMissing(file);
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidState(file);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.version !== 1 ||
    (parsed.mode !== "local" && parsed.mode !== "s3")
  ) {
    throw invalidState(file);
  }

  stateCache.set(file, {
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    state: parsed,
  });
  return parsed;
}

export function writeState(file, state) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temp file may not exist if the write itself failed.
    }
    throw error;
  }
  stateCache.delete(file);
}

function encryptionKeys() {
  const raw = process.env.EMDASH_ENCRYPTION_KEY;
  if (!raw) return [];
  const keys = [];
  for (const entry of raw.split(",")) {
    const value = entry.trim();
    if (!KEY_PATTERN.test(value)) continue;
    const body = value.slice(KEY_PREFIX.length);
    const key = Buffer.from(body, "base64url");
    if (key.length !== KEY_BYTES) continue;
    if (key.toString("base64url") !== body) continue;
    keys.push(key);
  }
  return keys;
}

export function hasEncryptionKey() {
  return encryptionKeys().length > 0;
}

export function encryptSecret(text) {
  const keys = encryptionKeys();
  if (keys.length === 0) {
    throw codeError("ENCRYPTION_KEY_MISSING", "EMDASH_ENCRYPTION_KEY is not configured");
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keys[0], iv);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString("base64url"),
    tag: tag.toString("base64url"),
    data: data.toString("base64url"),
  };
}

export function decryptSecret(envelope) {
  const keys = encryptionKeys();
  if (keys.length === 0) {
    throw codeError("ENCRYPTION_KEY_MISSING", "EMDASH_ENCRYPTION_KEY is not configured");
  }
  const iv = typeof envelope?.iv === "string" ? Buffer.from(envelope.iv, "base64url") : null;
  const tag = typeof envelope?.tag === "string" ? Buffer.from(envelope.tag, "base64url") : null;
  const data = typeof envelope?.data === "string" ? Buffer.from(envelope.data, "base64url") : null;
  if (iv && tag && data && iv.length === IV_BYTES && tag.length === TAG_BYTES) {
    for (const key of keys) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(AAD);
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(data), decipher.final()]);
        return plain.toString("utf8");
      } catch {
        // Try the next key in the list (key rotation).
      }
    }
  }
  throw codeError("SECRET_UNREADABLE", "Stored S3 secret could not be decrypted");
}
