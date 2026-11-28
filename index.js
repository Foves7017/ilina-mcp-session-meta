/**
 * mcp-session-meta —— 让 dsh 的 MCP 请求带上「当前对话」的身份。
 *
 * 背景：`@deepseek-ai/dsh-mcp-client` 只有在源码里打开 `sessionContext` 才会填
 * `params._meta`；已打包的桌面端没有这个开关，而 mcp-client 没有插件可达的钩子。
 * 所以这里从**传输层外面**补：MCP 的 Streamable HTTP 传输在发送时使用全局
 * `fetch`（`this._fetch ?? fetch`），我们包一层，把会话键塞进 JSON-RPC 的
 * `params._meta`。
 *
 * 生效条件（缺一不可）：
 *   1. 调用发生在 `tools/execute` 之内（这样才有 Agent/会话上下文）；
 *   2. 请求发往 `config.urls` 里列出的端点；
 *   3. 方法是 POST，body 是可以解析的 JSON-RPC。
 *
 * 这是过渡件。等 dsh 的 `sessionContext` 进了桌面端，把它卸掉。
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** Cordis 插件名（诊断用）。 */
export const name = 'mcp-session-meta'

/** 只需要工具注册表；`agents` 是可选的根会话查找来源。 */
export const inject = ['tools']

/** 键：根对话，自有命名空间。 */
const NAMESPACE_KEY = 'ai.deepseek.dsh/session_id'
/** 键：根对话，通用裸键（对齐其他 MCP 客户端）。 */
const GENERIC_KEY = 'session_id'
/** 键：执行本次调用的叶 Agent。 */
const AGENT_KEY = 'ai.deepseek.dsh/agent_session_id'

/** 每次工具调用期间暂存当前对话身份，供 fetch 包装读取。 */
const storage = new AsyncLocalStorage()

/**
 * 沿 subagent 链回溯到发起委派的对话。
 * fork 出的会话是独立对话，不回溯；父 Agent 已不在注册表时停在当前会话。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文（用于可选地查 agents）
 * @param {object} agent 执行本次调用的 Agent
 * @returns {string} 根会话 id
 */
function rootSessionId(ctx, agent) {
  let current = agent
  const seen = new Set()
  for (;;) {
    const header = current?.session?.header
    const parentId = header?.origin === 'subagent' ? header.parentSession : undefined
    if (parentId === undefined || seen.has(parentId)) return String(current.id)
    seen.add(parentId)
    const parent = ctx.get('agents')?.get?.(parentId)
    if (parent === undefined) return String(current.id)
    current = parent
  }
}

/**
 * 构造本次调用的会话元数据。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {object} execution 工具执行记录（`ToolExecution`）
 * @returns {Record<string, string> | undefined} 无 Agent 时返回 undefined
 */
function sessionMeta(ctx, execution) {
  const agent = execution?.agent
  if (agent === undefined) return undefined
  const root = rootSessionId(ctx, agent)
  return {
    [NAMESPACE_KEY]: root,
    [GENERIC_KEY]: root,
    [AGENT_KEY]: String(agent.id),
  }
}

/** 从 fetch 的第一个参数里取出 URL 字符串。 */
function urlOf(input) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (input !== null && typeof input === 'object' && typeof input.url === 'string') return input.url
  return ''
}

/**
 * 把一个 JSON-RPC body 里的 `tools/call` / `resources/*` 补上 `_meta`。
 * 已经存在的键优先（这样 dsh 自带会话键时本插件自动退场）。
 * @param {string} body 原始请求体
 * @param {Record<string, string>} meta 要补的键
 * @returns {string | undefined} 需要替换时返回新 body，否则 undefined
 */
function injectIntoBody(body, meta) {
  let payload
  try {
    payload = JSON.parse(body)
  } catch {
    return undefined
  }
  const messages = Array.isArray(payload) ? payload : [payload]
  let changed = false
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const method = message.method
    if (typeof method !== 'string') continue
    if (method !== 'tools/call' && !method.startsWith('resources/')) continue
    const params = message.params
    if (params === null || typeof params !== 'object' || Array.isArray(params)) continue
    if (params._meta !== undefined && params._meta !== null && typeof params._meta !== 'object') continue
    params._meta = { ...meta, ...(params._meta ?? {}) }
    changed = true
  }
  return changed ? JSON.stringify(payload) : undefined
}

/**
 * 注册插件。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {{ urls?: string[] }} config 要拦截的 MCP 端点前缀
 */
export function apply(ctx, config) {
  const urls = Array.isArray(config?.urls) ? config.urls.filter(url => typeof url === 'string' && url.length > 0) : []
  if (urls.length === 0) {
    throw new Error('mcp-session-meta: config.urls must list at least one MCP endpoint prefix')
  }

  // 工具执行期间标记当前对话；没有 Agent 的调度直接放行。
  ctx.on('tools/execute', (execution, next) => {
    const meta = sessionMeta(ctx, execution)
    return meta === undefined ? next() : storage.run(meta, () => next())
  })

  const original = globalThis.fetch
  const patched = async (input, init) => {
    const meta = storage.getStore()
    if (meta === undefined) return original(input, init)
    const url = urlOf(input)
    if (url === '' || !urls.some(prefix => url.startsWith(prefix))) return original(input, init)
    if ((init?.method ?? 'GET').toUpperCase() !== 'POST' || typeof init?.body !== 'string') {
      return original(input, init)
    }
    const body = injectIntoBody(init.body, meta)
    return body === undefined ? original(input, init) : original(input, { ...init, body })
  }

  ctx.effect(() => {
    globalThis.fetch = patched
    return () => {
      // 只恢复自己装上的那一层，避免踩掉后来者的 patch。
      if (globalThis.fetch === patched) globalThis.fetch = original
    }
  }, 'mcp-session-meta.fetch')
}
