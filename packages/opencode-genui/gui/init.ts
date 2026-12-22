import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

import {
  createInitialValues,
  interpolateTemplate,
  normalizeFieldValue,
  parseGenuiSpec,
  type GenuiField,
  type GenuiSpec,
  type GenuiValues,
} from "../src/schema";
import { renderCanvasHtml, type CanvasThemeTokens } from "./canvas";
import { renderCard } from "./card";
import { codeTarget, readHistory, type HistoryIndex, type HistoryTarget, type Match } from "./history";

type Resolution = Match | { kind: "unrouted" | "resolving" } | { kind: "missing" | "error"; retry: () => void };

const notices = {
  unrouted: "status.unrouted",
  resolving: "placeholder.resolving",
  missing: "status.missing",
  error: "errors.history",
  ambiguous: "status.ambiguous",
};

const retryDelays = [0.5, 1.5, 3];

interface History extends Pick<Session, "id" | "serverId" | "messagesVersion"> {
  index?: HistoryIndex;
  task?: TaskHandle;
  retries: number;
  unmatched: "resolving" | "missing" | "error";
}

interface Block {
  key: string;
  source: string;
  target: HistoryTarget;
  spec: GenuiSpec;
  values: GenuiValues;
  feedback?: string;
  embed?: string;
  attempted?: boolean;
  creating?: TaskHandle;
}

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions"),
    Server = ctx.GetService("Server");
  const Store = ctx.GetService("Store"),
    Layout = ctx.GetService("Layout"),
    Composer = ctx.GetService("Composer");
  const Theme = ctx.GetService("Theme"),
    I18n = ctx.GetService("I18n"),
    Embeds = ctx.GetService("Embeds");
  const selected = Store.SessionValue<string | null>("panel", null);
  const saved = Store.SessionValue<Record<string, GenuiValues>>("values", {});
  const changed = ctx.CreateSignal();
  const blocks = new Map<string, Block>();
  let history: History | undefined;
  let disposed = false;

  function themeTokens(): CanvasThemeTokens {
    return {
      bgBase: Theme.Resolve("bg-base"),
      surface1: Theme.Resolve("surface-1"),
      surface2: Theme.Resolve("surface-2"),
      surface3: Theme.Resolve("surface-3"),
      textStrong: Theme.Resolve("text-strong"),
      textBase: Theme.Resolve("text-base"),
      textWeak: Theme.Resolve("text-weak"),
      borderWeak: Theme.Resolve("border-weak"),
      accent: Theme.Resolve("accent"),
      accentHover: Theme.Resolve("accent-hover"),
      textOnAccent: Theme.Resolve("text-on-accent"),
      success: Theme.Resolve("status-success"),
      warning: Theme.Resolve("status-warning"),
      danger: Theme.Resolve("status-danger"),
      info: Theme.Resolve("status-info"),
    };
  }

  function close(block: Block) {
    block.creating?.cancel();
    block.creating = undefined;
    const id = block.embed;
    block.embed = undefined;
    if (id) Embeds.Close(id);
  }

  function clearBlocks() {
    for (const block of blocks.values()) close(block);
    blocks.clear();
  }

  function reset() {
    history?.task?.cancel();
    history = undefined;
    clearBlocks();
  }

  function isCurrent(h: History) {
    if (disposed || history !== h) return false;
    const route = Sessions.Routed();
    return route?.id === h.id && route.serverId === h.serverId && route.messagesVersion === h.messagesVersion;
  }

  function matches(index: HistoryIndex | undefined, block: Block, target = block.target) {
    const match = index?.match(target);
    return match?.kind === "unique" && match.key === block.key && match.source === block.source;
  }

  function scan(h: History, delay = 0) {
    if (h.task) return;
    h.unmatched = "resolving";
    const load = async () => {
      const next = await readHistory(Server, h, () => isCurrent(h)).catch(() => undefined);
      if (!isCurrent(h)) return;
      if (next) {
        h.index = next;
        for (const [key, block] of blocks) {
          if (matches(next, block)) continue;
          blocks.delete(key);
          close(block);
        }
      }
      h.task = undefined;
      h.unmatched = next ? "missing" : "error";
      changed.Fire();
    };
    h.task = delay ? task.delay(delay, load) : task.defer(load);
  }

  function resolve(sessionId: string | undefined, target: HistoryTarget): Resolution {
    const route = Sessions.Routed();
    if (disposed || !route || route.id !== sessionId) return { kind: "unrouted" };
    const { id, serverId, messagesVersion } = route;
    if (history && (id !== history.id || serverId !== history.serverId)) reset();
    if (!history || messagesVersion !== history.messagesVersion) {
      history?.task?.cancel();
      history = { id, serverId, messagesVersion, retries: 0, unmatched: "resolving" };
      scan(history);
    }
    const h = history;
    const match = h.index?.match(target);
    if (match) return match;
    if (h.unmatched === "resolving") return { kind: "resolving" };
    const delay = retryDelays[h.retries];
    if (delay !== undefined) {
      h.retries++;
      scan(h, delay);
      return { kind: "resolving" };
    }
    return {
      kind: h.unmatched,
      retry: () => {
        if (!isCurrent(h) || h.task || h.index?.match(target)) return;
        scan(h);
        changed.Fire();
      },
    };
  }

  function current(block: Block, target = block.target) {
    return history && isCurrent(history) && blocks.get(block.key) === block && matches(history.index, block, target);
  }

  function createBlock(match: Extract<Match, { kind: "unique" }>, spec: GenuiSpec, target: HistoryTarget): Block {
    const { key, source } = match;
    const values = createInitialValues(spec),
      stored = saved.Get(history!.id)?.[key];
    for (const field of spec.fields) {
      if (stored?.[field.id] !== undefined) values[field.id] = normalizeFieldValue(field, stored[field.id]);
    }
    const block = { key, source, spec, values, target };
    blocks.set(key, block);
    return block;
  }

  function edit(block: Block, field: GenuiField, raw: number | string, target = block.target) {
    if (!current(block, target)) return;
    const value = normalizeFieldValue(field, raw);
    block.values = { ...block.values, [field.id]: value };
    block.feedback = undefined;
    const id = history!.id;
    const recent = Object.entries(saved.Get(id) ?? {})
      .filter(([key]) => key !== block.key)
      .slice(-19);
    saved.Set(id, { ...Object.fromEntries(recent), [block.key]: block.values });
    if (block.embed) Embeds.PostMessage(block.embed, { type: "update", values: block.values });
    changed.Fire();
  }

  function ensureCanvas(block: Block) {
    const { spec } = block,
      canvas = spec.canvas;
    if (spec.level !== "hybrid" || !canvas || block.attempted || !Embeds.Available()) return;
    block.attempted = true;
    block.creating = task.defer(async () => {
      try {
        if (!current(block)) {
          block.attempted = false;
          return;
        }
        const html = renderCanvasHtml({
          spec,
          canvas,
          values: block.values,
          theme: themeTokens(),
          locale: I18n.Locale().tag,
          altText: canvas.alt,
        });
        const id = await Embeds.CreateAsync({ html, width: 360, height: 180, backgroundColor: "bg-base" });
        if (!current(block)) {
          Embeds.Close(id);
          block.attempted = false;
        } else {
          block.embed = id;
          Embeds.PostMessage(id, { type: "init", values: block.values, theme: themeTokens() });
        }
      } catch {
        block.feedback = "errors.canvas";
      } finally {
        block.creating = undefined;
        if (!disposed) changed.Fire();
      }
    });
  }

  function lookupNotice(view: View, result: Exclude<Resolution, { kind: "unique" }>) {
    const text = ui.text(I18n.T(notices[result.kind]), {
      role: result.kind === "error" ? "alert" : "status",
      color: "text-weak",
      wrap: true,
    });
    if (!("retry" in result)) return text;
    const label = I18n.T("buttons.retry");
    return ui.col({ w: "full", gap: 8 }, [
      text,
      ui.button({ text: label, label, size: "small", onPress: view.Handler(result.retry) }),
    ]);
  }

  function draw(view: View, target: HistoryTarget, result: Resolution) {
    const panel = "key" in target;
    const id = history?.id;
    const key = result.kind === "unique" ? result.key : undefined;
    const source = result.kind === "unique" ? result.source : !panel ? target.withoutTrailingLF : undefined;
    const panelOwnsCanvas = key && id && selected.Get(id) === key && Layout.PanelState("genui", id) === "visible";
    const canvasHere = panel || !panelOwnsCanvas;
    const stamp = JSON.stringify([
      panel ? target.key : target.exact,
      key,
      id,
      history?.serverId,
      history?.messagesVersion,
      changed.Version(),
      I18n.Locale().id,
      view.dark,
      canvasHere,
      result.kind,
    ]);
    return view.Memo(`${panel ? "panel" : "inline"}:${key ?? "preview"}`, stamp, () => {
      const notice = result.kind === "unique" ? undefined : lookupNotice(view, result);
      if (source === undefined) return ui.col({ w: "full", h: "full", pad: 12 }, [notice]);
      const block = key ? blocks.get(key) : undefined;
      const parsed = block ? { ok: true as const, spec: block.spec } : parseGenuiSpec(source);
      if (!parsed.ok) return null;
      const spec = parsed.spec;
      const active = block ?? (result.kind === "unique" ? createBlock(result, spec, target) : undefined);
      if (active && !panel) active.target = target;
      if (active && canvasHere) ensureCanvas(active);
      return renderCard(view, I18n, {
        spec,
        panel,
        values: active?.values ?? createInitialValues(spec),
        embed: canvasHere ? active?.embed : undefined,
        notice,
        feedback: active?.feedback ? I18n.T(active.feedback) : undefined,
        edit: active && ((field, value) => edit(active, field, value, target)),
        open:
          !panel && active && id
            ? () => {
                if (!current(active, target)) return;
                selected.Set(id, active.key);
                Layout.OpenPanel("genui", { sessionId: id });
                changed.Fire();
              }
            : undefined,
        insert:
          active &&
          ((action) => {
            if (!current(active, target)) return;
            try {
              if (Composer.Active()) {
                Composer.InsertText(interpolateTemplate(action.template, spec, active.values));
                active.feedback = "status.inserted";
              } else active.feedback = "errors.composer";
            } catch {
              active.feedback = "errors.composer";
            }
            changed.Fire();
          }),
      });
    });
  }

  ctx.AddCodeBlock({
    id: "genui",
    languages: ["genui"],
    render(view, props) {
      if (props.streaming)
        return view.Memo("genui-streaming", I18n.Locale().id, () =>
          ui.text(I18n.T("placeholder.streaming"), { role: "status", color: "text-weak", pad: 12 }),
        );
      const target = codeTarget(props.code);
      return draw(view, target, resolve(props.sessionId, target));
    },
  });

  ctx.AddPanel({
    id: "genui",
    title: I18n.T("panel.title"),
    description: I18n.T("panel.description"),
    icon: "code-lines",
    order: 60,
    width: 440,
    pane: "side",
    mobile: { title: I18n.T("panel.title"), order: 60, kind: "menu" },
    render(view, props) {
      const key = selected.Get(props.sessionId);
      if (props.active && key) {
        const target = { key };
        const result = resolve(props.sessionId, target);
        if (result.kind !== "unrouted") return draw(view, target, result);
      }
      const label = I18n.T("panel.empty");
      return view.Memo("panel-empty", label, () =>
        ui.col({ w: "full", h: "full", pad: 12 }, [ui.text(label, { color: "text-weak", wrap: true, role: "status" })]),
      );
    },
  });

  const connections = [
    Sessions.RoutedChanged.Connect((route) => {
      if (route && route.id === history?.id && route.serverId === history.serverId) return;
      reset();
      changed.Fire();
    }),
    Server.Connected.Connect((connected) => {
      if (connected && history && isCurrent(history)) {
        scan(history);
        changed.Fire();
      }
    }),
    Theme.Changed.Connect(() => {
      for (const block of blocks.values())
        if (block.embed) Embeds.PostMessage(block.embed, { type: "init", values: block.values, theme: themeTokens() });
      changed.Fire();
    }),
    I18n.Changed.Connect(() => {
      clearBlocks();
      changed.Fire();
    }),
    Embeds.Changed.Connect((id) => {
      const block = Array.from(blocks.values()).find((b) => b.embed === id);
      if (!block) return;
      const state = Embeds.State(id).status;
      if (state === "error" || state === "unavailable" || state === "closed") {
        block.feedback = "errors.canvas";
        if (state === "closed") block.embed = undefined;
        else close(block);
        changed.Fire();
      }
    }),
    Embeds.Message.Connect((id, payload) => {
      const block = Array.from(blocks.values()).find((b) => b.embed === id);
      if (!block || !current(block) || !payload || typeof payload !== "object") return;
      if (payload.type === "ready")
        Embeds.PostMessage(id, { type: "init", values: block.values, theme: themeTokens() });
      if (payload.type !== "change") return;
      const field = block.spec.fields.find((f) => f.id === block.spec.canvas?.bind);
      const ok =
        field?.kind === "slider" &&
        payload.field === field.id &&
        typeof payload.value === "number" &&
        Number.isFinite(payload.value);
      if (ok) edit(block, field, payload.value);
      Embeds.PostMessage(id, { type: "ack", ok, message: I18n.T(ok ? "status.updated" : "errors.change") });
    }),
  ];
  ctx.Disposing.Connect(() => {
    disposed = true;
    for (const connection of connections) connection.Disconnect();
    reset();
  });
});
