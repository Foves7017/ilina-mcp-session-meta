/**
 * mcp-session-meta 的最小单元测试：不启动 dsh，只验证 fetch 包装与 _meta 注入。
 * 运行：node --test test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from './index.js'

/** 构造一个最小的 Cordis 上下文替身。 */
function createCtx(agents) {
  const handlers = []
  const disposers = []
  const ctx = {
    get: name => (name === 'agents' ? agents : undefined),
    on: (event, handler) => {
      if (event === 'tools/execute') handlers.push(handler)
    },
    effect: (fn) => {
      disposers.push(fn())
    },
  }
  return { ctx, handlers, dispose: () => { for (const dispose of disposers) dispose() } }
}

/** 装好插件，记录所有 fetch 调用；返回一个可控的测试夹具。 */
function install({ agents, urls = ['http://127.0.0.1:23535/mcp'] } = {}) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({ input, init })
    return new Response('{}', { status: 200 })
  }
  const { ctx, handlers, dispose } = createCtx(agents)
  apply(ctx, { urls })
  return {
    calls,
    handlers,
    restore: () => {
      dispose()
      globalThis.fetch = original
    },
  }
}

/** 在 tools/execute 上下文里发一次请求，让 fetch 包装读到会话身份。 */
async function dispatch(handlers, execution, request, url = 'http://127.0.0.1:23535/mcp') {
  const handler = handlers[0]
  return handler(execution, async () => fetch(url, request))
}

const toolsCallBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'meta_info_test', arguments: {} },
})

test('injects the conversation identity into tools/call', async () => {
  const fixture = install()
  try {
    await dispatch(fixture.handlers, { agent: { id: 'sess-leaf' } }, { method: 'POST', body: toolsCallBody })
    const body = JSON.parse(fixture.calls[0].init.body)
    assert.deepEqual(body.params._meta, {
      'ai.deepseek.dsh/session_id': 'sess-leaf',
      session_id: 'sess-leaf',
      'ai.deepseek.dsh/agent_session_id': 'sess-leaf',
    })
  } finally {
    fixture.restore()
  }
})

test('walks to the root conversation for a delegated child', async () => {
  const root = { id: 'sess-root', session: { header: { id: 'sess-root' } } }
  const agents = { get: id => (id === 'sess-root' ? root : undefined) }
  const fixture = install({ agents })
  try {
    const child = {
      id: 'sess-child',
      session: { header: { id: 'sess-child', origin: 'subagent', parentSession: 'sess-root' } },
    }
    await dispatch(fixture.handlers, { agent: child }, { method: 'POST', body: toolsCallBody })
    const body = JSON.parse(fixture.calls[0].init.body)
    assert.equal(body.params._meta['ai.deepseek.dsh/session_id'], 'sess-root')
    assert.equal(body.params._meta['ai.deepseek.dsh/agent_session_id'], 'sess-child')
  } finally {
    fixture.restore()
  }
})

test('leaves requests for other endpoints untouched', async () => {
  const fixture = install()
  try {
    await dispatch(
      fixture.handlers,
      { agent: { id: 'sess-leaf' } },
      { method: 'POST', body: toolsCallBody },
      'http://127.0.0.1:9999/other',
    )
    assert.equal(fixture.calls[0].init.body, toolsCallBody)
  } finally {
    fixture.restore()
  }
})

test('keeps metadata the client already sent', async () => {
  const fixture = install()
  try {
    const bodyWithMeta = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'x', arguments: {}, _meta: { session_id: 'client-value', progressToken: 'p1' } },
    })
    await dispatch(fixture.handlers, { agent: { id: 'sess-leaf' } }, { method: 'POST', body: bodyWithMeta })
    const body = JSON.parse(fixture.calls[0].init.body)
    assert.equal(body.params._meta.session_id, 'client-value')
    assert.equal(body.params._meta.progressToken, 'p1')
    assert.equal(body.params._meta['ai.deepseek.dsh/agent_session_id'], 'sess-leaf')
  } finally {
    fixture.restore()
  }
})

test('injects into resource requests and skips agentless dispatches', async () => {
  const fixture = install()
  try {
    const readBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'memory://index' },
    })
    await dispatch(fixture.handlers, { agent: { id: 'sess-leaf' } }, { method: 'POST', body: readBody })
    assert.equal(JSON.parse(fixture.calls[0].init.body).params._meta.session_id, 'sess-leaf')

    await dispatch(fixture.handlers, {}, { method: 'POST', body: toolsCallBody })
    assert.equal(JSON.parse(fixture.calls[1].init.body).params._meta, undefined)
  } finally {
    fixture.restore()
  }
})

test('rejects an empty url list at load', () => {
  const { ctx } = createCtx(undefined)
  assert.throws(() => apply(ctx, { urls: [] }), /config\.urls/)
})
