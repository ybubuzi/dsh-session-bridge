/**
 * 本地回环 RPC 桥（供反重力 MCP / 本机 CLI 跨进程操控 DSH 会话）。
 *
 * 为什么除 `ctx.webServer` 外还要起独立 `127.0.0.1:0` 服务并写端点文件：
 *  1. `ctx.webServer` 走 `connection.requestRejection`（强依赖浏览器 Origin + Cookie），
 *     且桌面端端口动态分配、Headless/CLI 组合根本没有 `webServer`；
 *  2. 独立绑定 `127.0.0.1:0`（随机空闲端口）+ `server.unref()` 在热重载（`patchReload: "live"`）
 *     时绝不撞 `EADDRINUSE`，也不会阻塞单测 / smoke 退出；
 *  3. 启动后把 `{ url, port, token, pid, startedAt }` 原子写入 `~/.dsh/session-bridge-rpc.json`
 *     （`0o600`），反重力 MCP 每次调用按需读取，DSH 重启或插件重载无需改任何外部配置。
 *
 * 安全边界：
 *  - 仅绑定 `127.0.0.1`，处理层再次校验 `isLoopbackAddress(remoteAddress)`；
 *  - 拒绝任何携带浏览器 `Origin` 头的请求（阻断网页跨站 / DNS Rebinding 探测）；
 *  - 强制 `Authorization: Bearer <token>` 常量时间比对（`timingSafeEqual`）；
 *  - 受插件配置 `rpcBridge`（volatile）实时总开关控制，关闭即返回 503。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { RpcPolicy } from './config.ts'
import {
  extractModelSelection,
  getLiveAgent,
  inspectPersistedSession,
  offlineStatusSnapshot,
  sessionEvents,
  waitForReply,
  type BridgeModelSelection,
  type LiveAgentLike,
} from './core.ts'
import type { BridgeRegistry } from './registry.ts'
import { isLoopbackAddress } from './routes.ts'
import { forkBridgeSession } from './session-create.ts'
import type { BridgeCallableTool } from './tools.ts'

/** 同源 / 独立 RPC 路由路径。 */
export const RPC_ROUTE_PATH = '/session-bridge/rpc'
/** DSH_HOME 下的服务发现文件名。 */
export const RPC_DISCOVERY_FILE = 'session-bridge-rpc.json'

const MAX_RPC_BODY_BYTES = 512 * 1024

export interface RpcIncomingLike {
  method?: string
  url?: string
  headers: Record<string, string | string[] | undefined>
  socket?: { remoteAddress?: string }
  on?: (event: string, listener: () => void) => unknown
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>
}

export interface RpcOutgoingLike {
  statusCode: number
  writableEnded?: boolean
  setHeader(name: string, value: string): void
  end(body?: string): void
  on?: (event: string, listener: () => void) => unknown
}

export interface RpcDiscoveryRecord {
  version: 1
  host: '127.0.0.1'
  port: number
  url: string
  token: string
  pid: number
  startedAt: number
}

export interface BridgeRpcDeps {
  ctx: Context
  tools: ReadonlyMap<string, BridgeCallableTool>
  registry?: BridgeRegistry
  policy?: RpcPolicy
  /** 测试覆盖用固定 token；未传则复用既有 64-hex token 或生成 256-bit 随机值。 */
  token?: string
  /** 测试覆盖用端口（默认 0 由内核分配空闲回环端口）。 */
  port?: number
}

export interface BridgeRpcHandle {
  readonly token: string
  readonly ready: Promise<RpcDiscoveryRecord | undefined>
  port(): number | undefined
  handle(req: RpcIncomingLike, res: RpcOutgoingLike): Promise<number>
  dispose(): void
}

function discoveryFilePath(): string {
  return dshHomePath(RPC_DISCOVERY_FILE)
}

function headerOf(req: RpcIncomingLike, name: string): string {
  const raw = req.headers[name]
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '')
}

function sendJson(res: RpcOutgoingLike, status: number, payload: unknown): number {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
  return status
}

function isValidHexToken(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value)
}

async function loadOrCreateToken(explicit?: string): Promise<string> {
  if (typeof explicit === 'string' && explicit.length >= 16) return explicit
  try {
    const raw = await readFile(discoveryFilePath(), 'utf8')
    const parsed = JSON.parse(raw) as { token?: unknown } | null
    if (parsed !== null && typeof parsed === 'object' && isValidHexToken(parsed.token)) {
      return parsed.token
    }
  } catch {
    // 首次启动或旧文件不可读时直接生成新密钥。
  }
  return randomBytes(32).toString('hex')
}

function verifyBearerToken(headerValue: string, expected: string): boolean {
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim())
  if (match === null) return false
  const provided = match[1] ?? ''
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

async function readJsonBody(req: RpcIncomingLike, limit = MAX_RPC_BODY_BYTES): Promise<unknown> {
  if (typeof req[Symbol.asyncIterator] !== 'function') return {}
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<unknown>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > limit) throw new Error('body too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  return JSON.parse(text)
}

function listWorkspacesSnapshot(ctx: Context): {
  workspaces: Array<{ id: string; path: string; sessionCount: number }>
  totalWorkspaces: number
  totalArchived: number
  pid: number
} {
  const registry = ctx.workspaceRegistry as unknown as {
    list?: () => ReadonlyArray<{ id: unknown; path: string; sessionIds?: readonly unknown[] }>
    archivedSessionIds?: readonly unknown[]
  } | undefined
  const rawList = typeof registry?.list === 'function' ? registry.list() : []
  const workspaces = rawList.map((ws) => ({
    id: String(ws.id),
    path: ws.path,
    sessionCount: Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0,
  }))
  const totalArchived = Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds.length : 0
  return {
    workspaces,
    totalWorkspaces: workspaces.length,
    totalArchived,
    pid: process.pid,
  }
}

function resolveCanonicalTool(
  tools: ReadonlyMap<string, BridgeCallableTool>,
  requested: string,
): BridgeCallableTool | undefined {
  const direct = tools.get(requested)
  if (direct !== undefined) return direct
  const prefixed = tools.get('session_bridge_' + requested)
  if (prefixed !== undefined) return prefixed
  if (requested.startsWith('dsh_')) {
    return tools.get('session_bridge_' + requested.slice(4))
  }
  return undefined
}

/**
 * 外部创建会话时的默认预设与模型路由补齐：
 *  - 若未显式传 `agentPreset`，优先读取 `ctx.agentPresets.defaultId`，使外部新建会话
 *    挂载与 UI 点击「新建对话」完全相同的工具/技能预设；
 *  - 若指定了 `callerSessionId`，直接复用该会话作为 caller；否则若宿主中已有活动主会话，
 *    仅借用其 `requestHeader` 与 `ctx`（`header: {}` 不劫持 `cwd`）。
 */
function prepareExternalCreateCall(
  ctx: Context,
  rawArgs: Record<string, unknown>,
): { cleanArgs: Record<string, unknown>; agent?: unknown } {
  const { callerSessionId, ...rest } = rawArgs
  const cleanArgs: Record<string, unknown> = {
    ...rest,
    ensureWorkspace: rawArgs.ensureWorkspace !== false,
  }

  const presets = ctx.agentPresets as unknown as { defaultId?: unknown } | undefined
  const hasExplicitPreset = typeof cleanArgs.agentPreset === 'string' && cleanArgs.agentPreset.trim() !== ''
  if (!hasExplicitPreset && typeof presets?.defaultId === 'string' && presets.defaultId.trim() !== '') {
    cleanArgs.agentPreset = presets.defaultId.trim()
  }

  const agents = ctx.agents as unknown as {
    get?: (id: string) => LiveAgentLike | undefined
    roots?: () => LiveAgentLike[]
    list?: () => LiveAgentLike[]
  } | undefined

  if (typeof callerSessionId === 'string' && callerSessionId.trim() !== '' && typeof agents?.get === 'function') {
    const specified = agents.get(callerSessionId.trim())
    if (specified !== undefined) {
      return { cleanArgs, agent: specified }
    }
  }

  const donor =
    (typeof agents?.roots === 'function' ? agents.roots()[0] : undefined) ??
    (typeof agents?.list === 'function' ? agents.list()[0] : undefined)
  if (donor !== undefined && donor.ctx !== undefined) {
    const reqHeader = donor.session?.requestHeader
    return {
      cleanArgs,
      agent: {
        ctx: donor.ctx,
        session: {
          header: {},
          ...(typeof reqHeader === 'function' ? { requestHeader: () => reqHeader.call(donor.session) } : {}),
        },
      },
    }
  }

  return { cleanArgs }
}

function getOptionalLlm(ctx: Context): {
  listProviders?: () => ReadonlyArray<{ id: string; displayName?: string }>
  listModels?: (provider: string) => Promise<ReadonlyArray<Record<string, unknown>>>
  resolveCallConfig?: (config: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
} | undefined {
  const bag = ctx as unknown as { get?: (name: string) => unknown; llm?: unknown }
  const svc = (typeof bag.get === 'function' ? (() => { try { return bag.get('llm') } catch { return undefined } })() : undefined) ?? bag.llm
  return svc !== undefined && typeof svc === 'object' ? (svc as ReturnType<typeof getOptionalLlm>) : undefined
}

function noopRegistry(): BridgeRegistry {
  return {
    record() {},
    touch() {},
    all: async () => [],
    get: async () => undefined,
    load: async () => {},
    persist: async () => {},
  } as unknown as BridgeRegistry
}

async function handleModelRpc(
  ctx: Context,
  tools: ReadonlyMap<string, BridgeCallableTool>,
  rawArgs: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ result: Record<string, unknown>; text: string }> {
  const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : ''
  const provider = typeof rawArgs.provider === 'string' ? rawArgs.provider.trim() : ''
  const model = typeof rawArgs.model === 'string' ? rawArgs.model.trim() : ''
  const reasoningEffort = typeof rawArgs.reasoningEffort === 'string' && rawArgs.reasoningEffort.trim() !== ''
    ? rawArgs.reasoningEffort.trim()
    : undefined

  const inferredAction =
    typeof rawArgs.action === 'string' && rawArgs.action !== ''
      ? rawArgs.action
      : (sessionId !== '' && provider !== '' && model !== '' ? 'switch' : (sessionId !== '' ? 'current' : 'list'))

  const llm = getOptionalLlm(ctx)

  if (inferredAction === 'list') {
    if (llm === undefined || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      return {
        result: { providers: [], totalProviders: 0, totalModels: 0 },
        text: '(LLM catalog service unavailable on this host)',
      }
    }
    const providerFilter = provider.toLowerCase()
    const queryFilter = typeof rawArgs.query === 'string' ? rawArgs.query.trim().toLowerCase() : ''
    const providersOut: Array<{
      provider: string
      displayName?: string
      models: Array<{ id: string; name?: string; contextWindow?: number; maxTokens?: number; reasoningEfforts?: string[] }>
    }> = []
    let totalModels = 0
    for (const p of llm.listProviders()) {
      if (providerFilter !== '' && p.id.toLowerCase() !== providerFilter) continue
      let modelsRaw: ReadonlyArray<Record<string, unknown>> = []
      try {
        modelsRaw = await llm.listModels(p.id)
      } catch {
        modelsRaw = []
      }
      const mapped = modelsRaw
        .map((m) => {
          const id = typeof m.id === 'string' ? m.id : ''
          const name = typeof m.name === 'string' && m.name !== '' ? m.name : undefined
          const contextWindow = typeof m.contextWindow === 'number' ? m.contextWindow : undefined
          const maxTokens = typeof m.maxTokens === 'number' ? m.maxTokens : undefined
          const effortsObj = m.reasoningEfforts
          const efforts =
            Array.isArray(effortsObj)
              ? effortsObj.filter((e): e is string => typeof e === 'string')
              : (effortsObj !== null && typeof effortsObj === 'object' ? Object.keys(effortsObj as Record<string, unknown>) : undefined)
          return {
            id,
            ...(name === undefined ? {} : { name }),
            ...(contextWindow === undefined ? {} : { contextWindow }),
            ...(maxTokens === undefined ? {} : { maxTokens }),
            ...(efforts !== undefined && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
          }
        })
        .filter((m) => {
          if (m.id === '') return false
          if (queryFilter === '') return true
          return (
            m.id.toLowerCase().includes(queryFilter) ||
            (m.name?.toLowerCase().includes(queryFilter) ?? false) ||
            p.id.toLowerCase().includes(queryFilter)
          )
        })
      if (mapped.length > 0 || queryFilter === '') {
        totalModels += mapped.length
        providersOut.push({
          provider: p.id,
          ...(typeof p.displayName === 'string' && p.displayName !== '' ? { displayName: p.displayName } : {}),
          models: mapped,
        })
      }
    }
    const lines = providersOut.flatMap((p) =>
      p.models.map((m) => {
        const eff = m.reasoningEfforts ? ` [efforts: ${m.reasoningEfforts.join(',')}]` : ''
        const ctxWin = m.contextWindow ? ` (ctx ${String(m.contextWindow)})` : ''
        return `${p.provider} / ${m.id}${m.name && m.name !== m.id ? ` ("${m.name}")` : ''}${ctxWin}${eff}`
      }),
    )
    return {
      result: { providers: providersOut, totalProviders: providersOut.length, totalModels },
      text: lines.length === 0 ? '(no matching models)' : lines.join('\n'),
    }
  }

  if (sessionId === '') {
    throw new Error('sessionId is required for model action=' + String(inferredAction))
  }

  if (inferredAction === 'current') {
    const live = getLiveAgent(ctx, sessionId)
    if (live !== undefined) {
      const current = extractModelSelection(sessionEvents(live.session), live) ?? null
      return {
        result: { sessionId, live: true, modelSelection: current },
        text: current === null ? `${sessionId}: (no model recorded)` : `${sessionId}: ${current.provider}/${current.model}${current.reasoningEffort ? ` [${current.reasoningEffort}]` : ''}`,
      }
    }
    const inspected = await inspectPersistedSession(ctx, sessionId)
    const current = extractModelSelection(inspected.events) ?? null
    return {
      result: { sessionId, live: false, modelSelection: current },
      text: current === null ? `${sessionId} (offline): (no model recorded)` : `${sessionId} (offline): ${current.provider}/${current.model}${current.reasoningEffort ? ` [${current.reasoningEffort}]` : ''}`,
    }
  }

  if (inferredAction !== 'switch') {
    throw new Error(`unknown model action: ${String(inferredAction)} (expected list, current, or switch)`)
  }
  if (provider === '' || model === '') {
    throw new Error('provider and model are both required when switching a session model')
  }

  // 切换前主动向 LlmRuntime 校验 provider/model/reasoningEffort 合法性，防止写入 UNKNOWN_MODEL。
  if (rawArgs.skipValidation !== true && llm !== undefined && typeof llm.resolveCallConfig === 'function') {
    await llm.resolveCallConfig(
      {
        provider,
        model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      },
      signal,
    )
  }

  let autoResumed = false
  let live = getLiveAgent(ctx, sessionId)
  if (live === undefined) {
    if (rawArgs.autoResume === false) {
      throw new Error(`session ${JSON.stringify(sessionId)} is offline — pass autoResume: true to bring it online and switch its model`)
    }
    const resumeTool = tools.get('session_bridge_resume')
    if (resumeTool === undefined) throw new Error('session_bridge_resume is unavailable')
    await resumeTool.execute({ sessionId, provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }, { signal })
    autoResumed = true
    live = getLiveAgent(ctx, sessionId)
  }
  if (live === undefined) {
    throw new Error(`failed to obtain live agent for session ${JSON.stringify(sessionId)}`)
  }

  const previous: BridgeModelSelection | null = extractModelSelection(sessionEvents(live.session), live) ?? null
  const modelCtrl = (live as unknown as { model?: { select?: (sel: Record<string, unknown>) => void } }).model
  if (modelCtrl !== undefined && typeof modelCtrl.select === 'function') {
    modelCtrl.select({
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    })
  } else if (live.options !== undefined && typeof live.options === 'object') {
    const mutable = live.options as { provider?: string; model?: string; reasoningEffort?: string }
    mutable.provider = provider
    mutable.model = model
    if (reasoningEffort !== undefined) mutable.reasoningEffort = reasoningEffort
  } else {
    throw new Error('host agent does not support runtime model switching')
  }

  const selected: BridgeModelSelection = {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
  return {
    result: { sessionId, previous, selected, autoResumed },
    text: `switched ${sessionId} model to ${provider}/${model}${reasoningEffort ? ` [${reasoningEffort}]` : ''}${autoResumed ? ' (auto-resumed)' : ''}`,
  }
}

/**
 * 处理单条 RPC HTTP 请求（供独立回环 Server、`webServer` 同源路由与单测共用）。
 */
export async function handleRpcRequest(
  deps: {
    ctx: Context
    tools: ReadonlyMap<string, BridgeCallableTool>
    registry?: BridgeRegistry
    policy?: RpcPolicy
    token: string
  },
  req: RpcIncomingLike,
  res: RpcOutgoingLike,
): Promise<number> {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    return sendJson(res, 403, { ok: false, code: 'forbidden-address', message: 'RPC accepts loopback connections only' })
  }
  if (headerOf(req, 'origin').trim() !== '') {
    return sendJson(res, 403, { ok: false, code: 'forbidden-origin', message: 'Browser Origin header is forbidden on RPC' })
  }
  if (deps.policy !== undefined && !deps.policy.enabled()) {
    return sendJson(res, 503, { ok: false, code: 'rpc-disabled', message: 'rpcBridge is disabled in dsh-session-bridge settings' })
  }
  if (!verifyBearerToken(headerOf(req, 'authorization'), deps.token)) {
    return sendJson(res, 401, { ok: false, code: 'unauthorized', message: 'Valid Authorization: Bearer <token> is required' })
  }

  const method = (req.method ?? 'GET').toUpperCase()
  if (method === 'GET') {
    const ws = listWorkspacesSnapshot(deps.ctx)
    const toolList = [...deps.tools.values()].map((t) => ({
      name: t.name,
      ...(t.description === undefined ? {} : { description: t.description }),
      ...(t.parameters === undefined ? {} : { parameters: t.parameters }),
    }))
    return sendJson(res, 200, {
      ok: true,
      tools: toolList,
      ...ws,
    })
  }

  if (method !== 'POST') {
    res.statusCode = 405
    res.setHeader('allow', 'GET, POST')
    res.setHeader('cache-control', 'no-store')
    res.end()
    return 405
  }

  if (headerOf(req, 'content-type').split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return sendJson(res, 415, { ok: false, code: 'unsupported-media-type', message: 'content-type must be application/json' })
  }

  let body: unknown
  try {
    body = await readJsonBody(req)
  } catch (error: unknown) {
    return sendJson(res, 400, {
      ok: false,
      code: 'invalid-body',
      message: error instanceof Error ? error.message : String(error),
    })
  }

  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { ok: false, code: 'invalid-body', message: 'body must be a JSON object' })
  }

  const payload = body as Record<string, unknown>
  const requestedTool = typeof payload.tool === 'string' ? payload.tool.trim() : ''
  if (requestedTool === '') {
    return sendJson(res, 400, { ok: false, code: 'invalid-tool', message: 'tool must be a non-empty string' })
  }

  const rawArgs =
    payload.args !== null && typeof payload.args === 'object' && !Array.isArray(payload.args)
      ? (payload.args as Record<string, unknown>)
      : {}

  if (
    requestedTool === 'workspaces' ||
    requestedTool === 'dsh_workspaces' ||
    requestedTool === 'session_bridge_workspaces'
  ) {
    const snap = listWorkspacesSnapshot(deps.ctx)
    const lines =
      snap.workspaces.length === 0
        ? ['(no workspaces registered)']
        : snap.workspaces.map((w) => `${w.id}: ${w.path} (${String(w.sessionCount)} sessions)`)
    return sendJson(res, 200, {
      ok: true,
      tool: 'workspaces',
      result: snap,
      text: lines.join('\n'),
    })
  }

  const controller = new AbortController()
  const onClose = (): void => {
    if (res.writableEnded !== true) controller.abort()
  }
  res.on?.('close', onClose)

  let activeToolName = requestedTool
  try {
    // 1) 原生会话分叉 (dsh_fork)
    if (requestedTool === 'fork' || requestedTool === 'dsh_fork' || requestedTool === 'session_bridge_fork') {
      activeToolName = 'fork'
      const sourceSessionId =
        typeof rawArgs.sessionId === 'string' && rawArgs.sessionId.trim() !== ''
          ? rawArgs.sessionId.trim()
          : (typeof rawArgs.sourceSessionId === 'string' ? rawArgs.sourceSessionId.trim() : '')
      if (sourceSessionId === '') {
        throw new Error('sessionId (source session to fork) is required')
      }
      const forked = await forkBridgeSession(deps.ctx, deps.registry ?? noopRegistry(), {
        sourceSessionId,
        ...(typeof rawArgs.atSeq === 'number' ? { atSeq: rawArgs.atSeq } : {}),
        ...(typeof rawArgs.workspaceId === 'string' ? { workspaceId: rawArgs.workspaceId } : {}),
        ...(typeof rawArgs.cwd === 'string' ? { cwd: rawArgs.cwd } : {}),
        ...(typeof rawArgs.title === 'string' ? { title: rawArgs.title } : {}),
        ...(typeof rawArgs.prompt === 'string' ? { prompt: rawArgs.prompt } : {}),
        ...(typeof rawArgs.agentPreset === 'string' ? { agentPreset: rawArgs.agentPreset } : {}),
        ...(typeof rawArgs.provider === 'string' ? { provider: rawArgs.provider } : {}),
        ...(typeof rawArgs.model === 'string' ? { model: rawArgs.model } : {}),
        ...(typeof rawArgs.reasoningEffort === 'string' ? { reasoningEffort: rawArgs.reasoningEffort } : {}),
        ensureWorkspace: rawArgs.ensureWorkspace !== false,
      })
      let replySummary: Record<string, unknown> | undefined
      if (rawArgs.waitForReply === true && forked.baselineSeq !== undefined) {
        const timeoutMs =
          typeof rawArgs.timeoutMs === 'number' && Number.isFinite(rawArgs.timeoutMs) && rawArgs.timeoutMs > 0
            ? Math.min(rawArgs.timeoutMs, 3_600_000)
            : 180_000
        const waitRes = await waitForReply({
          session: forked.agent.session,
          baselineSeq: forked.baselineSeq,
          timeoutMs,
          signal: controller.signal,
        })
        replySummary = {
          message: waitRes.message === null ? null : {
            seq: waitRes.message.seq,
            role: waitRes.message.role,
            ...(waitRes.message.text === undefined ? {} : { text: waitRes.message.text }),
            ...(waitRes.message.reasoning === undefined ? {} : { reasoning: waitRes.message.reasoning }),
            images: waitRes.message.images,
            toolCalls: waitRes.message.toolCalls ?? [],
          },
          seq: waitRes.seq,
          turnEnded: waitRes.turnEnded,
          timedOut: waitRes.timedOut,
          ...(waitRes.stale ? { stale: true } : {}),
          ...(waitRes.error === undefined ? {} : { error: waitRes.error }),
          aborted: waitRes.aborted,
          waitedMs: waitRes.waitedMs,
        }
      }
      const out = {
        sessionId: forked.sessionId,
        sourceSessionId: forked.sourceSessionId,
        forkedAtSeq: forked.forkedAtSeq,
        inheritedEventCount: forked.inheritedEventCount,
        cwd: forked.cwd,
        ...(forked.workspaceId === undefined ? {} : { workspaceId: forked.workspaceId }),
        ...(forked.modelSelection === undefined ? {} : { modelSelection: forked.modelSelection }),
        ...(replySummary === undefined && forked.baselineSeq !== undefined ? { sinceSeq: forked.baselineSeq } : {}),
        ...(replySummary === undefined ? {} : { reply: replySummary }),
      }
      const lines = [
        `forked ${forked.sourceSessionId} @ seq ${String(forked.forkedAtSeq)} -> ${forked.sessionId}`,
        `cwd: ${forked.cwd}`,
      ]
      if (forked.modelSelection !== undefined) {
        lines.push(`model: ${forked.modelSelection.provider}/${forked.modelSelection.model}`)
      }
      if (replySummary !== undefined) {
        const msgText = (replySummary.message as { text?: string } | null)?.text
        if (msgText !== undefined) lines.push(`reply: ${msgText}`)
      }
      return sendJson(res, 200, { ok: true, tool: 'fork', result: out, text: lines.join('\n') })
    }

    // 2) 模型目录查询与在线热切换 (dsh_model)
    if (requestedTool === 'model' || requestedTool === 'dsh_model' || requestedTool === 'session_bridge_model') {
      activeToolName = 'model'
      const modelOut = await handleModelRpc(deps.ctx, deps.tools, rawArgs, controller.signal)
      return sendJson(res, 200, { ok: true, tool: 'model', result: modelOut.result, text: modelOut.text })
    }

    // 3) 归档三合一路由分流 (dsh_archive: archive | unarchive | list)
    let mappedToolName = requestedTool
    let mappedArgs: Record<string, unknown> = rawArgs
    if (requestedTool === 'dsh_archive' || (requestedTool === 'archive' && typeof rawArgs.action === 'string')) {
      const { action, ...restArchive } = rawArgs
      const act = typeof action === 'string' && action !== ''
        ? action
        : (typeof rawArgs.sessionId === 'string' && rawArgs.sessionId.trim() !== '' ? 'archive' : 'list')
      if (act === 'list') mappedToolName = 'session_bridge_archived'
      else if (act === 'unarchive') mappedToolName = 'session_bridge_unarchive'
      else if (act === 'archive') mappedToolName = 'session_bridge_archive'
      else throw new Error(`unknown archive action: ${act} (expected archive, unarchive, or list)`)
      mappedArgs = restArchive
    } else if (
      (requestedTool === 'dsh_read' || requestedTool === 'read' || requestedTool === 'session_bridge_read') &&
      rawArgs.granularity === 'segments'
    ) {
      // 4) dsh_read(granularity="segments") 直接复用分段游标引擎
      const { granularity: _g, ...restRead } = rawArgs
      mappedToolName = 'session_bridge_segments'
      mappedArgs = restRead
    }

    const target = resolveCanonicalTool(deps.tools, mappedToolName)
    if (target === undefined) {
      return sendJson(res, 404, {
        ok: false,
        code: 'unknown-tool',
        message: `unknown bridge tool: ${requestedTool}`,
      })
    }
    activeToolName = target.name

    // 5) dsh_status 离线只读降级（离线会话免唤醒直接返回持久化状态与最后报错）
    if (target.name === 'session_bridge_status') {
      const sid = typeof mappedArgs.sessionId === 'string' ? mappedArgs.sessionId.trim() : ''
      if (sid !== '' && getLiveAgent(deps.ctx, sid) === undefined) {
        if (mappedArgs.autoResume === true) {
          const resumeTool = deps.tools.get('session_bridge_resume')
          if (resumeTool !== undefined) await resumeTool.execute({ sessionId: sid }, { signal: controller.signal })
        } else {
          const inspected = await inspectPersistedSession(deps.ctx, sid)
          const threshold =
            typeof mappedArgs.stalledMsThreshold === 'number' && Number.isFinite(mappedArgs.stalledMsThreshold) && mappedArgs.stalledMsThreshold >= 0
              ? mappedArgs.stalledMsThreshold
              : 60_000
          const shown =
            typeof mappedArgs.recent === 'number' && Number.isInteger(mappedArgs.recent) && mappedArgs.recent >= 0
              ? Math.min(mappedArgs.recent, 20)
              : 8
          const snap = offlineStatusSnapshot(deps.ctx, sid, inspected.events, inspected.meta.cwd)
          const trimmedSnap = {
            ...snap,
            ...(mappedArgs.reasoning === 'none'
              ? { lastReasoning: undefined, liveReasoning: undefined, reasoningTail: undefined }
              : {}),
            recent: snap.recent.slice(-shown),
          }
          // 清除 undefined 以保持 lossless JSON
          for (const k of Object.keys(trimmedSnap) as Array<keyof typeof trimmedSnap>) {
            if (trimmedSnap[k] === undefined) delete trimmedSnap[k]
          }
          const out = { sessionId: sid, stalledMsThreshold: threshold, snapshot: trimmedSnap }
          const blocks = target.output?.render?.(mappedArgs, out) ?? []
          const text = blocks.map((b) => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n')
          return sendJson(res, 200, { ok: true, tool: target.name, result: out, text })
        }
      }
      const { autoResume: _ar, ...cleanStatusArgs } = mappedArgs
      mappedArgs = cleanStatusArgs
    }

    // 6) dsh_send 默认自动唤醒离线会话 (autoResume !== false)
    let autoResumed = false
    if (target.name === 'session_bridge_send') {
      const sid = typeof mappedArgs.sessionId === 'string' ? mappedArgs.sessionId.trim() : ''
      const shouldResume = mappedArgs.autoResume !== false
      const { autoResume: _dropAutoResume, ...cleanSendArgs } = mappedArgs
      mappedArgs = cleanSendArgs
      if (sid !== '' && shouldResume && getLiveAgent(deps.ctx, sid) === undefined) {
        const resumeTool = deps.tools.get('session_bridge_resume')
        if (resumeTool !== undefined) {
          await resumeTool.execute({ sessionId: sid }, { signal: controller.signal })
          autoResumed = true
        }
      }
    }

    let execArgs: unknown = mappedArgs
    let execAgent: unknown
    if (target.name === 'session_bridge_create') {
      const prepared = prepareExternalCreateCall(deps.ctx, mappedArgs)
      execArgs = prepared.cleanArgs
      execAgent = prepared.agent
    }
    const rawResult = await target.execute(execArgs, {
      signal: controller.signal,
      ...(execAgent === undefined ? {} : { agent: execAgent }),
    })
    const result =
      autoResumed && rawResult !== null && typeof rawResult === 'object'
        ? { ...(rawResult as Record<string, unknown>), autoResumed: true }
        : rawResult
    const blocks = target.output?.render?.(execArgs, result) ?? []
    const text = blocks
      .map((b) => (typeof b?.text === 'string' ? b.text : ''))
      .filter((s) => s !== '')
      .join('\n')
    return sendJson(res, 200, {
      ok: true,
      tool: target.name,
      result,
      text: autoResumed ? `[auto-resumed offline session]\n${text}` : text,
    })
  } catch (error: unknown) {
    return sendJson(res, 200, {
      ok: false,
      code: 'tool-error',
      tool: activeToolName,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

async function writeDiscoveryRecord(record: RpcDiscoveryRecord): Promise<void> {
  const target = discoveryFilePath()
  const payload = JSON.stringify(record, null, 2)
  const suffix = randomBytes(4).toString('hex')
  const tmp = `${target}.tmp.${String(process.pid)}.${suffix}`
  await mkdir(dirname(target), { recursive: true })
  await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tmp, target)
  } catch {
    // Windows NTFS 在并发热重载覆盖同名目标文件时偶发 EPERM/EACCES：清理临时文件并回退直写。
    await rm(tmp, { force: true }).catch(() => undefined)
    await writeFile(target, payload, { encoding: 'utf8', mode: 0o600 })
  }
}

async function removeDiscoveryIfOwned(expectedPort: number): Promise<void> {
  const target = discoveryFilePath()
  try {
    const raw = await readFile(target, 'utf8')
    const parsed = JSON.parse(raw) as { pid?: unknown; port?: unknown } | null
    if (parsed?.pid === process.pid && parsed?.port === expectedPort) {
      await rm(target, { force: true })
    }
  } catch {
    // 已不存在或被新实例覆盖时忽略。
  }
}

/**
 * 启动回环 RPC HTTP 服务并写入 `~/.dsh/session-bridge-rpc.json`。
 */
export function startBridgeRpcServer(deps: BridgeRpcDeps): BridgeRpcHandle {
  let activeToken = typeof deps.token === 'string' && deps.token.length >= 16 ? deps.token : randomBytes(32).toString('hex')
  let listeningPort: number | undefined
  let disposed = false
  let server: Server | undefined

  const handle = (req: RpcIncomingLike, res: RpcOutgoingLike): Promise<number> =>
    handleRpcRequest(
      { ctx: deps.ctx, tools: deps.tools, registry: deps.registry, policy: deps.policy, token: activeToken },
      req,
      res,
    )

  const ready: Promise<RpcDiscoveryRecord | undefined> = (async () => {
    activeToken = await loadOrCreateToken(deps.token)
    if (disposed) return undefined

    const srv = createServer((req, res) => {
      const pathOnly = (req.url ?? '/').split('?', 1)[0] ?? '/'
      if (pathOnly !== '/' && pathOnly !== '/rpc' && pathOnly !== RPC_ROUTE_PATH) {
        sendJson(res, 404, { ok: false, code: 'not-found', message: `unknown path: ${pathOnly}` })
        return
      }
      void handle(req, res).catch((error: unknown) => {
        if (!res.writableEnded) {
          sendJson(res, 500, {
            ok: false,
            code: 'internal-error',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      })
    })
    server = srv

    const boundPort = await new Promise<number | undefined>((resolvePort) => {
      srv.once('error', (error: Error) => {
        console.warn('[dsh-session-bridge] loopback RPC server failed to bind:', error.message)
        resolvePort(undefined)
      })
      srv.listen(deps.port ?? 0, '127.0.0.1', () => {
        const addr = srv.address() as AddressInfo | string | null
        resolvePort(addr !== null && typeof addr === 'object' ? addr.port : undefined)
      })
      // 关键：unref 保证单测 / smoke-bundle 在未显式调用 dispose 时也能自然退出事件循环。
      srv.unref()
    })

    if (boundPort === undefined || disposed) {
      try { srv.close() } catch { /* noop */ }
      return undefined
    }

    listeningPort = boundPort
    const record: RpcDiscoveryRecord = {
      version: 1,
      host: '127.0.0.1',
      port: boundPort,
      url: `http://127.0.0.1:${String(boundPort)}${RPC_ROUTE_PATH}`,
      token: activeToken,
      pid: process.pid,
      startedAt: Date.now(),
    }
    try {
      await writeDiscoveryRecord(record)
    } catch (error: unknown) {
      console.warn(
        '[dsh-session-bridge] failed to write RPC discovery file:',
        error instanceof Error ? error.message : String(error),
      )
    }
    return record
  })()

  return {
    get token() {
      return activeToken
    },
    ready,
    port: () => listeningPort,
    handle,
    dispose() {
      if (disposed) return
      disposed = true
      const portToClean = listeningPort
      listeningPort = undefined
      if (server !== undefined) {
        try { server.close() } catch { /* noop */ }
        server = undefined
      }
      if (portToClean !== undefined) {
        void removeDiscoveryIfOwned(portToClean)
      }
    },
  }
}
