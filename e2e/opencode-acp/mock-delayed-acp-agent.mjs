#!/usr/bin/env node
// Delays completion so the parent session observes a running task before the background result arrives.
import { createInterface } from "node:readline";

let nextSessionNum = 1;
const sessions = new Set();

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function extractPromptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

async function handleRequest(message) {
  const { id, method, params } = message;

  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: 1,
      agentInfo: { name: "Delayed ACP Agent", version: "1.0.0" },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
      },
      authMethods: [],
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = `acp_delayed_${nextSessionNum++}`;
    sessions.add(sessionId);
    sendResult(id, { sessionId });
    return;
  }

  if (method === "session/prompt") {
    const sessionId = params?.sessionId;
    if (!sessionId || !sessions.has(sessionId)) {
      sendError(id, -32602, "Missing session");
      return;
    }
    const text = extractPromptText(params);
    await new Promise((resolve) => setTimeout(resolve, 800));
    writeMessage({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `DELAYED_DONE:${text.slice(0, 20)}` },
        },
      },
    });
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (id !== undefined) {
    sendError(id, -32601, `Unsupported method: ${String(method)}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleRequest(parsed);
});
