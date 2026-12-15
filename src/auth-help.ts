/** Refresh Token 是 alipan-rt-mcp 的必填项。这里集中放获取方式，供启动错误、工具响应与文档引用。 */
export const AUTH_HELP = {
  refresh_token_required: true,
  get_refresh_token_url: 'https://alistgo.com/zh/tool/aliyundrive/request.html',
  guide_url: 'https://alistgo.com/zh/guide/drivers/aliyundrive_open.html',
  developer_platform_url: 'https://www.alipan.com/developer',
  init_command: 'alipan-rt auth init',
  env_names: ['ALIPAN_RT', 'ALIPAN_RT_FILE'],
} as const;

export function missingRefreshTokenMessage(): string {
  return [
    'alipan-rt-mcp: 缺少必需的 Refresh Token（RT），已拒绝启动。',
    '获取 RT: https://alistgo.com/zh/tool/aliyundrive/request.html',
    '  （用 AList 授权工具扫码登录阿里云盘 → 复制 Refresh Token）',
    '设置: export ALIPAN_RT_FILE=/path/to/rt  （推荐，文件 0600）',
    '      或 export ALIPAN_RT=<refresh_token>',
    '      或运行 alipan-rt auth init（隐藏输入）',
    '指南: https://alistgo.com/zh/guide/drivers/aliyundrive_open.html',
    '',
  ].join('\n');
}
