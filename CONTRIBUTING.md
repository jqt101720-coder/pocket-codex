# 参与开发

在 Windows 上使用 Node.js 22 或更高版本。从仓库根目录运行以下命令。

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run check
npm.cmd test
npm.cmd start -- --no-browser
```

## 代码结构

| 文件 | 职责 |
| --- | --- |
| `start.cmd`、`launch.mjs` | 依赖检测、启动和已运行实例检查 |
| `server.mjs` | 两个 HTTP 服务、浏览器配对、项目范围、WebSocket 通知 |
| `codex.mjs` | 本机 Codex App Server 进程、JSON-RPC、模型设置和会话 |
| `tunnel.mjs`、`gateway.mjs` | Windows 令牌保护、ngrok SDK 子进程和连接状态 |
| `public/` | 电脑控制台与手机界面，不需要额外的前端构建 |
| `test/` | Node 内置测试框架、临时配置与模拟服务 |

自动化测试不使用个人会话或真实公网隧道。提交前运行语法检查和测试。修改登录流程时覆盖未经授权的请求、过期授权和撤销设备。修改会话逻辑时验证手机不能指定未开放的工作目录，也不能通过请求覆盖沙盒策略。

进行手动验证时请使用独立测试目录。先测试本机试聊，再按需要通过本人账号验证手机配对。执行结束后撤销测试设备并断开公网。禁止提交个人配置、任务文件、真实隧道地址或可用的登录信息。

欢迎提交小范围、可复现的修改。请在变更说明中列出改动目的、验证方法和兼容性影响。
