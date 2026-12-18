import { groupKey, isRecord, normalizeServerKey } from "./model";

export type BranchReader = {
  /** The checked-out branch of `directory`, or `undefined` outside Git or while the first read is in flight. Safe in a render. */
  branch(server: string, directory: string): string | undefined;
  start(): void;
  stop(): void;
};

function extractBranch(json: unknown): string | undefined {
  if (!isRecord(json)) return undefined;
  const body = "data" in json ? json.data : json;
  if (!isRecord(body) || !isRecord(body.branch)) return undefined;
  return typeof body.branch.current === "string" && body.branch.current !== "" ? body.branch.current : undefined;
}

function eventDirectory(event: ServerEvent): string | undefined {
  const data: unknown = event.data;
  const nested = isRecord(data) && isRecord(data.eventLocation) ? data.eventLocation.directory : undefined;
  const directory = nested ?? event.directory;
  return typeof directory === "string" && directory !== "" ? directory : undefined;
}

export function createVcsBranches(ctx: WindowContext, notify: () => void): BranchReader {
  const Server = ctx.GetService("Server");

  // Reopening bumps `openEpoch` so branches changed while closed are refetched; per-directory generations handle live events.
  const generations = new Map<string, number>();
  let openEpoch = 0;
  let connection: Connection | undefined;

  return {
    branch(server, directory) {
      const generation = generations.get(groupKey(server, directory)) ?? 0;
      const path = `/api/vcs?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
      // The host keeps the previous answer while a newer read loads.
      const json: unknown = Server.Resource(path, `${openEpoch}:${generation}`, false, { server }).json;
      return extractBranch(json);
    },
    start() {
      if (connection) return;
      openEpoch++;
      connection = Server.OnEvent("vcs.branch.updated", { server: "*" }).Connect((event) => {
        const server = normalizeServerKey(event.serverId);
        const directory = eventDirectory(event);
        if (!server || !directory) return;
        const key = groupKey(server, directory);
        generations.set(key, (generations.get(key) ?? 0) + 1);
        notify();
      });
    },
    stop() {
      connection?.Disconnect();
      connection = undefined;
      generations.clear();
    },
  };
}
