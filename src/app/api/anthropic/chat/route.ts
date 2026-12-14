import { anthropic } from "@ai-sdk/anthropic";
import { streamText, type CoreMessage } from "ai";

export const runtime = "edge";

const ALLOWED_ROLES = new Set(["system", "user", "assistant"]);

// The Anthropic provider cannot take remote image URLs, so the AI SDK
// downloads any image URL in the prompt from this server before calling the
// model. Only plain text is passed on, rebuilt into fresh objects, so no
// caller-supplied URL, attachment, or tool payload ever reaches streamText.
function toTextOnlyMessages(input: unknown): CoreMessage[] | null {
  if (!Array.isArray(input)) return null;
  const messages: CoreMessage[] = [];
  for (const message of input) {
    if (message == null || typeof message !== "object") return null;
    const { role, content, experimental_attachments, toolInvocations } =
      message as Record<string, unknown>;
    if (typeof role !== "string" || !ALLOWED_ROLES.has(role)) return null;
    if (experimental_attachments != null || toolInvocations != null) return null;

    let text: string;
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      const pieces: string[] = [];
      for (const part of content) {
        if (
          part == null ||
          typeof part !== "object" ||
          (part as { type?: unknown }).type !== "text" ||
          typeof (part as { text?: unknown }).text !== "string"
        ) {
          return null;
        }
        pieces.push((part as { text: string }).text);
      }
      text = pieces.join("\n");
    } else {
      return null;
    }

    messages.push({ role, content: text } as CoreMessage);
  }
  return messages;
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  const messages = toTextOnlyMessages(body?.messages);
  if (messages == null) {
    return Response.json(
      { error: "Only text messages are supported." },
      { status: 400 },
    );
  }

  const result = await streamText({
    model: anthropic("claude-3-5-sonnet-20240620"),
    messages,
    system: "You are a helpful AI assistant",
  });

  return result.toDataStreamResponse();
}
