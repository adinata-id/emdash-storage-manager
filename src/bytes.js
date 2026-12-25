/** Collect a storage download body (web ReadableStream, Buffer or Uint8Array) into a Buffer. */
export async function toBuffer(body) {
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (!body || typeof body.getReader !== "function") {
    throw new Error("Storage download did not return a readable stream");
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    chunks.push(chunk);
    total += chunk.length;
  }
  return Buffer.concat(chunks, total);
}
