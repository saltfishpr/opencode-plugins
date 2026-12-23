export const OPENUI_PLUGIN_ID = "opencode-openui";
export const OPENUI_PROFILE = "chat-1" as const;
export const OPENUI_PROTOCOL_VERSION = 1 as const;

export const DISPLAY_LIMITS = {
  sourceChars: 32_000,
  declarations: 128,
  tokens: 2_048,
  nestingDepth: 32,
  bindings: 16,
  optionsPerField: 64,
  draftChars: 4_096,
  responseChars: 65_536,
  displayNodes: 512,
  treeDepth: 32,
  childrenPerNode: 128,
  tableRows: 200,
  tableColumns: 32,
  chartPoints: 512,
  chartSeries: 16,
  textChars: 32_000,
  urlChars: 2_048,
  diagnosticChars: 1_000,
} as const;

export type OpenUIInputs = Record<string, string | [number]>;

export type Tone = "neutral" | "info" | "success" | "warning" | "error";

export type Action = { kind: "insertDraft"; text: string };

export type Source = { title: string; sourceName: string; url?: string };

export type ImageData = { src: string; alt: string };

export type InlineRun =
  | { kind: "text"; text: string; bold?: boolean; muted?: boolean; strike?: boolean }
  | { kind: "icon"; name: string; label?: string }
  | { kind: "inlineImage"; src: string; alt: string; size?: "small" | "large" }
  | { kind: "metric"; value: string; label?: string; strike?: boolean }
  | { kind: "tag"; label: string; tone?: Tone };

export type ChartSpec =
  | {
      type: "bar" | "horizontalBar" | "line" | "area" | "radar";
      labels: string[];
      series: { name: string; values: number[] }[];
    }
  | {
      type: "scatter";
      series: { name: string; points: { x: number; y: number; label?: string }[] }[];
    }
  | { type: "pie" | "radial" | "stackedBar"; slices: { label: string; value: number; tone?: Tone }[] };

export type TableColumn = {
  id: string;
  label: string;
  type?: "string" | "number" | "action";
  align?: "start" | "end";
};

export type TableCell = InlineRun[] | ButtonNode;

export type TableRow = { id?: string; cells: TableCell[] };

export type ControlNode =
  | {
      kind: "slider";
      bind?: string;
      variant: "continuous" | "discrete";
      min: number;
      max: number;
      step: number;
      value: number[];
    }
  | {
      kind: "select";
      bind?: string;
      value?: string;
      placeholder?: string;
      size?: "small" | "medium" | "large";
      options: { value: string; label: string }[];
    }
  | {
      kind: "input";
      bind?: string;
      inputType: "text" | "email" | "password" | "number" | "url";
      value?: string;
      placeholder?: string;
    }
  | { kind: "textarea"; bind?: string; value?: string; placeholder?: string }
  | {
      kind: "datePicker";
      bind?: string;
      mode?: "single" | "range";
      value?: string | { start: string; end: string };
    }
  | {
      kind: "checkboxGroup";
      bind?: string;
      value?: Record<string, boolean>;
      items: { name: string; label: string; description?: string }[];
    }
  | {
      kind: "radioGroup";
      bind?: string;
      value?: string;
      items: { value: string; label: string; description?: string }[];
    }
  | {
      kind: "switchGroup";
      bind?: string;
      value?: Record<string, boolean>;
      variant?: "clear" | "card" | "sunk";
      items: { name: string; label?: string; description?: string }[];
    }
  | {
      kind: "chips";
      bind?: string;
      multiple: boolean;
      value?: string | string[];
      items: { value: string; label: string; icon?: string; disabled?: boolean }[];
    }
  | {
      kind: "optionCards";
      bind?: string;
      multiple: boolean;
      value?: string | string[];
      items: { value: string; title: string; subtitle?: string; top?: InlineRun; disabled?: boolean }[];
    }
  | {
      kind: "editableTable";
      bind?: string;
      columns: {
        key: string;
        header: string;
        type: "text" | "number" | "date" | "select" | "url";
        options?: { value: string; label: string }[];
      }[];
      rows: { id: string; values: (string | number)[] }[];
    };

export type FormField = { name: string; label?: string; description?: string; control: ControlNode };

export type ButtonNode = {
  kind: "button";
  label: string;
  icon?: string;
  iconOnly?: boolean;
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
      layout?: "vertical" | "horizontal";
      surface?: "plain" | "card" | "sunk";
    }
  | {
      kind: "stack";
      direction: "vertical" | "horizontal";
      gap?: "small" | "medium" | "large";
      children: DisplayNode[];
    }
  | { kind: "grid"; columns?: number; children: DisplayNode[] }
  | { kind: "tabs"; items: { id: string; label: string; children: DisplayNode[] }[] }
  | { kind: "accordion"; foldable?: boolean; items: { id: string; label: string; children: DisplayNode[] }[] }
  | { kind: "carousel"; variant?: "card" | "sunk"; slides: DisplayNode[][] }
  | { kind: "steps"; items: { label: string; description?: string; status?: "done" | "current" | "upcoming" }[] }
  | {
      kind: "list";
      ordered?: boolean;
      items: { content: InlineRun[]; description?: InlineRun[]; action?: Action }[];
    }
  | { kind: "followUps"; items: { label: string; action?: Action }[] }
  | {
      kind: "keyValues";
      size?: "default" | "small";
      header?: InlineRun[];
      footer?: InlineRun[];
      rows: { left: InlineRun[]; right: InlineRun[] }[];
    }
  | { kind: "tags"; items: { label: string; tone?: Tone }[] }
  | { kind: "heading"; title: string; subtitle?: string; variant?: "card" | "inline" }
  | { kind: "text"; content: InlineRun[]; tone?: "default" | "muted" | "strong" }
  | { kind: "markdown"; text: string; variant?: "clear" | "card" | "sunk" }
  | { kind: "callout"; tone: Tone; title?: string; description?: string }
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
