#!/usr/bin/env node
/**
 * Minimal ACP stdio agent for opencode-drive real-device E2E tests.
 * Declares `mcpCapabilities.http = true`, connects to the `browser` HTTP MCP
 * server injected by opencode-acp + opencode-browser, and exercises full
 * Browser MCP capabilities plus sibling isolation assertions.
 */
import { createInterface } from "node:readline";

let nextSessionNum = 1;
const sessions = new Map();

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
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
  for (const h of server.headers ?? []) {
    headers[h.name] = h.value;
  }
  const res = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`);
  }
  return await res.json();
}

function extractPromptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks
    .filter((b) => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

async function runBrowserChecks(browserMcp, payload) {
  if (!browserMcp) {
    throw new Error("Expected browser HTTP MCP server to be injected into session/new");
  }

  const initRes = await mcpRequest(browserMcp, 1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "e2e-mock-acp", version: "0.1.0" },
  });
  if (initRes.error) throw new Error(`MCP initialize failed: ${JSON.stringify(initRes.error)}`);

  const listRes = await mcpRequest(browserMcp, 2, "tools/list", {});
  const tools = listRes?.result?.tools ?? [];
  const toolNames = tools.map((t) => t.name);
  const rawSchemas = JSON.stringify(tools.map((t) => t.inputSchema));
  const schemasNormalized = !rawSchemas.includes('"$ref"') && !rawSchemas.includes('"propertyNames"');

  const openRes = await mcpRequest(browserMcp, 3, "tools/call", {
    name: "tabs_open",
    arguments: { url: payload.fixtureUrl },
  });
  if (openRes.error || openRes.result?.isError) {
    throw new Error(`MCP tabs_open failed: ${JSON.stringify(openRes)}`);
  }
  const openedTab = openRes.result.structuredContent;
  const acpTabID = openedTab?.id;
  if (typeof acpTabID !== "string" || !acpTabID.startsWith("tab_")) {
    throw new Error(`Invalid acpTabID: ${JSON.stringify(openedTab)}`);
  }

  const evalRes = await mcpRequest(browserMcp, 4, "tools/call", {
    name: "evaluate",
    arguments: {
      tabID: acpTabID,
      script: "const before = document.title; document.title = 'ACP Tab'; ({ before, after: document.title })",
    },
  });
  if (evalRes.error || evalRes.result?.isError) {
    throw new Error(`MCP evaluate failed: ${JSON.stringify(evalRes)}`);
  }
  const evalValue = evalRes.result.structuredContent?.value;

  const shotRes = await mcpRequest(browserMcp, 5, "tools/call", {
    name: "screenshot",
    arguments: { tabID: acpTabID },
  });
  if (shotRes.error || shotRes.result?.isError) {
    throw new Error(`MCP screenshot failed: ${JSON.stringify(shotRes)}`);
  }
  const shotContent = Array.isArray(shotRes.result?.content) ? shotRes.result.content : [];
  const imageBlock = shotContent.find(
    (c) => c && c.type === "image" && typeof c.data === "string" && c.data.length > 100,
  );

  const tabsRes = await mcpRequest(browserMcp, 6, "tools/call", {
    name: "tabs_list",
    arguments: {},
  });
  const visibleTabs = (tabsRes.result?.structuredContent?.tabs ?? []).map((t) => t.id);

  let crossSiblingBlocked = false;
  let crossSiblingMessage = "";
  if (typeof payload.forbiddenTabID === "string") {
    const attackRes = await mcpRequest(browserMcp, 7, "tools/call", {
      name: "evaluate",
      arguments: { tabID: payload.forbiddenTabID, script: "document.title" },
    });
    crossSiblingBlocked = attackRes.result?.isError === true || attackRes.error !== undefined;
    crossSiblingMessage = JSON.stringify(attackRes.result ?? attackRes.error ?? {});
  }

  return {
    toolCount: toolNames.length,
    hasCoreTools: ["tabs_open", "tabs_list", "tabs_close", "evaluate", "screenshot", "snapshot"].every((n) =>
      toolNames.includes(n),
    ),
    schemasNormalized,
    acpTabID,
    evalValue,
    hasScreenshotImage: Boolean(imageBlock),
    screenshotMime: imageBlock?.mimeType ?? null,
    visibleTabs,
    crossSiblingBlocked,
    crossSiblingMessage,
  };
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: 1,
      agentInfo: { name: "e2e-mock-acp", version: "0.1.0" },
      agentCapabilities: {
        loadSession: false,
        mcpCapabilities: { http: true, sse: false },
      },
      authMethods: [],
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = `acp_e2e_ses_${nextSessionNum++}`;
    const mcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    const browserMcp = mcpServers.find((s) => s && s.type === "http" && s.name === "browser") ?? null;
    sessions.set(sessionId, { browserMcp });
    sendResult(id, { sessionId });
    return;
  }

  if (method === "session/prompt") {
    const sessionId = params?.sessionId;
    const state = sessions.get(sessionId);
    const text = extractPromptText(params);
    const match = text.match(/ACP_PAYLOAD:(\{[\s\S]*\})/);
    const payload = match ? JSON.parse(match[1]) : {};
    try {
      const report = await runBrowserChecks(state?.browserMcp, payload);
      sendSessionUpdate(sessionId, `ACP_REPORT:${JSON.stringify(report)}`);
      sendResult(id, { stopReason: "end_turn" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendSessionUpdate(sessionId, `ACP_ERROR:${message}`);
      sendResult(id, { stopReason: "end_turn" });
    }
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
