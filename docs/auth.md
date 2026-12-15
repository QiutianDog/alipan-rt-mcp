# 阿里云盘授权与 Refresh Token 获取

`alipan-rt-mcp` 使用 **Refresh Token（RT）** 换取短期 Access Token（AT）来访问阿里云盘。
RT 是必填项：没有 `ALIPAN_RT_FILE` 或 `ALIPAN_RT` 时服务会拒绝启动。

## 推荐：AList 授权工具（一键获取）

1. 打开 <https://alistgo.com/zh/tool/aliyundrive/request.html>
2. 按页面提示登录 / 扫码授权阿里云盘，核对账号与授权权限
3. 复制页面给出的 **Refresh Token**
4. 用 `alipan-rt auth init` 保存（隐藏输入，写入 `~/.alipan-rt-mcp/rt`，权限 600）：

```bash
export ALIPAN_RT_HOME="$HOME/.alipan-rt-mcp"
alipan-rt auth init
export ALIPAN_RT_FILE="$HOME/.alipan-rt-mcp/rt"
```

也可以自己把 RT 写进一个普通文本文件：文件里只有一行 RT 即可，然后让 `ALIPAN_RT_FILE` 指向它。
建议 `chmod 600`。不要用聊天消息、命令行参数或 `config.json` 传 RT；`ALIPAN_RT` 只作为不落盘的替代。

> 说明：AList 授权工具会经第三方中转换取 AT，AList 文档也写明该令牌仅限 AList 使用。
> 如果不希望第三方接触 RT，可以用下面的「自己的开放平台应用」方式。

## 可选：自己的阿里云盘开放平台应用

1. 在 <https://www.alipan.com/developer> 申请成为阿里云盘开放平台开发者并创建应用
2. 拿到应用的 `client_id` / `client_secret`，配置好回调地址，按 OAuth 2.0 授权码流程取得应用签发的 Refresh Token
3. 设置环境变量：

```bash
ALIPAN_RT_TOKEN_URL=https://openapi.alipan.com/oauth/access_token
ALIPAN_CLIENT_ID=你的client_id
ALIPAN_CLIENT_SECRET=你的client_secret
ALIPAN_RT_FILE=/path/to/rt
```

这是唯一官方的授权方式；开发者入驻和审核有门槛。该路径尚未用真实自有应用实测。

## 其他说明

- 获取到的 RT 与具体授权应用绑定，不能把不同应用的 RT/client 混用。
- 授权被撤销（阿里云盘 App → 隐私设置 → 授权管理）后旧 RT 立即失效，需要重新获取。
- 不要使用来历不明的“刷新接口”或在网页 DevTools 里抓的旧版 Token：它们不是官方授权，随时可能失效。
- RT 轮换后（响应返回新的 `refresh_token`），`alipan-rt-mcp` 会原子写回 `ALIPAN_RT_FILE` 指定的文件。
- 相关文档：<https://alistgo.com/zh/guide/drivers/aliyundrive_open.html>
  与 <https://www.alipan.com/developer>
