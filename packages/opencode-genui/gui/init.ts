import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

import {
  createInitialValues,
  GENUI_MAX_SOURCE_LENGTH,
  hashString,
  interpolateTemplate,
  normalizeFieldValue,
  parseGenuiSpec,
  type GenuiField,
  type GenuiSpec,
  type GenuiValues,
} from "../src/schema";
import { renderCanvasHtml, type CanvasThemeTokens } from "./canvas";
import { renderCard } from "./card";

interface HistoryPage {
  data: { id: string; type: string; content?: { type: string; text?: string }[] }[];
  cursor?: { next?: string };
}

// Consume other fenced blocks as well: a Markdown example may itself contain a genui fence.
function fences(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const result: string[] = [];
  let mark = "",
    start = 0,
    genui = false;
  for (let i = 0; i < lines.length; i++) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
    if (!match) continue;
    const marker = match[1]!,
      info = match[2]!.trim();
    if (!mark) {
      if (marker[0] === "`" && info.includes("`")) continue;
      mark = marker;
      genui = info.toLowerCase() === "genui";
      start = i + 1;
    } else if (marker.startsWith(mark) && !info) {
      if (genui) result.push(lines.slice(start, i).join("\n"));
      mark = "";
    }
  }
  return result;
}

interface Block {
  key: string;
  source: string;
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
  let session: Session | null = null;
  let version = -1,
    generation = 0,
    disposed = false,
    loading = false;
  let historyTask: TaskHandle | undefined;
  let bySource = new Map<string, string | null>(),
    byKey = new Map<string, string>();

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

  function reset() {
    generation++;
    historyTask?.cancel();
    historyTask = undefined;
    bySource.clear();
    byKey.clear();
    for (const block of blocks.values()) close(block);
    blocks.clear();
    version = -1;
    session = null;
    loading = false;
  }

  function sync(sessionId?: string) {
    const route = Sessions.Routed();
    if (disposed || !route || route.id !== sessionId) return false;
    if (route.id !== session?.id || route.serverId !== session.serverId) reset();
    session = route;
    if (route.messagesVersion === version) return true;
    const ticket = ++generation;
    historyTask?.cancel();
    version = route.messagesVersion;
    bySource.clear();
    byKey.clear();
    loading = true;
    historyTask = task.defer(async () => {
      const sources = new Map<string, string | null>(),
        keys = new Map<string, string>();
      const cursors = new Set<string>();
      const base = `/api/session/${Server.EncodeUri(route.id)}/message?limit=200`;
      let path = `${base}&order=asc`;
      try {
        while (true) {
          const res = await Server.RequestAsync<HistoryPage>("GET", path, undefined, { server: route.serverId });
          if (generation !== ticket) return;
          if (!res.ok || !Array.isArray(res.json?.data)) return;
          for (const message of res.json.data) {
            if (message.type !== "assistant" || !message.id) continue;
            let ordinal = 0;
            for (const part of message.content ?? []) {
              if (part.type !== "text" || typeof part.text !== "string") continue;
              for (const source of fences(part.text)) {
                const key = JSON.stringify([route.serverId, route.id, message.id, ordinal++]);
                if (source.length > GENUI_MAX_SOURCE_LENGTH) continue;
                keys.set(key, source);
                sources.set(source, sources.has(source) ? null : key);
              }
            }
          }
          const next = res.json.cursor?.next;
          if (!next) break;
          if (cursors.has(next)) return;
          cursors.add(next);
          path = `${base}&cursor=${Server.EncodeUri(next)}`;
        }
        bySource = sources;
        byKey = keys;
      } catch {
        // A partial history cannot establish uniqueness.
      } finally {
        if (generation === ticket) {
          for (const [key, block] of blocks) {
            if (bySource.get(block.source) === key) continue;
            blocks.delete(key);
            close(block);
          }
          historyTask = undefined;
          loading = false;
          changed.Fire();
        }
      }
    });
    return true;
  }

  function current(block: Block) {
    const route = Sessions.Routed();
    return (
      !disposed &&
      route &&
      route.id === session?.id &&
      route.serverId === session.serverId &&
      route.messagesVersion === version &&
      blocks.get(block.key) === block &&
      bySource.get(block.source) === block.key
    );
  }

  function getBlock(key: string, source: string, spec: GenuiSpec) {
    let block = blocks.get(key);
    if (!block) {
      const values = createInitialValues(spec),
        stored = saved.Get(session!.id)?.[key];
      for (const field of spec.fields) {
        if (stored?.[field.id] !== undefined) values[field.id] = normalizeFieldValue(field, stored[field.id]);
      }
      block = { key, source, spec, values };
      blocks.set(key, block);
    }
    return block;
  }

  function edit(block: Block, field: GenuiField, raw: number | string) {
    if (!current(block)) return;
    const value = normalizeFieldValue(field, raw);
    block.values = { ...block.values, [field.id]: value };
    block.feedback = undefined;
    const id = session!.id;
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

  function draw(view: View, source: string, key: string | null | undefined, panel: boolean, pending: boolean) {
    const id = session?.id;
    const panelOwnsCanvas = id && selected.Get(id) === key && Layout.PanelState("genui", id) === "visible";
    const canvasHere = panel || !panelOwnsCanvas;
    const stamp = JSON.stringify([
      source,
      key,
      id,
      version,
      changed.Version(),
      I18n.Locale().id,
      view.dark,
      canvasHere,
      pending,
    ]);
    return view.Memo(`${panel ? "panel" : "inline"}:${key ?? hashString(source)}`, stamp, () => {
      let block = key ? blocks.get(key) : undefined;
      const parsed = block ? { ok: true as const, spec: block.spec } : parseGenuiSpec(source);
      if (!parsed.ok) return null;
      const spec = parsed.spec;
      if (!block && key && id) block = getBlock(key, source, spec);
      const active = block;
      if (active && canvasHere) ensureCanvas(active);
      return renderCard(view, I18n, {
        spec,
        panel,
        values: active?.values ?? createInitialValues(spec),
        embed: canvasHere ? active?.embed : undefined,
        notice: !active ? I18n.T(pending ? "placeholder.resolving" : "status.readonly") : undefined,
        feedback: active?.feedback ? I18n.T(active.feedback) : undefined,
        edit: active && ((field, value) => edit(active, field, value)),
        open:
          !panel && active && id
            ? () => {
                if (!current(active)) return;
                selected.Set(id, active.key);
                Layout.OpenPanel("genui", { sessionId: id });
                changed.Fire();
              }
            : undefined,
        insert:
          active &&
          ((action) => {
            if (!current(active)) return;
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
      const source = props.code.replace(/\r\n/g, "\n");
      const routed = sync(props.sessionId);
      // Hosts may include the LF immediately preceding the closing fence.
      const exact = routed && bySource.has(source);
      const withoutLF = source.endsWith("\n") ? source.slice(0, -1) : source;
      const ambiguous = exact && source !== withoutLF && bySource.has(withoutLF);
      const code = exact ? source : withoutLF;
      return draw(view, code, routed && !ambiguous ? bySource.get(code) : undefined, false, routed && loading);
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
      const routed = props.active && key && sync(props.sessionId);
      const source = routed && byKey.get(key);
      if (source && bySource.get(source) === key) return draw(view, source, key, true, false);
      const label = I18n.T(routed && loading ? "placeholder.resolving" : "panel.empty");
      return view.Memo("panel-empty", label, () =>
        ui.col({ w: "full", h: "full", pad: 12 }, [ui.text(label, { color: "text-weak", wrap: true, role: "status" })]),
      );
    },
  });

  const connections = [
    Sessions.RoutedChanged.Connect((route) => {
      if (route && route.id === session?.id && route.serverId === session.serverId) return;
      reset();
      changed.Fire();
    }),
    Server.Connected.Connect((connected) => {
      if (connected) {
        version = -1;
        changed.Fire();
      }
    }),
    Theme.Changed.Connect(() => {
      for (const block of blocks.values())
        if (block.embed) Embeds.PostMessage(block.embed, { type: "init", values: block.values, theme: themeTokens() });
      changed.Fire();
    }),
    I18n.Changed.Connect(() => {
      reset();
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
