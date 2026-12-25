import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

function md5Hex(buffer) {
  return createHash("md5").update(buffer).digest("hex");
}

function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&apos;";
    }
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendXml(res, status, xml, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/xml",
    "Content-Length": Buffer.byteLength(xml),
    ...extraHeaders,
  });
  res.end(xml);
}

function sendError(res, status, code, message, key) {
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${escapeXml(code)}</Code>` +
    `<Message>${escapeXml(message)}</Message>` +
    (key ? `<Key>${escapeXml(key)}</Key>` : "") +
    `<RequestId>stub</RequestId></Error>`;
  sendXml(res, status, xml);
}

function parseRange(header, total) {
  if (typeof header !== "string") return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, startText, endText] = match;
  if (startText === "" && endText === "") return null;
  if (startText === "") {
    const suffix = Number(endText);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = Math.max(0, total - suffix);
    return { start, end: total - 1 };
  }
  const start = Number(startText);
  const end = endText === "" ? total - 1 : Number(endText);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return { invalid: true };
  }
  return { start, end: Math.min(end, total - 1) };
}

export function startStub(options = {}) {
  const objects = new Map();
  const stats = { puts: 0, gets: 0, heads: 0, deletes: 0, lists: 0 };
  const pageSize =
    Number.isInteger(options.pageSize) && options.pageSize > 0 ? options.pageSize : 1000;
  const md5Etags = options.md5Etags !== false;

  const handle = {
    port: 0,
    url: "",
    objects,
    stats,
    failPut: options.failPut ?? false,
    close: null,
  };

  function storeObject(key, body, contentType) {
    const md5 = md5Hex(body);
    const object = {
      body: Buffer.from(body),
      contentType,
      lastModified: new Date(),
      etag: md5Etags ? md5 : `${md5}-2`,
    };
    objects.set(key, object);
    return object;
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const method = (req.method || "GET").toUpperCase();
    const rawPath = url.pathname.replace(/^\/+/, "");
    const slash = rawPath.indexOf("/");
    const bucket = decodeURIComponent(slash === -1 ? rawPath : rawPath.slice(0, slash));
    const rawKey = slash === -1 ? "" : rawPath.slice(slash + 1);
    const key = rawKey
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");

    if (method === "GET" && (!key || url.searchParams.get("list-type") === "2")) {
      stats.lists += 1;
      const prefix = url.searchParams.get("prefix") ?? "";
      const token = url.searchParams.get("continuation-token");
      let offset = token ? Number.parseInt(token, 10) : 0;
      if (!Number.isInteger(offset) || offset < 0) offset = 0;
      const requestedMax = Number.parseInt(url.searchParams.get("max-keys") ?? "", 10);
      const maxKeys =
        Number.isInteger(requestedMax) && requestedMax > 0
          ? Math.min(requestedMax, pageSize)
          : pageSize;
      const keys = [...objects.keys()].filter((entry) => entry.startsWith(prefix)).sort();
      const page = keys.slice(offset, offset + maxKeys);
      const truncated = offset + page.length < keys.length;
      const nextToken = truncated ? String(offset + page.length) : undefined;

      const contents = page
        .map((entry) => {
          const object = objects.get(entry);
          return (
            "<Contents>" +
            `<Key>${escapeXml(entry)}</Key>` +
            `<LastModified>${object.lastModified.toISOString()}</LastModified>` +
            `<ETag>&quot;${escapeXml(object.etag)}&quot;</ETag>` +
            `<Size>${object.body.length}</Size>` +
            "<StorageClass>STANDARD</StorageClass>" +
            "</Contents>"
          );
        })
        .join("");
      const xml =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
        `<Name>${escapeXml(bucket)}</Name>` +
        `<Prefix>${escapeXml(prefix)}</Prefix>` +
        `<KeyCount>${page.length}</KeyCount>` +
        `<MaxKeys>${maxKeys}</MaxKeys>` +
        `<IsTruncated>${truncated ? "true" : "false"}</IsTruncated>` +
        (nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : "") +
        contents +
        "</ListBucketResult>";
      sendXml(res, 200, xml);
      return;
    }

    if (!key) {
      sendError(res, 400, "InvalidRequest", "Bucket level request not supported");
      return;
    }

    if (method === "PUT") {
      stats.puts += 1;
      const body = await readBody(req);
      const fail =
        typeof handle.failPut === "function"
          ? Boolean(handle.failPut(key))
          : Boolean(handle.failPut);
      if (fail) {
        sendError(res, 403, "AccessDenied", "Simulated PUT failure", key);
        return;
      }
      const contentType = req.headers["content-type"] || "application/octet-stream";
      const object = storeObject(key, body, contentType);
      res.writeHead(200, {
        ETag: `"${object.etag}"`,
        "Content-Length": 0,
      });
      res.end();
      return;
    }

    if (method === "HEAD") {
      stats.heads += 1;
      const object = objects.get(key);
      if (!object) {
        res.writeHead(404, { "Content-Type": "application/xml" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": object.contentType,
        "Content-Length": object.body.length,
        ETag: `"${object.etag}"`,
        "Last-Modified": object.lastModified.toUTCString(),
        "Accept-Ranges": "bytes",
      });
      res.end();
      return;
    }

    if (method === "GET") {
      stats.gets += 1;
      const object = objects.get(key);
      if (!object) {
        sendError(res, 404, "NoSuchKey", "The specified key does not exist.", key);
        return;
      }
      const range = parseRange(req.headers.range, object.body.length);
      if (range?.invalid) {
        sendError(res, 416, "InvalidRange", "The requested range is not satisfiable", key);
        return;
      }
      const headers = {
        "Content-Type": object.contentType,
        ETag: `"${object.etag}"`,
        "Last-Modified": object.lastModified.toUTCString(),
        "Accept-Ranges": "bytes",
      };
      if (range) {
        const slice = object.body.subarray(range.start, range.end + 1);
        headers["Content-Range"] = `bytes ${range.start}-${range.end}/${object.body.length}`;
        headers["Content-Length"] = slice.length;
        res.writeHead(206, headers);
        res.end(slice);
        return;
      }
      headers["Content-Length"] = object.body.length;
      res.writeHead(200, headers);
      res.end(object.body);
      return;
    }

    if (method === "DELETE") {
      stats.deletes += 1;
      objects.delete(key);
      res.writeHead(204, { "Content-Length": 0 });
      res.end();
      return;
    }

    sendError(res, 405, "MethodNotAllowed", `Unsupported method: ${method}`);
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      if (!res.headersSent) {
        sendError(res, 500, "InternalError", error?.message ?? String(error));
      } else {
        res.end();
      }
    });
  });

  handle.close = () =>
    new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections?.();
    });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      const address = server.address();
      handle.port = typeof address === "object" && address ? address.port : options.port;
      handle.url = `http://127.0.0.1:${handle.port}`;
      resolve(handle);
    });
  });
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const port = Number.parseInt(process.argv[2] ?? "9100", 10) || 9100;
  const stub = await startStub({ port });
  console.log(`S3 stub listening on ${stub.url}`);
}
