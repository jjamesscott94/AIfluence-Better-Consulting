import { openai } from "@ai-sdk/openai";
import { convertToCoreMessages, streamText } from "ai";
import {
  BodyTooLargeError,
  payloadTooLargeResponse,
  readJsonBody,
} from "@/lib/readJsonBody";

// Must stay on the Node.js runtime: the edge sandbox under `next start`
// buffers the full request body before a response can be sent.
export const runtime = "nodejs";

export async function POST(req: Request) {
  let messages;
  try {
    ({ messages } = await readJsonBody<{ messages: any }>(req));
  } catch (error) {
    if (error instanceof BodyTooLargeError) return payloadTooLargeResponse();
    throw error;
  }
  const result = await streamText({
    model: openai("gpt-4o"),
    messages: convertToCoreMessages(messages),
    system: "You are a helpful AI assistant",
  });

  return result.toDataStreamResponse();
}
