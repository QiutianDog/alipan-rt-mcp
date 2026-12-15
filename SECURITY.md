# Security Policy

## 报告漏洞

请不要在公开 issue 中贴出 Refresh Token、Access Token、Cookie 或完整的签名 URL。
请使用 GitHub Security Advisories 私密报告（仓库 → Security → Report a vulnerability）。

## 凭证边界

- `ALIPAN_RT` / `ALIPAN_RT_FILE` 仅由 MCP 服务端进程读取。
- `auth_status` 不返回任何令牌；日志只记录状态码、错误码、任务 ID。
- 不要将 RT 发到聊天、命令行参数或 `config.json`。
- 若 RT 泄露，请立即在阿里云盘授权管理中撤销并重新授权。
