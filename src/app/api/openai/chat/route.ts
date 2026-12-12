import { openai } from "@ai-sdk/openai";
import { convertToCoreMessages, streamText } from "ai";
import { readJsonBody } from "../../../../lib/readJsonBody.ts";

export async function POST(req: Request) {
  const body = await readJsonBody(req);
  if (!body.ok) return body.response;
  const { messages } = body.data ?? {};
  const result = await streamText({
    model: openai("gpt-4o"),
    messages: convertToCoreMessages(messages),
    system: "You are a helpful AI assistant",
  });

  return result.toDataStreamResponse();
}
