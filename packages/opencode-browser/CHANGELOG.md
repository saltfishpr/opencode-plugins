# @saltfishpr/opencode-browser

## 0.2.1

### Patch Changes

- 8879cfc: When a subagent opens a new browser tab, notify only the affected ancestor sessions once with a silent notice instead of repeatedly rewriting instruction snapshots on open, navigate, close, or tab reconciliation. The notice is injected on the next step with an idempotent ID and metadata without waking idle sessions, and legacy `opencode-browser.subagent-tabs` instruction entries are cleaned up automatically.

## 0.2.0

### Minor Changes

- 179c1a1: 新增 `opencode-browser`，把 Desktop Browser 能力开放给原生 subagent 与外部 ACP Agent，支持兄弟会话标签页隔离、零唤醒父会话通知与工作区文件访问校验。
