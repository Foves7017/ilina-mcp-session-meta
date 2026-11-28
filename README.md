# dsh-plugin-mcp-session-meta

给 dsh 发出的 MCP 请求补上「当前对话」的身份：`tools/call` 与 `resources/*` 的
JSON-RPC `params._meta` 里会多出三个键。

它存在的理由：`@deepseek-ai/dsh-mcp-client` 的 `sessionContext` 目前只在源码里，
已打包的桌面端没有这个开关；而 mcp-client 没有插件可达的钩子，插件的唯一入口
在传输层外面——包一层全局 `fetch`。

> 过渡件。等 dsh 的 `sessionContext` 进入桌面端，卸载它。

## 写入的键

| `_meta` 键 | 值 |
|---|---|
| `ai.deepseek.dsh/session_id` | 根对话的 SessionId |
| `session_id` | 同一个 id，通用裸键 |
| `ai.deepseek.dsh/agent_session_id` | 执行本次调用的叶 Agent |

子 agent 会沿 `origin === 'subagent'` 的父链回溯到发起委派的对话；fork 出的会话
视为独立对话；父 Agent 已不在注册表时停在当前会话。客户端已经发过的同名键不会被
覆盖。

## 安装

这个包同时是 **bundle**（带 `cordis.patch.yml`）和 **插件**（`index.js`）。
从 GitHub 直接装：

```sh
dsh plugin --profile desktop add github:Richard2091/dsh-plugin-mcp-session-meta
```

也可以打开 Web 界面的 **Plugins** 页安装，spec 填同一条。
要锁死到某次提交，用 `github:Richard2091/dsh-plugin-mcp-session-meta#<完整 SHA>`。

包是纯 JavaScript，没有 `prepare` 构建脚本，安装时不会要求 pnpm 的 `allowBuilds` 授权。

安装是按 profile 生效的：桌面端用 `desktop` profile；源码启动的 Web 用 `web`。
在本地开发时，可以用 `link:` 装一份 checkout，改代码后重装或重启即可。

## 配置

安装后 bundle 的 patch 会插入一行插件：

```yaml
- insert:
    - id: mcp-session-meta
      name: 'dsh-plugin-mcp-session-meta'
      config:
        urls:
          - 'http://127.0.0.1:23535/mcp'
```

`urls` 是**端点前缀**，只有匹配这些前缀的请求才会补 `_meta`。换成你自己的 MCP
端点即可；留空会在加载时直接报错（而不是静默失效）。

## 验证

1. 在你的 MCP 服务端放一个回显工具（例如 `meta_info_test`，返回
   `str(ctx.request_context.meta)`）；
2. 重启 dsh（插件模块按 URL 缓存，改代码不重启不生效）；
3. 在对话里调用它，期望看到：

```python
{
  'ai.deepseek.dsh/session_id': '...',
  'session_id': '...',
  'ai.deepseek.dsh/agent_session_id': '...',
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  ...
}
```

只看到 `io.modelcontextprotocol/*` 三个键，说明请求没被拦截：检查 `urls` 是否
与端点完全一致（含 `/mcp` 路径）、方法是不是 POST、以及插件是否真的加载
（日志里找 `mcp-session-meta`）。

## 限制

- **只覆盖经过全局 `fetch` 的请求。** 若 dsh 将来给 MCP transport 注入自己的
  fetch，或改走别的 HTTP 客户端，这里就失效了。
- **依赖 `tools/execute` 提供上下文。** 不在工具执行内的 HTTP 请求（例如启动时
  的探测、资源订阅）不会被补键。
- **patch 全局 `fetch` 属于侵入式做法。** 只匹配配置的 URL 前缀；卸载时只恢复
  自己装上的那一层。
- **不处理 `Mcp-Param-*`**：那是 SEP-2243 的另一条通道，与这里无关。
- **stdio 传输不经过 fetch**，所以这个插件只能救 HTTP MCP；stdio 服务器要用
  会话身份，得走源码里的 `sessionContext` 或每对话一个子进程。

## 自测

```powershell
node --test test.mjs
```

六个用例覆盖：正常注入、子 agent 回溯、非目标端点、不覆盖已有键、资源请求、
空 `urls` 报错。

## 卸载

Plugin Manager 的 Plugins 页把 bundle 移除即可；CLI 用
`dsh plugin --profile desktop remove dsh-plugin-mcp-session-meta`。
