const HEALTH_INCOMPATIBLE: Readonly<ServerHealth> = Object.freeze({ healthy: false, incompatible: true });
const HEALTH_UNHEALTHY: Readonly<ServerHealth> = Object.freeze({ healthy: false });

/** True when a server can accept RPC requests; a background health recheck does not downgrade a ready server. */
export function isServerReady(server: ServerInfo | undefined, health: ServerHealth | null | undefined): boolean {
  return server?.state === "ready" && health?.incompatible !== true && health?.healthy !== false;
}

/** Formats a server's display name with an optional location or badge hint. */
export function formatServerName(server: ServerInfo, thisComputerLabel?: string): string {
  const text = server.name !== "" ? server.name : server.key;
  const hint = server.key === "local" && server.isLocal ? thisComputerLabel : server.label;
  return hint && hint !== text ? `${text} · ${hint}` : text;
}

/** Builds `ui.serverIndicator` props from a `ServerInfo` and its latest `ServerHealth`. */
export function serverIndicatorProps(
  server: ServerInfo | undefined,
  health: ServerHealth | null | undefined,
): UiServerIndicatorProps {
  const props: UiServerIndicatorProps = {};
  if (server === undefined) return props;

  if (server.state === "auth") {
    props.auth = true;
  }
  if (server.state === "starting" || health?.checking === true) {
    props.connecting = true;
  }

  if (server.state === "incompatible") {
    props.health = HEALTH_INCOMPATIBLE;
  } else if (server.state === "failed" || server.state === "stopped") {
    props.health = HEALTH_UNHEALTHY;
  } else if (health != null) {
    props.health = health;
  }

  return props;
}
