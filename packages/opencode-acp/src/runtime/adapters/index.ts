import { agyAdapter } from "./agy.js";
import { AgentAdapterRegistry } from "./registry.js";

export { agyAdapter } from "./agy.js";
export { createLocalImageStore } from "./local-image-store.js";
export { AgentAdapterRegistry } from "./registry.js";
export type {
  AdapterSessionContext,
  AdapterSessionInput,
  AgentAdapter,
  AgentAdapterMatchSpec,
  AgentMatchContext,
  LocalImageStore,
  ResolvedLocalImage,
  ResolvedTimelineProjector,
  TimelineProjector,
} from "./types.js";

export function createDefaultAdapterRegistry(): AgentAdapterRegistry {
  return new AgentAdapterRegistry([agyAdapter]);
}
