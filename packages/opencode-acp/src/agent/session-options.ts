import type { AcpSession } from "../acp/index.js";
import type { AgentConfig } from "../config.js";
import { selectConfigOption } from "./catalog.js";

export async function applySessionOptions(
  session: AcpSession,
  agent: AgentConfig,
  model?: string,
  thinking?: string,
): Promise<string | undefined> {
  if (model !== undefined) await session.setModel(model);
  if (thinking !== undefined) {
    const option = selectConfigOption(session.getSnapshot().configOptions, "thought_level");
    if (option === undefined || !option.options.some((item) => item.value === thinking)) {
      throw new Error(`Thinking level "${thinking}" is not available for this model.`);
    }
    await session.setConfigOption(option.id, thinking);
  }

  if (agent.defaultMode.length === 0) return undefined;
  const applied = await applySessionMode(session, agent.defaultMode);
  return applied ? undefined : `Mode "${agent.defaultMode}" is not available; the agent kept its own default.`;
}

export async function applySessionMode(session: AcpSession, mode: string): Promise<boolean> {
  const snapshot = session.getSnapshot();
  if (snapshot.hasConfigOptions) {
    const option = selectConfigOption(snapshot.configOptions, "mode");
    if (option === undefined || !option.options.some((item) => item.value === mode)) return false;
    await session.setConfigOption(option.id, mode);
    return true;
  }

  if (snapshot.modes === null || !snapshot.modes.availableModes.some((item) => item.id === mode)) return false;
  await session.setMode(mode);
  return true;
}
