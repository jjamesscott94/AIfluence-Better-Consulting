export const MAX_JSON_BODY_BYTES = 100_000;

export type JsonBodyResult =
  | { ok: true; data: any }
  | { ok: false; response: Response };

function errorResponse(message: string, status: number): JsonBodyResult {
  return {
    ok: false,
    response: new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "content-type": "application/json" },
    }),
  };
}

// Reads and parses a JSON request body without ever holding more than
// maxBytes of it. Content-Length cannot be trusted on its own (chunked bodies
// omit it and clients can understate it), so the stream is counted as it is
// read and abandoned as soon as the cap is crossed.
export async function readJsonBody(
  request: Request,
  maxBytes: number = MAX_JSON_BODY_BYTES
): Promise<JsonBodyResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    await request.body?.cancel().catch(() => {});
    return errorResponse("Payload too large", 413);
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        return errorResponse("Payload too large", 413);
      }
      chunks.push(value);
    }
  }

  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, data: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return errorResponse("Invalid JSON body", 400);
  }
}
