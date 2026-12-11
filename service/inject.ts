// System-prompt injection for caveman and ponytail.
//
// Port of 9router's open-sse/rtk/systemInject.js (MIT), trimmed to the three
// wire shapes this proxy serves: OpenAI chat (messages[]), OpenAI Responses
// (input[] or instructions), and Anthropic (top-level system). Injection is
// idempotent — the prompt is only appended when absent.

import { CAVEMAN_PROMPTS } from "./rtk/cavemanPrompts.js";
import { PONYTAIL_PROMPTS } from "./rtk/ponytailPrompt.js";
import type { TokenProxySettings } from "./settings.js";

const SEP = "\n\n";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Exact idempotency: prompt present as its own SEP-delimited segment (or the
// whole string), not as a substring of unrelated text.
function hasPrompt(haystack: string, prompt: string): boolean {
  if (!haystack || typeof haystack !== "string") return false;
  if (haystack === prompt) return true;
  return haystack.split(SEP).includes(prompt);
}

function appendSegment(current: string, prompt: string): string {
  if (!current) return prompt;
  if (hasPrompt(current, prompt)) return current;
  return `${current}${SEP}${prompt}`;
}

function injectChatSystem(body: Record<string, unknown>, prompt: string): void {
  const messages = body.messages;
  if (!Array.isArray(messages)) return;
  for (const msg of messages) {
    if (!isRecord(msg) || msg.role !== "system") continue;
    if (typeof msg.content === "string") {
      msg.content = appendSegment(msg.content, prompt);
      return;
    }
  }
  messages.unshift({ role: "system", content: prompt });
}

function injectResponsesSystem(body: Record<string, unknown>, prompt: string): void {
  if (typeof body.instructions === "string") {
    body.instructions = appendSegment(body.instructions, prompt);
    return;
  }
  const input = body.input;
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!isRecord(item) || item.role !== "system") continue;
      if (typeof item.content === "string") {
        item.content = appendSegment(item.content, prompt);
        return;
      }
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isRecord(part) && typeof part.text === "string" && part.type === "input_text") {
            part.text = appendSegment(part.text, prompt);
            return;
          }
        }
      }
    }
    input.unshift({ role: "system", content: [{ type: "input_text", text: prompt }] });
    return;
  }
  if (typeof body.input === "string") return; // string input stays untouched
  body.instructions = prompt;
}

function injectAnthropicSystem(body: Record<string, unknown>, prompt: string): void {
  if (typeof body.system === "string") {
    body.system = appendSegment(body.system, prompt);
    return;
  }
  if (Array.isArray(body.system)) {
    const blocks = body.system as unknown[];
    for (const block of blocks) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        block.text = appendSegment(block.text, prompt);
        return;
      }
    }
    blocks.push({ type: "text", text: prompt });
    return;
  }
  if (body.system === undefined) {
    body.system = prompt;
  }
}

function injectSystemPrompt(body: unknown, path: string, prompt: string): void {
  if (!isRecord(body) || !prompt) return;
  try {
    if (path.endsWith("/messages")) {
      injectAnthropicSystem(body, prompt);
      return;
    }
    if (typeof body.instructions === "string" || Array.isArray(body.input)) {
      injectResponsesSystem(body, prompt);
      return;
    }
    injectChatSystem(body, prompt);
  } catch {
    // fail-open: an injection failure must never kill the request
  }
}

/** Apply enabled prompt injections in-place. Returns the list injected. */
export function injectPrompts(body: unknown, path: string, settings: TokenProxySettings): string[] {
  const injected: string[] = [];
  if (!isRecord(body)) return injected;
  if (settings.caveman.enabled) {
    const prompt = CAVEMAN_PROMPTS[settings.caveman.level];
    if (prompt) {
      injectSystemPrompt(body, path, prompt);
      injected.push(`caveman:${settings.caveman.level}`);
    }
  }
  if (settings.ponytail.enabled) {
    const prompt = PONYTAIL_PROMPTS[settings.ponytail.level];
    if (prompt) {
      injectSystemPrompt(body, path, prompt);
      injected.push(`ponytail:${settings.ponytail.level}`);
    }
  }
  return injected;
}
