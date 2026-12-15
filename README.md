# alipan-rt-mcp

阿里云盘 MCP 服务器：让你的 AI 助手直接管理你的阿里云盘文件 —— 浏览目录、搜索、上传、下载、移动、回收站。

- 基于 MCP stdio 协议，可接入 Magpie、Claude Desktop、Cursor 等任何支持 MCP 的客户端。
- 本服务只负责「阿里云盘 ↔ 本地文件」，不包含 qBittorrent 联动或分享功能。

## 能做什么

- 查看目录、递归搜索文件名
- 上传本地文件（大文件自动分片，支持断点续传）
- 下载到本地并校验
- 移动 / 重命名
- 移入回收站（带确认步骤，防误删）
- 查看上传 / 下载任务的状态与进度

## 开始使用

需要 **Node.js 22.5 或更高版本**（`node -v` 确认）。

### 1. 获取并保存 Refresh Token（必填）

Refresh Token（RT）是这个服务**必填**的凭据，没有它无法使用。

1. 打开 <https://alistgo.com/zh/tool/aliyundrive/request.html>
2. 按页面提示登录 / 扫码授权阿里云盘
3. 复制页面给出的 **Refresh Token**

保存到本机（推荐）：

```bash
npm install -g alipan-rt-mcp
alipan-rt auth init        # 隐藏输入 RT，保存到 ~/.alipan-rt-mcp/rt（权限 600）
export ALIPAN_RT_FILE="$HOME/.alipan-rt-mcp/rt"
```

也可以自己把 RT 写进一个只读权限的文件，再设置 `ALIPAN_RT_FILE` 指向它。
**不要**把 RT 发到聊天、命令行参数或 `config.json` 里。
更详细的认证说明与可选方案见 [docs/auth.md](docs/auth.md)。

> 未设置 `ALIPAN_RT_FILE` 或 `ALIPAN_RT` 时，`alipan-rt-mcp` 会**拒绝启动**（退出码 2）
> 并在错误信息里给出上面的获取地址。

### 2. 配置 MCP 客户端

常见客户端的 `mcpServers` 配置（Claude Desktop、Cursor 等）：

```json
{
  "mcpServers": {
    "alipan-rt": {
      "command": "npx",
      "args": ["-y", "alipan-rt-mcp"],
      "env": {
        "ALIPAN_RT_FILE": "/Users/you/.alipan-rt-mcp/rt"
      }
    }
  }
}
```

**Magpie**：新建 MCP 服务器 → 运行方式选「命令」→ 命令填 `npx -y alipan-rt-mcp` →
在「环境变量」里加一条 `ALIPAN_RT_FILE` → 选你的 Agent → 添加。

> 如果从源码运行，命令改成 `node /你的路径/alipan-rt-mcp/dist/bin.js`（先 `npm run build`）。

### 3. 开始对话

可以直接对 AI 说：

- “列出我阿里云盘 `/Test` 目录里的文件”
- “把 `/Users/me/photo.jpg` 上传到阿里云盘 `/照片/photo.jpg`”
- “下载 `/文档/a.pdf` 到本地 `/Users/me/Downloads/a.pdf`”
- “把 `/Test/old.txt` 改名为 `/Test/new.txt`”
- “把 `/Test/temp.txt` 移入回收站（先给我确认）”

## 工具

| 工具 | 作用 | 主要参数 |
|---|---|---|
| `alipan_auth_status` | 查看授权状态、剩余有效期、盘类型 | 无 |
| `alipan_list` | 列出目录内容 | `path?`、`cursor?`、`limit?` |
| `alipan_search` | 按名称搜索文件 | `query`、`path?`、`max_depth?`、`limit?` |
| `alipan_mkdir` | 新建目录 | `path` |
| `alipan_upload` | 上传本地文件 | `local_path`、`remote_path`、`dry_run?`、`wait?` |
| `alipan_download` | 下载文件到本地 | `remote_path`、`local_path?`、`wait?` |
| `alipan_move` | 移动 / 重命名 | `remote_path`、`destination_path`、`dry_run?` |
| `alipan_delete` | 移入回收站的第一步（返回确认 ID） | `remote_path` |
| `alipan_trash_preview` | 预览移入回收站的目标并返回确认 ID | `remote_path` |
| `alipan_trash` | 确认执行移入回收站 | `operation_id` |
| `alipan_job_status` | 查看任务状态、进度、校验结果 | `job_id` |
| `alipan_job_retry` | 重试失败的任务 | `job_id` |
| `alipan_job_list` | 列出最近的任务 | `limit?` |

上传、下载是异步任务：`alipan_upload` 返回 `job_id`，之后用 `alipan_job_status` 查看，直到状态为
`VERIFIED` 才算成功。`dry_run: true` 只预览，不产生上传。上传默认**拒绝覆盖**同名文件。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `ALIPAN_RT_FILE` | —（必填，二选一） | 存放 Refresh Token 的文件路径（推荐，权限 600） |
| `ALIPAN_RT` | —（必填，二选一） | Refresh Token 原文（只放内存，不落盘） |
| `ALIPAN_RT_HOME` | `~/.alipan-rt-mcp` | 数据目录：`state.sqlite`、`config.json`、默认 `rt` 文件 |
| `ALIPAN_RT_DRIVE` | `resource` | `resource`（资源库）或 `default`（默认盘） |
| `ALIPAN_RT_ALLOWED_SOURCE_ROOTS` | 当前目录 | 允许上传读取的本地目录，逗号分隔 |
| `ALIPAN_RT_DOWNLOAD_ROOT` | `$ALIPAN_RT_HOME/downloads` | 允许下载写入的本地目录 |
| `ALIPAN_RT_ALLOWED_REMOTE_ROOTS` | `/` | 允许访问的阿里云盘目录，逗号分隔 |
| `ALIPAN_RT_CHUNK_SIZE` | `16777216` | 分片大小（字节），16 MiB 起步 |
| `ALIPAN_RT_PART_CONCURRENCY` | `1` | 分片并发；请保持 1（服务端要求按顺序上传） |
| `ALIPAN_RT_DRY_RUN` | `true` | 未指定 `dry_run` 时上传的默认值 |
| `ALIPAN_RT_VERIFY` | `standard` | `standard` 或 `strong`（无摘要时下载复核 SHA-256） |
| `ALIPAN_RT_TIMEOUT_MS` | `30000` | API 请求超时（毫秒） |
| `ALIPAN_RT_TOKEN_URL` | `https://api.alistgo.com/alist/ali_open/token` | RT 换 Access Token 的地址 |
| `ALIPAN_CLIENT_ID` / `ALIPAN_CLIENT_SECRET` | 空 | 使用自己的阿里云盘开放平台应用时填写 |
| `ALIPAN_RT_LOG_LEVEL` | `info` | 日志级别 |

更多配置可写在 `$ALIPAN_RT_HOME/config.json`，字段示例见 [config.example.json](config.example.json)。

## 安全与隐私

- Refresh Token / Access Token 不会出现在工具返回值或日志中。
- Access Token 只放内存；Refresh Token 轮换后自动原子写回 `ALIPAN_RT_FILE`。
- 上传默认拒绝覆盖；删除只进回收站，必须先预览取得确认 `operation_id` 再确认，一次性有效。
- 本地读写只允许配置的目录（`ALIPAN_RT_ALLOWED_SOURCE_ROOTS` / `ALIPAN_RT_DOWNLOAD_ROOT`）。
- 日志只写 stderr，不写请求正文、签名 URL 或凭证。

## 常见问题

**启动后马上报错“缺少必需的 Refresh Token”**：没有设置 `ALIPAN_RT_FILE` / `ALIPAN_RT`，按「1. 获取并保存 Refresh Token」操作。

**`AUTH_REQUIRED`**：Refresh Token 过期或被撤销。重新去 <https://alistgo.com/zh/tool/aliyundrive/request.html> 获取并覆盖保存。

**上传提示 `CONFLICT`**：云端已有同名文件，服务不会覆盖。换个 `remote_path` 再试。

**为什么 Magpie 的 GitHub MCP 有“个人访问令牌”输入框，这个没有？**
那个输入框是 Magpie 为内置的 GitHub 远程连接器专门做的。通用的「新的 MCP 服务器」只有环境变量表单，
所以本服务用“**必填环境变量 + 未设置就拒绝启动**”来强制 Refresh Token（见上）。填在环境变量
`ALIPAN_RT_FILE` 里即可。

**如何切换账号**：换一份新的 `ALIPAN_RT_FILE` 文件，或改 `ALIPAN_RT_HOME` 的内容。旧授权请到
阿里云盘 App → 隐私设置 → 授权管理 中解除。

## 参与开发

见 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题见 [SECURITY.md](SECURITY.md)；版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## License

[MIT](LICENSE)
