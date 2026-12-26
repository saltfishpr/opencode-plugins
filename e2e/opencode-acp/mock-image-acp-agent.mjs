#!/usr/bin/env node
/**
 * Minimal ACP stdio agent for opencode-acp timeline image E2E tests.
 * Advertises the agy protocol identity and emits agy-style read_file and
 * offloaded resource tool call updates that reference a local PNG file.
 */
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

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

function sendSessionUpdate(sessionId, update) {
  writeMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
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
      agentInfo: { name: "Antigravity ACP Server", version: "1.0.0" },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        mcpCapabilities: { http: true, sse: false },
      },
      authMethods: [],
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = `acp_image_e2e_${nextSessionNum++}`;
    sessions.add(sessionId);
    sendResult(id, { sessionId });
    return;
  }

  if (method === "session/prompt") {
    const sessionId = params?.sessionId;
    const text = extractPromptText(params);
    const match = text.match(/ACP_IMAGE_PAYLOAD:(\{[\s\S]*\})/);
    if (!sessionId || !sessions.has(sessionId) || !match) {
      sendError(id, -32602, "Missing ACP image payload");
      return;
    }

    const payload = JSON.parse(match[1]);
    const imagePath = payload.imagePath;
    if (typeof imagePath !== "string" || imagePath.length === 0) {
      sendError(id, -32602, "Missing imagePath");
      return;
    }
    writeFileSync(imagePath, PNG_BYTES);

    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "image-read-1",
      title: `File ${imagePath}`,
      name: "read_file",
      kind: "read",
      status: "in_progress",
      rawInput: { Path: imagePath },
      content: [],
    });
    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "image-read-1",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "Showing binary file of type image/png (MediaResolution=high)",
          },
        },
      ],
    });

    const resourceLine = `[Resource offloaded to ${pathToFileURL(imagePath).href}]`;
    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "image-offload-1",
      title: "MCP Tool screenshot",
      name: "call_mcp_tool",
      kind: "execute",
      status: "in_progress",
      rawInput: { ServerName: "browser", ToolName: "screenshot", Arguments: "{}" },
      content: [],
    });
    sendSessionUpdate(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "image-offload-1",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: `{"ok":true}\n${resourceLine}`,
          },
        },
      ],
    });

    sendSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ACP_IMAGE_DONE" },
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
