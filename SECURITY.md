# Security Policy

## 设计原则

Prism Studio 以本地优先（local-first）为原则：

- 不包含任何 API Key、Token 或硬编码凭据。
- 不收集、不上传用户图片或使用数据，不包含遥测 / 统计上报。
- 内置 MCP Server 与 Python 侧车仅监听 `127.0.0.1`，不对外网暴露。
- 侧车请求必须携带 `X-Prism-Token`（每次启动随机生成的 32 字节令牌）。
- Electron 渲染进程启用 `contextIsolation`、禁用 `nodeIntegration` 并保持 `webSecurity`。
- 读取本地媒体资源时仅接受白名单文件名，防止路径穿越。
- 模型权重按需从 `sidecar/models.json` 中的官方地址下载，仓库不内置权重。

## 报告安全问题

如果你发现潜在的安全问题，请不要直接公开提交 Issue。请通过 GitHub 仓库的 Security Advisories（私密漏洞报告）或联系维护者私下反馈，并尽量附上复现步骤与影响范围。

我们会尽快确认并修复，在修复发布后再公开细节。感谢你的帮助。
