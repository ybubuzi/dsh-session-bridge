#!/usr/bin/env node
/**
 * 端到端回归测试：本地回环 RPC 桥 (`src/rpc.ts`) + 精简版 11 工具反重力 MCP (`scripts/agy-mcp-server.mjs`)。
 *
 * 覆盖：
 *  1. 安全边界：非回环 IP (403)、浏览器 Origin 头 (403)、错 Token (401)、`rpcBridge=false` (503)；
 *  2. 精简版 11 个 MCP 工具清单契约（确认已移除 favorite / monitor_* / 碎片化工具）；
 *  3. 四项新增高阶能力：
 *     - `dsh_fork`：原生分叉种子 (`isSeeded` + `inheritedEventCount`) + 新模型覆盖 + 续跑回复；
 *     - `dsh_model`：`list` 模型目录、`current` 读取、`switch` 校验（拦截 UNKNOWN_MODEL）与热切换；
 *     - `dsh_read`：`includeTools: true` 展开 `tool/call` 参数与 `tool/result` 输出 + `granularity: "segments"`；
 *     - `dsh_send` 离线自动唤醒 (`autoResumed: true`)、`dsh_status` 离线免唤醒快照、`dsh_archive` 三合一。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = mkdtempSync(join(tmpdir(), 'dsh-rpc-test-'))
process.env.DSH_HOME = HOME
process.on('exit', () => {
  try { rmSync(HOME, { recursive: true, force: true }) } catch { /* best-effort */ }
})

const { createArchivePolicy, createLoopPolicy, createRpcPolicy } = await import('../src/config.ts')
const { FavoritesStore } = await import('../src/favorites.ts')
const { registerBridgeTools } = await import('../src/tools.ts')
const { RPC_DISCOVERY_FILE, handleRpcRequest, startBridgeRpcServer } = await import('../src/rpc.ts')
const { MCP_TOOLS, handleMcpMessage } = await import('./agy-mcp-server.mjs')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('PASS ' + name)
  } catch (error) {
    failed += 1
    console.error('FAIL ' + name)
    console.error('     ' + (error instanceof Error ? error.stack ?? error.message : String(error)))
  }
}

function fakeReq({ method = 'POST', headers = {}, body, address = '127.0.0.1' } = {}) {
  const req = { method, headers, socket: { remoteAddress: address } }
  req[Symbol.asyncIterator] = async function* () {
    if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  }
  return req
}

function fakeRes() {
  const res = {
    statusCode: 200,
    writableEnded: false,
    headers: {},
    body: undefined,
    setHeader(k, v) { res.headers[k.toLowerCase()] = v },
    end(b) { res.body = b; res.writableEnded = true },
    json() { return JSON.parse(res.body) },
  }
  return res
}

function createHarness() {
  const liveAgents = new Map()
  const persistedSessions = new Map()
  const mountedPresets = []
  const createdWorkspaces = []
  const archivedIds = []
  const createCalls = []
  let rpcEnabled = true

  const wsList = [
    {
      id: 'ws-main',
      path: 'G:/outside/dsh-session-bridge',
      sessionIds: [],
      async attachSession(sid) {
        if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid)
      },
    },
  ]

  // 预置一个带工具调用和末尾报错的离线持久化会话，用于测离线 status / autoResume send / fork
  persistedSessions.set('offline-105', {
    header: { id: 'offline-105', cwd: 'G:/outside/dsh-session-bridge', createdAt: 1000, agentPreset: 'standard' },
    events: [
      { seq: 0, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 1001, type: 'request/header', data: { reason: 'initial', header: { config: { provider: 'magpie', model: 'old-broken-model', reasoningEffort: 'high' } } } },
      { seq: 2, time: 1002, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重构地图' }] } },
      { seq: 3, time: 1003, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c-1', name: 'bash', arguments: '{"cmd":"git status"}' } },
      { seq: 4, time: 1004, type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'm-1', role: 'tool', source: { kind: 'tool', callId: 'c-1' }, toolCallId: 'c-1', content: [{ type: 'text', text: 'On branch feature/yard-map' }] } } },
      { seq: 5, time: 1005, type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: '已完成初步检查' }] } } },
      { seq: 6, time: 1006, type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '已回复 105 轮，达到上限', code: 'INVALID_REQUEST' } } } },
    ],
  })

  function buildLiveAgent(id, cwd, preset, seedEvents = [], initialModel = { provider: 'magpie', model: 'deepseek-v4', reasoningEffort: 'high' }) {
    const events = [...seedEvents]
    let selectedModel = initialModel
    const agent = {
      id,
      status: 'idle',
      options: { ...initialModel },
      ctx: { on: () => {} },
      model: {
        current: () => ({ ...selectedModel }),
        select(sel) {
          selectedModel = { ...sel }
          events.push({ seq: events.length, time: Date.now(), type: 'model/selection', data: { ...sel } })
        },
      },
      session: {
        header: { id, cwd, agentPreset: preset, createdAt: Date.now() },
        snapshotEvents: () => events,
        requestHeader: () => ({ config: { ...selectedModel } }),
      },
      followup(msg) {
        events.push({ seq: events.length, time: Date.now(), type: 'user/message', data: msg })
        events.push({
          seq: events.length,
          time: Date.now(),
          type: 'assistant/message',
          data: {
            turn: 1,
            step: 1,
            message: {
              content: [{ type: 'text', text: `[${selectedModel.model}] 收到：` + String(msg.content?.[0]?.text ?? '') }],
            },
          },
        })
      },
      steer(msg) {
        agent.followup(msg)
      },
      cancel() {
        agent.status = 'idle'
      },
    }
    liveAgents.set(id, agent)
    return agent
  }

  const knownModels = new Map([
    ['deepseek-v4', { id: 'deepseek-v4', name: 'DeepSeek V4', contextWindow: 1000000, reasoningEfforts: { low: 'low', high: 'high', max: 'max' } }],
    ['claude-opus-4-8', { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', contextWindow: 1000000, reasoningEfforts: { medium: 'medium', max: 'max' } }],
  ])

  const ctx = {
    tools: { register: () => {} },
    llm: {
      listProviders: () => [{ id: 'magpie', displayName: 'Magpie' }],
      listModels: async (p) => (p === 'magpie' ? [...knownModels.values()] : []),
      resolveCallConfig: async (cfg) => {
        if (cfg.provider !== 'magpie' || !knownModels.has(cfg.model)) {
          throw new Error(`pi-ai provider "${String(cfg.provider)}" has no configured model "${String(cfg.model)}"`)
        }
        return cfg
      },
    },
    agents: {
      get: (id) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
      roots: () => [...liveAgents.values()],
      create: async (opts) => {
        createCalls.push(opts)
        if (typeof opts.setup === 'function') await opts.setup({ on: () => {} })
        const agent = buildLiveAgent(
          opts.sessionId,
          opts.meta?.cwd,
          opts.meta?.agentPreset,
          opts.seed ?? [],
          {
            provider: opts.agentOptions?.provider ?? 'magpie',
            model: opts.agentOptions?.model ?? 'deepseek-v4',
            ...(opts.agentOptions?.reasoningEffort ? { reasoningEffort: opts.agentOptions.reasoningEffort } : {}),
          },
        )
        return { agent }
      },
      resume: async ({ resumeSessionId, agentOptions }) => {
        const stored = persistedSessions.get(resumeSessionId)
        if (!stored) throw new Error('unknown persisted session')
        const agent = buildLiveAgent(
          resumeSessionId,
          stored.header.cwd,
          stored.header.agentPreset,
          stored.events,
          {
            provider: agentOptions?.provider ?? 'magpie',
            model: agentOptions?.model ?? 'old-broken-model',
          },
        )
        return { agent }
      },
    },
    workspaceRegistry: {
      get: (id) => wsList.find((w) => w.id === id),
      list: () => wsList,
      resolveByPath: async (cwd) => wsList.find((w) => w.path === cwd),
      create: async (dirPath) => {
        const ws = {
          id: 'ws-auto-' + String(createdWorkspaces.length + 1),
          path: dirPath,
          sessionIds: [],
          async attachSession(sid) {
            if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid)
          },
        }
        createdWorkspaces.push(ws)
        wsList.push(ws)
        return ws
      },
      get archivedSessionIds() { return archivedIds },
      pinnedSessionIds: [],
      archiveSession: async (id) => { if (!archivedIds.includes(id)) archivedIds.push(id) },
      unarchiveSession: async (id) => {
        const idx = archivedIds.indexOf(id)
        if (idx !== -1) archivedIds.splice(idx, 1)
      },
    },
    agentPresets: {
      defaultId: 'default-coding',
      mount: async (_ctx, id) => { mountedPresets.push(id) },
      composeFrom: () => 'composed',
    },
    sessionPersistence: {
      list: async () => [...persistedSessions.values()].map((s) => ({ header: s.header })),
      open: async (id) => {
        const stored = persistedSessions.get(id)
        if (!stored) throw new Error('offline session not found: ' + id)
        return {
          header: stored.header,
          read: async () => ({ events: stored.events }),
          close: async () => {},
        }
      },
    },
  }

  const registryRecords = new Map()
  const registry = {
    record(entry) { registryRecords.set(entry.sessionId, entry) },
    touch() {},
    all: async () => [...registryRecords.values()],
    load: async () => {},
    persist: async () => {},
  }
  const monitor = { dispose() {}, start: (c) => ({ config: c, cycles: 0, stuckCount: 0, lastAction: 'none', lastNote: '', done: false }), stop: () => false, list: () => [] }
  const favorites = new FavoritesStore()
  const policy = createLoopPolicy({ loopGuard: true })
  const archive = createArchivePolicy({ autoArchive: true })
  const rpcPolicy = createRpcPolicy({ rpcBridge: { get: () => rpcEnabled } })
  const tools = registerBridgeTools({ ctx, registry, monitor, policy, favorites, archive })

  return {
    ctx,
    tools,
    registry,
    rpcPolicy,
    mountedPresets,
    createCalls,
    createdWorkspaces,
    liveAgents,
    setRpcEnabled(next) { rpcEnabled = next },
  }
}

await test('security: rejects non-loopback IP, browser Origin header, bad token, and disabled switch', async () => {
  const h = createHarness()
  const token = 'a'.repeat(64)
  const deps = { ctx: h.ctx, tools: h.tools, registry: h.registry, policy: h.rpcPolicy, token }

  assert.equal(await handleRpcRequest(deps, fakeReq({ address: '192.168.1.50', headers: { authorization: `Bearer ${token}` } }), fakeRes()), 403)
  assert.equal(await handleRpcRequest(deps, fakeReq({ headers: { origin: 'https://evil.example', authorization: `Bearer ${token}` } }), fakeRes()), 403)
  assert.equal(await handleRpcRequest(deps, fakeReq({ headers: { authorization: 'Bearer wrong' } }), fakeRes()), 401)

  h.setRpcEnabled(false)
  assert.equal(await handleRpcRequest(deps, fakeReq({ headers: { authorization: `Bearer ${token}` } }), fakeRes()), 503)
  h.setRpcEnabled(true)
})

await test('MCP toolset contract: streamlined to exactly 11 high-value tools', async () => {
  const listRes = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const names = listRes.result.tools.map((t) => t.name)
  assert.deepEqual(names, [
    'dsh_workspaces',
    'dsh_find',
    'dsh_create',
    'dsh_fork',
    'dsh_send',
    'dsh_read',
    'dsh_wait',
    'dsh_status',
    'dsh_model',
    'dsh_cancel',
    'dsh_archive',
  ])
  assert.equal(MCP_TOOLS.length, 11)
})

await test('end-to-end: offline status, tool details read, fork with model override, model list/switch, auto-resume send, 3-in-1 archive', async () => {
  const h = createHarness()
  const server = startBridgeRpcServer({ ctx: h.ctx, tools: h.tools, registry: h.registry, policy: h.rpcPolicy })
  const rec = await server.ready
  assert.ok(rec !== undefined && rec.port > 0)

  const call = (name, args = {}) =>
    handleMcpMessage({ jsonrpc: '2.0', id: Math.random(), method: 'tools/call', params: { name, arguments: args } }, { dshHome: HOME })

  // 1) Offline dsh_status: reads persisted session error & model WITHOUT waking it up!
  const offStatus = await call('dsh_status', { sessionId: 'offline-105' })
  assert.equal(offStatus.result.isError, undefined)
  assert.equal(offStatus.result.structuredContent.snapshot.live, false)
  assert.equal(offStatus.result.structuredContent.snapshot.lastTurnOutcome, 'error')
  assert.equal(offStatus.result.structuredContent.snapshot.lastError.code, 'INVALID_REQUEST')
  assert.equal(offStatus.result.structuredContent.snapshot.modelSelection.model, 'old-broken-model')
  assert.equal(h.liveAgents.has('offline-105'), false, 'offline status must NOT load the session into memory')

  // 2) dsh_read with includeTools: true expands tool/call arguments & tool/result output
  const toolRead = await call('dsh_read', { sessionId: 'offline-105', includeTools: true, limit: 10 })
  const toolRows = toolRead.result.structuredContent.messages.filter((m) => m.role === 'tool')
  assert.equal(toolRows.length, 2)
  assert.deepEqual(toolRows[0], {
    seq: 3,
    time: 1003,
    role: 'tool',
    images: 0,
    toolPhase: 'call',
    toolName: 'bash',
    toolCallId: 'c-1',
    text: '{"cmd":"git status"}',
  })
  assert.equal(toolRows[1].toolPhase, 'result')
  assert.equal(toolRows[1].text, 'On branch feature/yard-map')

  // 3) dsh_read with granularity: "segments" pages segments cleanly
  const segRead = await call('dsh_read', { sessionId: 'offline-105', granularity: 'segments', sinceSeq: 0 })
  assert.equal(segRead.result.structuredContent.segments.length, 2) // assistant/message #5 + turn/end error #6

  // 4) dsh_model list: discovers available models
  const modelList = await call('dsh_model', { query: 'opus' })
  assert.equal(modelList.result.structuredContent.totalModels, 1)
  assert.equal(modelList.result.structuredContent.providers[0].models[0].id, 'claude-opus-4-8')

  // 5) dsh_fork: forks offline-105 at seq 5 (before error #6), switches model to claude-opus-4-8, and sends continuation prompt!
  const forked = await call('dsh_fork', {
    sessionId: 'offline-105',
    atSeq: 5,
    provider: 'magpie',
    model: 'claude-opus-4-8',
    reasoningEffort: 'max',
    title: 'M7 分叉续跑',
    prompt: '继续完成 SVG 平面图',
    waitForReply: true,
  })
  assert.equal(forked.result.isError, undefined, JSON.stringify(forked.result))
  const forkData = forked.result.structuredContent
  assert.match(forkData.sessionId, /^sb-fork-/)
  assert.equal(forkData.forkedAtSeq, 5)
  assert.equal(forkData.inheritedEventCount, 6)
  assert.equal(forkData.modelSelection.model, 'claude-opus-4-8')
  assert.equal(forkData.reply.message.text, '[claude-opus-4-8] 收到：继续完成 SVG 平面图')
  assert.equal(h.createCalls.at(-1).meta.isSeeded, true)

  // 6) dsh_model validation rejects UNKNOWN_MODEL before mutating session!
  const badSwitch = await call('dsh_model', {
    action: 'switch',
    sessionId: forkData.sessionId,
    provider: 'magpie',
    model: 'non-existent-model',
  })
  assert.equal(badSwitch.result.isError, true)
  assert.match(badSwitch.result.content[0].text, /has no configured model/)

  // 7) dsh_create in a brand-new existing directory auto-creates a DSH workspace!
  const newWsDir = mkdtempSync(join(tmpdir(), 'dsh-new-ws-'))
  try {
    const createdNew = await call('dsh_create', { cwd: newWsDir, title: '新目录自动建组' })
    assert.equal(createdNew.result.isError, undefined)
    assert.equal(h.createdWorkspaces.length, 1)
    assert.equal(createdNew.result.structuredContent.workspaceId, 'ws-auto-1')
  } finally {
    rmSync(newWsDir, { recursive: true, force: true })
  }

  // 8) dsh_send auto-resumes offline-105 when sending a message!
  const autoSent = await call('dsh_send', {
    sessionId: 'offline-105',
    message: '唤醒并回答',
    waitForReply: true,
  })
  assert.equal(autoSent.result.isError, undefined)
  assert.equal(autoSent.result.structuredContent.autoResumed, true)
  assert.equal(h.liveAgents.has('offline-105'), true)

  // 9) dsh_archive 3-in-1 (archive -> list -> unarchive)
  await call('dsh_archive', { sessionId: forkData.sessionId })
  const archList = await call('dsh_archive', { action: 'list' })
  assert.deepEqual(archList.result.structuredContent.items.map((i) => i.sessionId), [forkData.sessionId])
  await call('dsh_archive', { action: 'unarchive', sessionId: forkData.sessionId })
  const archEmpty = await call('dsh_archive', {})
  assert.equal(archEmpty.result.structuredContent.total, 0)

  server.dispose()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(existsSync(join(HOME, RPC_DISCOVERY_FILE)), false)
})

console.log(`\n${String(passed)} passed, ${String(failed)} failed`)
if (failed > 0) process.exit(1)
