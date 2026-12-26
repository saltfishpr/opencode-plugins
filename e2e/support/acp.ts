import { Effect } from "effect";
import type { OpenCode } from "opencode-drive";

import { assert } from "./workspace.js";

export function waitForActivePlugins(opencode: OpenCode, pluginIds: readonly string[], timeoutMs = 15_000) {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    let status = yield* opencode.plugin.list({});
    const allActive = () =>
      pluginIds.every((id) => status.data.find((plugin) => plugin.id === id)?.state.status === "active");
    while (!allActive()) {
      if (Date.now() >= deadline) {
        const snapshot = pluginIds.map((id) => ({ id, plugin: status.data.find((plugin) => plugin.id === id) }));
        assert(false, `Expected plugins active, got: ${JSON.stringify(snapshot)}`);
      }
      yield* Effect.sleep(100);
      status = yield* opencode.plugin.list({});
    }
  });
}

export interface MockAcpAgent {
  readonly id: string;
  readonly name: string;
  readonly script: string;
  readonly env?: Record<string, string>;
}

export function saveMockAcpAgent(opencode: OpenCode, directory: string, agent: MockAcpAgent) {
  return opencode.rpc.call({
    rpcID: "acp",
    method: "saveAgent",
    location: { directory },
    input: {
      revision: 0,
      create: true,
      agent: {
        id: agent.id,
        name: agent.name,
        command: process.execPath,
        args: [agent.script],
        env: agent.env ?? {},
      },
    },
  });
}
