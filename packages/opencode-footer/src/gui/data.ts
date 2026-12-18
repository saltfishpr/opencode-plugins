function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function normalizeServerKey(value: unknown): string | undefined {
  return value === "sidecar" ? "local" : nonEmptyString(value);
}

function normalizeDirectoryKey(directory: string): string {
  return directory.length > 1 ? directory.replace(/[\\/]+$/, "") : directory;
}

export function createBranchReader(ctx: WindowContext) {
  const Server = ctx.GetService("Server");
  const changed = ctx.CreateSignal();
  let active: { server: string; directory: string; pending?: { branch?: string } } | undefined;
  let version = 0;

  Server.OnEvent("vcs.branch.updated", { server: "*" }).Connect((ev) => {
    if (!active || normalizeServerKey(ev.serverId) !== active.server) return;
    const directory = nonEmptyString(ev.data?.eventLocation?.directory) ?? nonEmptyString(ev.directory);
    if (!directory || normalizeDirectoryKey(directory) !== active.directory) return;
    active.pending = { branch: nonEmptyString(ev.data?.branch) };
    version++;
    changed.Fire();
  });

  Server.Connected.Connect((up) => {
    if (up && active) {
      version++;
      changed.Fire();
    }
  });

  return (server?: string, directory?: string): string | undefined => {
    if (!server || !directory) {
      active = undefined;
      return undefined;
    }

    const dirKey = normalizeDirectoryKey(directory);
    if (active?.server !== server || active.directory !== dirKey) {
      active = { server, directory: dirKey };
      // We ignored this location's events while away, so refresh its cached branch.
      version++;
    }
    const path = `/api/vcs?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
    const resource = Server.Resource(path, version, false, { server });
    if (resource.status === "ready") active.pending = undefined;
    if (active.pending) return active.pending.branch;

    // The host retains the previous JSON during loading and after a failed refresh.
    const json = resource.json;
    const body = json?.data === undefined ? json : json.data;
    return nonEmptyString(body?.branch?.current);
  };
}
