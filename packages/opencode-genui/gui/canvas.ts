import type { GenuiCanvas, GenuiSpec, GenuiValues } from "../src/schema";

export interface CanvasThemeTokens {
  bgBase: string;
  surface1: string;
  surface2: string;
  surface3: string;
  textStrong: string;
  textBase: string;
  textWeak: string;
  borderWeak: string;
  accent: string;
  accentHover: string;
  textOnAccent: string;
  success: string;
  warning: string;
  danger: string;
  info: string;
}

export interface CanvasDocumentOptions {
  spec: GenuiSpec;
  canvas: GenuiCanvas;
  values: GenuiValues;
  theme: CanvasThemeTokens;
  locale: string;
  altText: string;
}

/**
 * Builds the isolated embed document for a hybrid canvas.
 *
 * Protocol (embed -> host via window.opencode.postMessage):
 *   { type: "ready" }
 *   { type: "change", field: string, value: number }
 *   { type: "height", height: number }
 *
 * Protocol (host -> embed via Embeds.PostMessage / opencode:message event):
 *   { type: "init", values, theme }
 *   { type: "update", values }
 *   { type: "ack", ok, message }
 */
export function renderCanvasHtml(options: CanvasDocumentOptions): string {
  const { canvas, spec, values, theme, locale, altText } = options;
  const field = spec.fields.find((item) => item.id === canvas.bind);
  if (canvas.kind !== "rangeBrush" || field?.kind !== "slider") return "<!doctype html><html><body></body></html>";

  // Escaping '<' keeps even literal closing script tags inside the JSON data block.
  const data = JSON.stringify({
    field,
    points: canvas.points,
    initial: values[field.id],
    theme,
    locale,
    altText,
  }).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; }
body { font: 12px/1.4 system-ui, sans-serif; color: var(--textBase); }
main { padding: 8px 10px; display: grid; gap: 4px; }
header, footer { display: flex; justify-content: space-between; gap: 8px; min-width: 0; }
header { font-weight: 600; color: var(--textStrong); }
header span, footer span, #ack { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#value { flex-shrink: 0; max-width: 60%; }
#brush { position: relative; height: 78px; border-radius: 6px; background: var(--surface1);
  border: 1px solid var(--borderWeak); cursor: ew-resize; touch-action: none; user-select: none; }
#brush:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
#plot { position: absolute; inset: 5px 7px; }
svg { width: 100%; height: 100%; display: block; }
polygon { fill: var(--surface3); }
polyline { fill: none; stroke: var(--textWeak); stroke-width: 2; vector-effect: non-scaling-stroke; }
#marker { position: absolute; top: 0; bottom: 0; border-left: 2px solid var(--accent); transform: translateX(-50%); }
#marker::before { content: ''; position: absolute; top: 0; left: -5px; width: 8px; height: 8px;
  background: var(--accent); border-radius: 50%; }
#brush:hover #marker { border-color: var(--accentHover); }
footer, #ack { color: var(--textWeak); font-size: 11px; font-variant-numeric: tabular-nums; }
#ack:empty { display: none; }
#ack[data-ok="false"] { color: var(--danger); }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style></head><body><main>
<header><span id="label"></span><span id="value"></span></header>
<div id="brush" role="slider" tabindex="0" aria-describedby="alt"><div id="plot" aria-hidden="true">
<svg viewBox="0 0 100 100" preserveAspectRatio="none"><polygon/><polyline/></svg><span id="marker"></span></div></div>
<footer aria-hidden="true"><span id="min"></span><span id="max"></span></footer>
<span id="alt" class="sr-only"></span><div id="ack" role="status"></div></main>
<script type="application/json" id="data">${data}</script><script>
(() => {
  const el = id => document.getElementById(id);
  const { field, points, initial, theme, locale, altText } = JSON.parse(el('data').textContent);
  const { min, max, step = 1, unit = '' } = field;
  const brush = el('brush');
  const plot = el('plot');
  const root = document.documentElement;
  root.lang = locale;
  function applyTheme(tokens) {
    for (const key of Object.keys(theme)) {
      const color = tokens?.[key];
      if (typeof color === 'string' && CSS.supports('color', color)) root.style.setProperty('--' + key, color);
    }
  }
  function post(message) {
    if (typeof window.opencode?.postMessage === 'function') window.opencode.postMessage(message);
    else (window.__messages ??= []).push(message);
  }
  function fraction(n, low, high) {
    if (high === low) return 0.5;
    if (Number.isFinite(high - low)) return (n - low) / (high - low);
    return (n / 2 - low / 2) / (high / 2 - low / 2);
  }
  applyTheme(theme);
  el('label').textContent = field.label;
  el('alt').textContent = altText;
  el('min').textContent = min;
  el('max').textContent = max;
  brush.setAttribute('aria-label', field.label);
  brush.setAttribute('aria-valuemin', min);
  brush.setAttribute('aria-valuemax', max);
  const low = Math.min(...points), high = Math.max(...points);
  const line = points.map((point, i) => (100 * i / (points.length - 1)) + ',' + (98 - 96 * fraction(point, low, high))).join(' ');
  document.querySelector('polyline').setAttribute('points', line);
  document.querySelector('polygon').setAttribute('points', '0,100 ' + line + ' 100,100');

  let value;
  function setValue(raw, notify = false) {
    if (typeof raw !== 'number' || Number.isNaN(raw)) return;
    const clamped = Math.min(max, Math.max(min, raw));
    const snapped = Math.round((clamped - min) / step) * step + min;
    const next = Math.min(max, Math.max(min, Number(snapped.toFixed(6))));
    if (next === value) return;
    value = next;
    el('marker').style.left = fraction(value, min, max) * 100 + '%';
    el('value').textContent = value + unit;
    brush.setAttribute('aria-valuenow', value);
    brush.setAttribute('aria-valuetext', value + unit);
    if (notify) post({ type: 'change', field: field.id, value });
  }
  setValue(Number.isFinite(initial) ? initial : field.value);
  function drag(event) {
    const box = plot.getBoundingClientRect();
    const t = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
    setValue(min * (1 - t) + max * t, true);
  }
  brush.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    brush.focus();
    brush.setPointerCapture(event.pointerId);
    drag(event);
  };
  brush.onpointermove = event => { if (brush.hasPointerCapture(event.pointerId)) drag(event); };
  brush.onkeydown = event => {
    let next;
    switch (event.key) {
      case 'ArrowLeft': next = value - step; break;
      case 'ArrowRight': next = value + step; break;
      case 'PageDown': next = value - 10 * step; break;
      case 'PageUp': next = value + 10 * step; break;
      case 'Home': next = min; break;
      case 'End': next = max; break;
      default: return;
    }
    event.preventDefault();
    setValue(next, true);
  };
  window.addEventListener('opencode:message', ({ detail }) => {
    if (detail?.type === 'init' || detail?.type === 'update') {
      if (detail.type === 'init' && detail.theme) applyTheme(detail.theme);
      const next = detail.values?.[field.id];
      if (Number.isFinite(next)) setValue(next);
    } else if (detail?.type === 'ack') {
      const ack = el('ack');
      ack.dataset.ok = String(detail.ok);
      ack.textContent = (detail.ok ? '✓ ' : '✗ ') + (typeof detail.message === 'string' ? detail.message.slice(0, 200) : '');
    }
  });
  post({ type: 'ready' });
  let lastHeight;
  new ResizeObserver(([entry]) => {
    const height = Math.min(360, Math.max(64, Math.ceil(entry.target.getBoundingClientRect().height)));
    if (height !== lastHeight) post({ type: 'height', height });
    lastHeight = height;
  }).observe(document.querySelector('main'));
})();
</script></body></html>`;
}
