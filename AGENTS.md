# AGENTS.md

本文件记录仓库级约定。每个包的 `AGENTS.md` 和 README 记录该包自己的实现细节与使用方式。

## 命令

```sh
pnpm install
pnpm typecheck
pnpm build
pnpm format
pnpm format:check
pnpm --filter @saltfishpr/opencode-footer dev
```

根目录命令通过 `pnpm -r` 覆盖所有包。单个包的 `typecheck`、`build`、`dev` 仍可在包目录内运行。

## 结构

- `packages/*` 是独立发布的包，包名统一为 `@saltfishpr/opencode-*`。不要修改包名或插件 id，二者都影响用户的配置、设置键和命令 id。
- 共享依赖版本只写在 `pnpm-workspace.yaml` 的 `catalog` 中，包的 `package.json` 使用 `"catalog:"`。不要在包内写具体版本号。
- `dist/gui-experimental.cjs` 是构建产物，提交进仓库供 Git 安装和本地目录加载直接使用。通过 `pnpm build` 更新，不要直接编辑。
- footer、navigation-rail、project-sessions 原本只有 GUI 入口，现在额外提供一个只声明 id 的 server 入口。该入口不要添加任何逻辑。
- 包的 `exports`、`files`、`publishConfig` 决定发布内容，修改时同时确认 GUI 入口和 server 入口都能被打包。

## 变更与发布

- 影响已发布包的行为变更，提交 PR 时附带 changeset：`pnpm changeset`。
- 版本和 CHANGELOG 由 changesets 维护，不要手动改 `package.json` 的 version。
- 发布由 `.github/workflows/release.yml` 通过 npm trusted publishing（OIDC）完成，仓库不保存 npm token。trusted publisher 的 workflow 文件名必须是 `release.yml`。
- 只有新包的首次 bootstrap 需要在本机交互式登录后手动 `pnpm publish`；之后的版本不要在本机发布。

## 约定

- `README.md` 面向使用者，记录功能、安装、配置和限制；`AGENTS.md` 面向开发者。
- 未经要求不新增单元测试。
- 提交信息使用 Conventional Commits（`feat:`、`fix:`、`chore:` 等）。
