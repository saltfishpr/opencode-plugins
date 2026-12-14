import { createKeyed, Plugin, Slot, Store, Style } from "@opencode/plugin/gui";
import { Schema } from "effect";
import { createMemo, createSignal, onCleanup, Show } from "solid-js";

import { CACHE_TTL_MS, Quota, type Balance, type QuotaSnapshot } from "./rpc";

const Selection = Schema.Struct({
  window: Schema.optionalKey(Schema.String),
  currency: Schema.optionalKey(Schema.String),
});

export default Plugin.define({
  stores: {
    selection: Store.global(Selection, {}),
  },
  i18n: {
    en: {
      week: "week",
      month: "month",
      premium: "Premium",
      chat: "Chat",
      remaining: "Subscription remaining",
      balance: "API key balance",
      resets: "Resets",
      failed: "Read failed",
      retry: "Click to retry",
    },
    zh: {
      week: "周",
      month: "月",
      premium: "高级",
      chat: "聊天",
      remaining: "订阅剩余额度",
      balance: "API key 余额",
      resets: "重置时间",
      failed: "读取失败",
      retry: "点击重试",
    },
  },
  setup(ctx) {
    // Match gui-plugins/src/context/indicator.tsx in OpenCode 2.2.5; the SDK Button has no style prop.
    ctx.add(
      Style,
      `
      [data-component="button-v2"].quota-monitor-button {
        flex-shrink: 0;
        padding: 0 6px;
        color: var(--v2-text-text-faint);
      }
      .quota-monitor-button:active > span {
        color: var(--v2-text-text-muted);
      }
    `,
    );
    ctx.add(Slot, {
      at: "session.header",
      order: 5,
      render(input) {
        const [snapshot, setSnapshot] = createSignal<QuotaSnapshot | null>(null);
        const [busy, setBusy] = createSignal(false);
        const [failed, setFailed] = createSignal<string>();
        let refresh = () => {};
        createKeyed(
          () => {
            if (!input.active) return;
            const providerID = input.screen.composer.model()?.providerID;
            if (!providerID) return;
            return { client: input.session.server.client, location: input.session.location, providerID };
          },
          (target) => {
            const controller = new AbortController();
            let timer: ReturnType<typeof setTimeout> | undefined;
            refresh = async () => {
              if (busy()) return;
              clearTimeout(timer);
              setBusy(true);
              let delay = CACHE_TTL_MS;
              try {
                const value = await target.client
                  .rpc(Quota)
                  .read({ providerID: target.providerID }, { location: target.location, signal: controller.signal });
                if (!controller.signal.aborted) {
                  const age = value ? Date.now() - value.updatedAt : 0;
                  if (age >= 0 && age < CACHE_TTL_MS) delay = Math.max(1000, CACHE_TTL_MS - age);
                  setSnapshot(value);
                  setFailed(undefined);
                }
              } catch (error) {
                // Keep the last successful snapshot so a transient failure only marks the value as stale.
                if (!controller.signal.aborted) setFailed(failureMessage(error));
              } finally {
                if (!controller.signal.aborted) {
                  setBusy(false);
                  timer = setTimeout(() => void refresh(), delay);
                }
              }
            };
            void refresh();
            onCleanup(() => {
              controller.abort();
              clearTimeout(timer);
              setSnapshot(null);
              setBusy(false);
              setFailed(undefined);
              refresh = () => {};
            });
          },
          { equals: (a, b) => a.client === b.client && a.location === b.location && a.providerID === b.providerID },
        );

        const label = (value: string) => (["week", "month", "premium", "chat"].includes(value) ? ctx.t(value) : value);
        const formatBalance = (value: Balance) =>
          new Intl.NumberFormat(ctx.locale.locale(), {
            style: "currency",
            currency: value.currency,
          }).format(value.remaining);
        const visibleWindow = createMemo(() => {
          const quota = snapshot();
          if (quota?.mode !== "subscription" || !quota.windows.length) return;
          return (
            quota.windows.find((item) => item.label === ctx.stores.selection.value.window) ??
            quota.windows.reduce((a, b) => (a.remaining <= b.remaining ? a : b))
          );
        });
        const visibleBalance = createMemo(() => {
          const quota = snapshot();
          if (quota?.mode !== "balance" || !quota.balances.length) return;
          return (
            quota.balances.find((item) => item.currency === ctx.stores.selection.value.currency) ?? quota.balances[0]
          );
        });
        const display = () => {
          const quota = snapshot();
          if (!quota) return failed() ? "!" : "";
          if (quota.mode === "balance") {
            const balance = visibleBalance();
            return balance ? formatBalance(balance) : "";
          }
          const item = visibleWindow();
          return item ? `${label(item.label)} ${Math.floor(item.remaining)}%` : "";
        };
        const title = () => {
          const quota = snapshot();
          let value = "";
          if (quota?.mode === "balance") {
            const balance = visibleBalance();
            value = balance ? `${ctx.t("balance")}\n${formatBalance(balance)}` : "";
          } else if (quota) {
            const resetsAt = visibleWindow()?.resetsAt;
            value = [
              ctx.t("remaining"),
              resetsAt ? `${ctx.t("resets")} ${new Date(resetsAt).toLocaleString(ctx.locale.locale())}` : "",
            ]
              .filter(Boolean)
              .join("\n");
          }
          const failure = failed();
          return [value, failure ? `${ctx.t("failed")}: ${failure}\n${ctx.t("retry")}` : ""].filter(Boolean).join("\n");
        };

        return (
          <Show when={display()}>
            <ctx.ui.Tooltip placement="bottom" value={<span style={{ "white-space": "pre-line" }}>{title()}</span>}>
              <ctx.ui.Button
                variant="ghost-muted"
                class="quota-monitor-button"
                onClick={() => {
                  if (failed()) {
                    void refresh();
                    return;
                  }
                  const quota = snapshot();
                  if (quota?.mode === "balance") {
                    if (quota.balances.length > 1) {
                      const current = visibleBalance();
                      const index = quota.balances.findIndex((item) => item.currency === current?.currency);
                      const next = quota.balances[(index + 1) % quota.balances.length];
                      ctx.stores.selection.update((draft) => {
                        draft.currency = next.currency;
                      });
                    }
                    return;
                  }
                  if (quota?.mode !== "subscription" || !quota.windows.length) return;
                  const index = quota.windows.findIndex((item) => item.label === visibleWindow()?.label);
                  const next = quota.windows[(index + 1) % quota.windows.length];
                  ctx.stores.selection.update((draft) => {
                    draft.window = next.label;
                  });
                }}
              >
                <span
                  style={{
                    display: "flex",
                    "align-items": "center",
                    gap: "8px",
                    "white-space": "nowrap",
                  }}
                >
                  <Show when={visibleWindow()} keyed fallback={<ctx.ui.Icon name="credit-card" />}>
                    {(item) => (
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 14 14"
                        fill="none"
                        data-component="progress-circle"
                        data-appearance="compact"
                        aria-hidden="true"
                      >
                        <circle cx="7" cy="7" r="6.25" stroke-width="1.5" data-slot="progress-circle-background" />
                        <circle
                          cx="7"
                          cy="7"
                          r="6.25"
                          stroke-width="1.5"
                          data-slot="progress-circle-progress"
                          stroke-dasharray={`${2 * Math.PI * 6.25}`}
                          stroke-dashoffset={2 * Math.PI * 6.25 * (1 - item.remaining / 100)}
                        />
                      </svg>
                    )}
                  </Show>
                  {display()}
                </span>
              </ctx.ui.Button>
            </ctx.ui.Tooltip>
          </Show>
        );
      },
    });
  },
});

function failureMessage(error: unknown) {
  if (error !== null && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}
