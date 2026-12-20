/* @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { Show } from "solid-js";
import { createStore } from "solid-js/store";

import { displayRate, SpeedMonitor, type SpeedSnapshot } from "./speed";

// Feeds every server event through one monitor and publishes per-session
// snapshots into a Solid store; slot renders read the store reactively.
export default Plugin.define({
  id: "opencode-tokenspeed.tui",
  setup(context) {
    const [snapshots, setSnapshots] = createStore<Record<string, SpeedSnapshot | undefined>>({});
    const monitor = new SpeedMonitor({
      schedule: (delayMs, run) => {
        const timer = setTimeout(run, delayMs);
        return () => clearTimeout(timer);
      },
      onChange: (_serverId, sessionID, snapshot) => {
        setSnapshots(sessionID, snapshot.busy ? snapshot : undefined);
      },
    });

    const stop = context.data.listen(({ details }) => {
      monitor.ingest(details);
    });

    const unregister = context.ui.slot({
      append: "prompt.footer.status",
      // The monitor publishes busy snapshots for the whole turn and clears them
      // once the session goes idle, so the store only holds visible entries.
      render: (input) => (
        <Show when={input.sessionID ? snapshots[input.sessionID] : undefined}>
          {(snap) => <text>{label(snap())}</text>}
        </Show>
      ),
    });

    return () => {
      stop();
      monitor.dispose();
      unregister();
    };
  },
});

function label(snap: SpeedSnapshot): string {
  // A quiet stream keeps the session's last measured rate on screen until new
  // deltas replace it with the live estimate.
  const value = Math.round(displayRate(snap));
  const rate = `↯ ${value > 0 ? value : "-"} tok/s`;
  return snap.ttft ? `TTFT ${(snap.ttft / 1000).toFixed(1)}s ${rate}` : rate;
}
