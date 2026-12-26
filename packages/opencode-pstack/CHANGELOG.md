# @saltfishpr/opencode-pstack

## 0.2.1

### Patch Changes

- d2cafb5: Remove the `/poteto-mode on`, `off`, and `status` session-level persistent mode subcommands and their session instruction state. `/poteto-mode` now attaches the skill to the current message like other workflow commands; use the `Poteto` primary agent for always-on poteto-mode instructions.

## 0.2.0

### Minor Changes

- 99df8c4: 新增 `opencode-pstack`，把 Cursor 的 pstack 与 cursor-team-kit 工作流移植为 OpenCode 原生插件，提供 78 个内置 Skill、5 个原生 Agent、跨 Provider 多模型委派与 Desktop 角色模型配置页。

### Patch Changes

- Updated dependencies [179c1a1]
  - @saltfishpr/opencode-mailbox@0.2.0
