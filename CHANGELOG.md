# Changelog

本项目的格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.1.1] - 2026-12-23

### Fixed

- 下载流与 API 请求超时分离：持续传输不再受 API 超时的整体截止影响；新增可配置的下载空闲超时（默认 60 秒）与可选总时限（默认关闭）。
- 下载传输期间限频保存进度，任务状态可反映已写入的字节数。
- 下载重试保留已有临时文件，校验远端身份后使用 `Range` 续传；检查返回范围，不支持续传时安全地从头下载，避免拼接不同版本。
- 下载大小和可比远端摘要均匹配才标为 `VERIFIED`；缺少可比摘要标为 `SIZE_ONLY`；摘要不匹配进入 `NEEDS_REVIEW`，不发布最终文件。
- 下载流失败时清理读写资源并保留可重试的临时文件，避免流错误悬挂或进程退出。
- 下载校验完成后发布最终文件，拒绝覆盖已存在的目标文件，包括发布时出现的同名文件。

## [0.1.0] - 2026-12-15

### Added

- `alipan-rt-mcp` MCP stdio server（server id `alipan-rt`），工具统一 `alipan_` 前缀。
- 授权：`ALIPAN_RT` / `ALIPAN_RT_FILE` **必填**（缺失拒绝启动 exit 2）；`ALIPAN_RT_FILE` 0600 原子轮换；AT 仅内存缓存，单飞刷新；`AUTH_REQUIRED`；`alipan_auth_status` 返回获取 RT 的 help URL；`alipan-rt auth help`。
- 文档 `docs/auth.md`：RT 获取地址（AList 授权工具）与 RT→AT 方案调研（AList 托管、官方开放平台自有应用 OAuth、PDS、旧网页端 API）。
- 阿里云盘 OpenAPI 客户端：`getDriveInfo`、`openFile/list`、`openFile/create`、`openFile/getUploadUrl`、`openFile/complete`、`openFile/getDownloadUrl`、`openFile/recyclebin/trash`、`openFile/move`。
- 13 个 MCP 工具：auth_status / list / search / mkdir / upload / download / move / delete / trash_preview / trash / job_status / job_retry / job_list。
- SQLite 作业队列 + JobRunner；顺序分片上传（`part_concurrency` 默认 1，实测乱序 400 PartNotSequential）；断点续传（按 job 保存分片状态，重启恢复）。
- 下载到本地 `.part` 临时文件再 `COPYFILE_EXCL` 发布；上传后重新列目录按 `content_hash` 校验（无摘要为 `SIZE_ONLY`）。
- 回收站两段式：`alipan_trash_preview` 签发短期一次性 `operation_id`，`alipan_trash` 消费并复核身份。
- 离线测试：vitest 24 项；mock 阿里云盘 HTTP 服务；启动必填 RT 测试。
- 真实云端验证：`test/1.txt`（0 字节）→ `/Test/1.txt`；`test/2.txt`（200,000,000 字符）分片上传与断点续传。
- 工程化：TypeScript strict、ESM、npm files whitelist、MIT LICENSE、GitHub Actions CI、Issue/PR 模板。

### Notes

- 不含 qBittorrent 联动，也不含分享（share）功能。
