import type { CurrentModeUpdate, SessionConfigOption, SessionUpdate } from "@agentclientprotocol/sdk";

import type { TimelineEvent } from "../types/public.js";
import { normalizeConfigOptions } from "./config.js";
import type { SessionState } from "./state.js";

export type UpdateReduceResult =
  | { readonly kind: "none" }
  | { readonly kind: "state"; readonly summaryChanged?: boolean }
  | { readonly kind: "timeline"; readonly events: readonly TimelineEvent[] };

const NOOP_RESULT: UpdateReduceResult = { kind: "none" };
const STATE_RESULT: UpdateReduceResult = { kind: "state" };

function applyConfigOptions(state: SessionState, configOptions: readonly SessionConfigOption[]): void {
  state.hasConfigOptions = true;
  state.configOptions = normalizeConfigOptions(configOptions);
}

function applyCurrentMode(state: SessionState, update: CurrentModeUpdate): boolean {
  if (!state.modes || state.modes.currentModeId === update.currentModeId) {
    return false;
  }
  state.modes = {
    ...state.modes,
    currentModeId: update.currentModeId,
  };
  return true;
}

export function applyUpdateToState(
  state: SessionState,
  update: SessionUpdate,
  emitTimelineEvents: boolean,
): UpdateReduceResult {
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "tool_call":
    case "tool_call_update":
    case "plan":
    case "plan_update":
    case "plan_removed":
    case "compaction_update":
    case "compaction_summary_chunk":
    case "session_message":
    case "session_message_chunk": {
      const timelineResult = state.timeline.applyUpdate(update, emitTimelineEvents);
      return timelineResult.changed ? { kind: "timeline", events: timelineResult.events } : NOOP_RESULT;
    }

    case "available_commands_update":
      state.availableCommands = [...update.availableCommands];
      return STATE_RESULT;

    case "current_mode_update":
      return applyCurrentMode(state, update) ? STATE_RESULT : NOOP_RESULT;

    case "config_option_update":
      applyConfigOptions(state, update.configOptions);
      return STATE_RESULT;

    case "session_info_update": {
      let changed = false;
      let summaryChanged = false;

      // ACP v1 语义 B：省略（undefined）不变，null 清空。
      if (update.title !== undefined && state.title !== update.title) {
        state.title = update.title;
        changed = true;
        summaryChanged = true;
      }
      if (update.updatedAt !== undefined && state.updatedAt !== update.updatedAt) {
        state.updatedAt = update.updatedAt;
        changed = true;
      }
      if (!changed) {
        return NOOP_RESULT;
      }
      return summaryChanged ? { kind: "state", summaryChanged: true } : STATE_RESULT;
    }

    case "usage_update":
      state.usage = {
        used: update.used,
        size: update.size,
        cost: update.cost ? { amount: update.cost.amount, currency: update.cost.currency } : null,
        ...(update._meta !== undefined ? { _meta: update._meta } : {}),
      };
      return STATE_RESULT;

    case "subagent_update":
    case "notice":
    default:
      return NOOP_RESULT;
  }
}
