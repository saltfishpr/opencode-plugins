import type { Action, SelectedItem } from "./actions";
import type { ChartSpec } from "./chart";
import type { FormField } from "./controls";
import type { ImageData, InlineRun, TagSize, Tone } from "./inline";
import type { OpenUIInputs } from "./inputs";
import { PROTOCOL_LIMITS } from "./limits";

export const OPENUI_PLUGIN_ID = "opencode-openui";
export const OPENUI_PROFILE = "chat-1" as const;
export const OPENUI_PROTOCOL_VERSION = 2 as const;

export type Source = { title: string; sourceName: string; url?: string };

export type TableColumn = {
  id: string;
  label: string;
  type?: "string" | "number" | "action";
  align?: "start" | "end";
};

export type TableCell = InlineRun[] | ButtonNode;

export type TableRow = { id?: string; cells: TableCell[] };

export type ButtonNode = {
  kind: "button";
  label: string;
  icon?: string;
  iconOnly?: boolean;
  iconCategory?: string;
  shape?: "circle" | "square";
  disabled?: boolean;
  action?: Action;
  variant?: "primary" | "secondary" | "tertiary";
  tone?: "normal" | "destructive";
  size?: "extra-small" | "small" | "medium" | "large";
};

export type DisplayNode =
  | {
      kind: "card";
      children: DisplayNode[];
      sources?: Source[];
      media?: ImageData;
      selectedItem?: SelectedItem;
      layout?: "vertical" | "horizontal";
      surface?: "plain" | "card" | "sunk";
    }
  | {
      kind: "stack";
      direction: "vertical" | "horizontal";
      gap?: "small" | "medium" | "large";
      children: DisplayNode[];
    }
  | { kind: "grid"; columns?: number; responsive?: boolean; gap?: number; children: DisplayNode[]; action?: Action }
  | { kind: "tabs"; items: { id: string; label: string; children: DisplayNode[] }[] }
  | { kind: "accordion"; foldable?: boolean; items: { id: string; label: string; children: DisplayNode[] }[] }
  | { kind: "carousel"; variant?: "card" | "sunk"; gap?: number; slides: DisplayNode[][]; action?: Action }
  | { kind: "steps"; items: { label: string; description?: string; status?: "done" | "current" | "upcoming" }[] }
  | {
      kind: "list";
      ordered?: boolean;
      size?: "default" | "small";
      items: {
        content: InlineRun[];
        description?: InlineRun[];
        image?: ImageData;
        actionLabel?: string;
        action?: Action;
      }[];
    }
  | { kind: "followUps"; items: { label: string; action: Action }[] }
  | {
      kind: "keyValues";
      size?: "default" | "small";
      header?: InlineRun[];
      footer?: InlineRun[];
      rows: { left: InlineRun[]; right: InlineRun[] }[];
    }
  | { kind: "tags"; size?: TagSize; items: { label: string; tone?: Tone }[] }
  | { kind: "heading"; title: string; subtitle?: string; variant?: "card" | "inline" }
  | { kind: "text"; content: InlineRun[]; tone?: "default" | "muted" | "strong" }
  | {
      kind: "markdown";
      text: string;
      variant?: "clear" | "card" | "sunk";
      size?: "small" | "default" | "large" | "small-heavy" | "large-heavy";
    }
  | { kind: "callout"; tone: Tone; title?: string; description?: string; dismissBind?: string }
  | { kind: "code"; language: string; code: string }
  | { kind: "image"; src?: string; alt: string; layout?: "inline" | "block" }
  | { kind: "gallery"; images: { src: string; alt?: string; details?: string }[] }
  | { kind: "separator"; orientation?: "horizontal" | "vertical"; decorative?: boolean }
  | { kind: "chart"; chart: ChartSpec }
  | { kind: "table"; columns: TableColumn[]; rows: TableRow[] }
  | { kind: "form"; name: string; fields: FormField[]; actions: DisplayNode[] }
  | { kind: "buttons"; direction: "row" | "column"; items: ButtonNode[] }
  | ButtonNode;

export type CardNode = Extract<DisplayNode, { kind: "card" }>;

export type CardDocument = {
  v: typeof OPENUI_PROTOCOL_VERSION;
  profile: typeof OPENUI_PROFILE;
  root: CardNode;
  rememberable?: string[];
};

export type EvaluateRequest = {
  v: typeof OPENUI_PROTOCOL_VERSION;
  profile: typeof OPENUI_PROFILE;
  source: string;
  inputs: OpenUIInputs;
};

export type EvaluateSuccess = {
  v: typeof OPENUI_PROTOCOL_VERSION;
  profile: typeof OPENUI_PROFILE;
  ok: true;
  document: CardDocument;
};

export type EvaluateFailure = {
  v: typeof OPENUI_PROTOCOL_VERSION;
  profile: typeof OPENUI_PROFILE;
  ok: false;
  code: string;
  at?: { statement?: string; prop?: string; line?: number };
  detail?: string;
};

export type EvaluateResponse = EvaluateSuccess | EvaluateFailure;

export function diagnosticLine(text: string, max: number = PROTOCOL_LIMITS.diagnosticChars): string {
  const end = text.indexOf("\n");
  return (end < 0 ? text : text.slice(0, end)).slice(0, max);
}
