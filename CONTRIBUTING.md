# Contributing

欢迎提 issue / PR。

## 本地开发

```bash
nvm use                 # Node 22
npm ci
npm run typecheck
npm test
npm run build
```

## 约定

- TypeScript strict、ESM（`NodeNext`）。不要引入运行时之外的依赖。
- 所有 MCP 工具名必须 `alipan_` 前缀；新增工具要同时在 `test/e2e.test.ts` 的 tool surface 断言中登记。
- 任何 token 不得进入回复文本、工具参数、日志、测试夹具或提交历史。
- 新增路径必须经过 `normalizeRemotePath` + 允许根校验。
- 提交信息用 Conventional Commits（`feat:` / `fix:` / `docs:` / `test:` / `chore:`）。
- 行为变更请补测试与 CHANGELOG。

## 提交前检查清单

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `git status` 没有把 `.alipan-rt-home/`、`test/2.txt` 或任何凭证带进去
