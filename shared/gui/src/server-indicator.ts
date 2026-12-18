const HEALTH_INCOMPATIBLE: Readonly<ServerHealth> = Object.freeze({ healthy: false, incompatible: true });
const HEALTH_UNHEALTHY: Readonly<ServerHealth> = Object.freeze({ healthy: false });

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
