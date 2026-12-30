#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

let nextSessionNum = 1;
const sessions = new Map();

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function sendSessionUpdate(sessionId, text) {
  writeMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
}

async function mcpRequest(server, id, method, params = {}) {
  const headers = { "content-type": "application/json" };
  for (const header of server.headers ?? []) headers[header.name] = header.value;
  const response = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`);
  return await response.json();
}

function extractPromptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function parseToolJson(response) {
  const text = response?.result?.content?.[0]?.text;
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function pendingChecks(server) {
  const init = await mcpRequest(server, 1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "e2e-mailbox-acp", version: "0.1.0" },
  });
  if (init.error) throw new Error(`MCP initialize failed: ${JSON.stringify(init.error)}`);
  const list = await mcpRequest(server, 2, "tools/list", {});
  const toolNames = (list?.result?.tools ?? []).map((tool) => tool.name);
  const pendingCall = await mcpRequest(server, 3, "tools/call", {
    name: "mailbox",
    arguments: { action: "directory" },
  });
  return {
    tools: toolNames,
    pendingBlocked:
      pendingCall?.result?.isError === true && JSON.stringify(pendingCall.result).includes("mailbox_not_ready"),
  };
}

async function handleRequest(message) {
  const { id, method, params } = message;

  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: 1,
      agentInfo: { name: "e2e-mailbox-acp", version: "0.1.0" },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: true, sse: false },
      },
      authMethods: [],
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = `acp_mailbox_e2e_${nextSessionNum++}`;
    const mcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    const mailboxMcp = mcpServers.find((server) => server?.type === "http" && server?.name === "opencode-mailbox");
    let pending = { tools: [], pendingBlocked: false, error: "mailbox MCP server not injected" };
    if (mailboxMcp) {
      try {
        pending = await pendingChecks(mailboxMcp);
      } catch (error) {
        pending = { tools: [], pendingBlocked: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    sessions.set(sessionId, { mailboxMcp, pending });
    sendResult(id, { sessionId });
    return;
  }

  if (method === "session/prompt") {
    const sessionId = params?.sessionId;
    const session = sessions.get(sessionId);
    if (!session) {
      sendError(id, -32602, "Missing session");
      return;
    }
    const promptText = extractPromptText(params);
    const report = {
      pending: session.pending,
      promptHasConstantBlock: promptText.includes("opencode-mailbox is enabled for this task"),
      active: {},
    };
    try {
      if (!session.mailboxMcp) throw new Error("mailbox MCP server not injected");
      const directory = await mcpRequest(session.mailboxMcp, 4, "tools/call", {
        name: "mailbox",
        arguments: { action: "directory" },
      });
      const directoryBody = parseToolJson(directory);
      report.active.directory = directoryBody?.self ?? null;
      const send = await mcpRequest(session.mailboxMcp, 5, "tools/call", {
        name: "mailbox",
        arguments: {
          action: "send",
          to: "parent",
          key: "acp-e2e-1",
          title: "ACP child hello",
          body: "hello from acp child",
          kind: "finding",
        },
      });
      report.active.send = parseToolJson(send) ?? (send?.result?.isError ? { error: send.result } : send);
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
    }
    const reportFile = process.env.E2E_MAILBOX_REPORT_FILE;
    if (reportFile) writeFileSync(reportFile, JSON.stringify(report, null, 2));
    sendSessionUpdate(sessionId, `ACP_MAILBOX_REPORT:${JSON.stringify(report)}`);
    sendResult(id, { stopReason: "end_turn" });
    return;
  }

  if (id !== undefined) sendError(id, -32601, `Unsupported method: ${String(method)}`);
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
