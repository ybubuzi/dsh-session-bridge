/**
 * 会话创建：`session_bridge_create` 工具与守护循环的「循环转移」共用同一条路径。
 *
 * 抽出这一层的理由：转移必须"先建好新会话、确认成功，再取消原会话"，否则创建失败
 * 就会丢任务；两处各写一份创建逻辑迟早漂移（模型继承、预设组合、workspace 记账、
 * 桥侧登记、followup 锚点，任何一处漏掉都会让新会话行为不同）。所以只保留一份实现，
 * tools 与 monitor 都调它。
 *
 * 这是**唯一**需要 `@deepseek-ai/dsh-agent` 运行时值（`installModelSelection`）的模块，
 * 单独成文件是为了让纯逻辑测试（core/loop-guard/handoff）不必加载宿主包。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import * as sessionPkg from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import * as agentApi from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import {
  attachSessionToWorkspace,
  extractModelSelection,
  getLiveAgent,
  inspectPersistedSession,
  maxSeq,
  resolveTargetCwd,
  sessionEvents,
  userMessage,
  workspaceByPath,
  type BridgeModelSelection,
  type LiveAgentLike,
  type TargetCwdArgs,
} from './core.ts'
import type { BridgeRegistry } from './registry.ts'

interface ModelSelectionRef {
  current: { provider?: string; model?: string; reasoningEffort?: string } | undefined
  assembled?: undefined
}

/**
 * `@deepseek-ai/dsh-agent` 的 `installModelSelection` 有**两种历史签名**（0.2.2-alpha.3 改了）：
 *
 *  - DSH <= 0.2.1-rc.x：`installModelSelection(agentCtx, selection)` —— 第二参数是一个**可变引用**，
 *    它挂 `agent/request` 瀑布，每次请求都把 `selection.current` 写进请求配置；
 *  - DSH >= 0.2.2-alpha.3：`installModelSelection(agentCtx)` —— 选择权归 `AgentModel` +
 *    `modelSelection` session 投影（`agents.create({ agentOptions })` 是"尚未记录选择时"的路由兜底），
 *    函数只负责安装"模型切换提示"监听；第二参数被忽略。
 *
 * 两条路径都能拿到正确路由（我们**始终**把 provider/model/reasoningEffort 写进 `agentOptions`），
 * 差别只在"要不要额外装那个请求改写钩子"。所以这里按**形参个数**做特性探测：
 * 新宿主上多传的那个参数会被静默忽略，但显式分流能让意图留在代码里，也避免依赖"忽略多余实参"这种巧合。
 */
export type InstallModelSelection = (agentCtx: Context, selection?: ModelSelectionRef) => unknown

/**
 * 按宿主签名安装模型选择。返回 false 表示没有可用的安装器或安装失败，
 * 调用方据此退回自己的 `agent/request` 兜底钩子（旧宿主上的最后一道保险）。
 */
export function installModelSelectionCompat(
  install: InstallModelSelection | undefined,
  agentCtx: Context,
  selection: ModelSelectionRef,
): boolean {
  if (install === undefined) return false
  try {
    // 老签名：两参数，第二参数是可变选择引用。
    if (install.length >= 2) install(agentCtx, selection)
    // 新签名：一参数，选择已由 agentOptions/投影持有。
    else install(agentCtx)
    return true
  } catch (error) {
    console.warn(
      '[dsh-session-bridge] installModelSelection failed, falling back to the agent/request hook:',
      error instanceof Error ? error.message : String(error),
    )
    return false
  }
}

/** 创建会话时的调用方：模型路由从它的 session 请求头继承，预设从它的 ctx 组合。 */
export interface BridgeSessionCaller {
  ctx: Context
  session: {
    header: { cwd?: string }
    requestHeader?: () => { config?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined
  }
}

/** 创建参数：workspaceId/cwd 目标解析 + 可选标题/首条提示/模型覆盖。 */
export interface CreateBridgeSessionOptions extends TargetCwdArgs {
  /** 调用方（工具调用时的当前 agent）；缺省则不做预设组合与模型继承。 */
  caller?: BridgeSessionCaller
  /** 调用方 cwd（优先于 caller.session.header.cwd，供工具显式传入）。 */
  callerCwd?: string
  title?: string
  prompt?: string
  agentPreset?: string
  provider?: string
  model?: string
  reasoningEffort?: string
  /** 会话 id 前缀（默认 `sb-`）。 */
  idPrefix?: string
  /** 目标目录尚未在 DSH 登记工作区且目录存在时，自动创建工作区后再挂载（默认 false）。 */
  ensureWorkspace?: boolean
}

export interface CreatedBridgeSession {
  sessionId: string
  cwd: string
  workspaceId?: string
  agent: LiveAgentLike
  /** 发送 prompt 之前的日志锚点；未发送 prompt 时为 undefined。 */
  baselineSeq?: number
}

/**
 * 创建一个真实的顶层 DSH 会话（agent + session + workspace 记账 + 桥侧登记），
 * 可选立即投递首条提示。返回的 agent 已是 live agent。
 */
export async function createBridgeSession(
  ctx: Context,
  registry: BridgeRegistry,
  options: CreateBridgeSessionOptions,
): Promise<CreatedBridgeSession> {
  const caller = options.caller
  const targetCwd = await resolveTargetCwd(ctx, options.callerCwd ?? caller?.session.header.cwd, options)
  const callerHeader = caller?.session.requestHeader?.()
  const provider = typeof options.provider === 'string' && options.provider !== '' ? options.provider : callerHeader?.config?.provider ?? ''
  const model = typeof options.model === 'string' && options.model !== '' ? options.model : callerHeader?.config?.model ?? ''
  const reasoningEffort = typeof options.reasoningEffort === 'string' && options.reasoningEffort !== ''
    ? options.reasoningEffort
    : callerHeader?.config?.reasoningEffort

  const selection: ModelSelectionRef = {
    current: {
      ...(provider !== '' ? { provider } : {}),
      ...(model !== '' ? { model } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    },
  }
  // 0.2.2-alpha.3 起 `installModelSelection` 从 `(agentCtx, selection)` 变成 `(agentCtx)`；
  // 按形参个数分流（见 installModelSelectionCompat），两种宿主都能用。
  const installModelSelection = (agentApi as unknown as { installModelSelection?: InstallModelSelection }).installModelSelection

  const sessionId = `${options.idPrefix ?? 'sb-'}${randomUUID()}`
  const agents = ctx.agents as unknown as {
    create(options: {
      sessionId: string
      meta?: { cwd?: string; agentPreset?: string }
      agentOptions?: Record<string, unknown>
      setup?: (agentCtx: Context) => void | Promise<void>
    }): Promise<{ agent: LiveAgentLike }>
  }
  const requestedPreset = typeof options.agentPreset === 'string' && options.agentPreset.trim() !== '' ? options.agentPreset.trim() : undefined
  const handle = await agents.create({
    sessionId,
    meta: {
      cwd: targetCwd,
      ...(requestedPreset === undefined ? {} : { agentPreset: requestedPreset }),
    },
    agentOptions: {
      ...(provider !== '' ? { provider } : {}),
      ...(model !== '' ? { model } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    },
    setup: async (agentCtx: Context) => {
      if (requestedPreset !== undefined) {
        // 显式 agentPreset 就组合那一个预设。落到下面的 caller-join 会静默忽略请求：
        // id 仍然写进 session header，而 agent 实际跑在调用方的既有组合与工具上。
        const presets = ctx.agentPresets as unknown as { mount(agentCtx: Context, id: string): Promise<unknown> }
        await presets.mount(agentCtx, requestedPreset)
      } else if (caller !== undefined) {
        const presets = ctx.agentPresets as unknown as { composeFrom(agentCtx: Context, parentCtx: Context): string | undefined }
        presets.composeFrom(agentCtx, caller.ctx)
      }
      if (installModelSelectionCompat(installModelSelection, agentCtx, selection)) return
      // 兜底：只重写请求配置（模型选择拆分可接受）。
      const hookable = agentCtx as unknown as { on(name: string, listener: (...args: unknown[]) => unknown): unknown }
      hookable.on('agent/request', async (payload: unknown, next: unknown) => {
        const nxt = next as () => Promise<Record<string, unknown>>
        const resolved = await nxt()
        const sel = selection.current
        if (sel === undefined) return resolved
        const { reasoningEffort: _drop, ...rest } = resolved
        return {
          ...rest,
          ...(sel.provider === undefined ? {} : { provider: sel.provider }),
          ...(sel.model === undefined ? {} : { model: sel.model }),
          ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
        }
      })
    },
  })

  const agent = handle.agent
  // 镜像 session-controller.create 的记账：把新会话计入其 cwd 所属的
  // workspace，否则会话出现在 UI "未分组"（workspace sessionIds 只经
  // attach/bootstrap 两条路径记账）。
  const workspaceId =
    (await attachSessionToWorkspace(ctx, sessionId as SessionId, targetCwd, {
      ensureWorkspace: options.ensureWorkspace === true,
    })) ?? workspaceByPath(ctx, targetCwd)
  registry.record({
    sessionId,
    ...(typeof options.title === 'string' && options.title.trim() !== '' ? { title: options.title.trim() } : {}),
    cwd: targetCwd,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(provider !== '' ? { provider } : {}),
    ...(model !== '' ? { model } : {}),
    source: 'create',
  })

  // 发送 prompt 之前的日志锚点：交还调用方，供之后精确 wait 取回首条回复。
  // 新建会话的 maxSeq 为 -1（尚无事件），所以"未发送"用 undefined 哨兵而不是数值比较。
  let baselineSeq: number | undefined
  if (typeof options.prompt === 'string' && options.prompt.trim() !== '') {
    baselineSeq = maxSeq(sessionEvents(agent.session))
    agent.followup(userMessage(options.prompt.trim()))
    registry.touch(sessionId)
  }

  return {
    sessionId,
    cwd: targetCwd,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    agent,
    ...(baselineSeq === undefined ? {} : { baselineSeq }),
  }
}

export interface ForkBridgeSessionOptions extends TargetCwdArgs {
  /** 源会话 id（live 或持久化均可）。 */
  sourceSessionId: string
  /** 分叉截断到的包含式事件序号（省略则取源会话最新事件末尾）。 */
  atSeq?: number
  title?: string
  prompt?: string
  agentPreset?: string
  provider?: string
  model?: string
  reasoningEffort?: string
  idPrefix?: string
  ensureWorkspace?: boolean
}

export interface ForkedBridgeSession extends CreatedBridgeSession {
  sourceSessionId: string
  forkedAtSeq: number
  inheritedEventCount: number
  modelSelection?: BridgeModelSelection
}

function constructForkSeed(events: readonly SessionEvent[], boundary: number): SessionEvent[] {
  const pkg = sessionPkg as unknown as {
    buildForkSeed?: (evs: readonly SessionEvent[], b: SessionSeq) => SessionEvent[]
  }
  if (typeof pkg.buildForkSeed === 'function') {
    try {
      return pkg.buildForkSeed(events, boundary as SessionSeq)
    } catch {
      // 历史或简化日志若不满足严格 V4 closer 断言，回退到下方最小合法种子构造。
    }
  }
  // 向下兼容旧版 dsh-session：截取 [0..boundary] 并补齐 inherited end-seed 与未闭合 turn closer。
  const prefix = events.slice(0, boundary + 1)
  const boundaryEvent = events[boundary]
  const stamp = boundaryEvent?.time ?? Date.now()
  const out: SessionEvent[] = [
    ...prefix,
    {
      type: 'session/end-seed',
      seq: (boundary + 1) as SessionSeq,
      time: stamp,
      data: { inherited: true },
    } as SessionEvent,
  ]
  let openTurnNumber: number | null = null
  for (const ev of prefix) {
    if (ev.type === 'turn/start') openTurnNumber = (ev.data as { turn: number }).turn
    if (ev.type === 'turn/end') openTurnNumber = null
  }
  if (openTurnNumber !== null) {
    out.push({
      type: 'turn/end',
      seq: out.length as SessionSeq,
      time: stamp,
      data: { turn: openTurnNumber, reason: { kind: 'forked' } },
    } as SessionEvent)
  }
  return out
}

/**
 * 从任意既有会话（在线或离线）在指定 `atSeq`（默认末尾）原生分叉出一个全新的顶层主会话：
 *  - 通过官方 `buildForkSeed` 生成带 `session/end-seed (inherited: true)` 与未闭合 turn closer 的种子；
 *  - 若显式传入新的 `provider` + `model`，额外调用 `agent.model.select(...)` 覆盖种子历史中的旧模型路由；
 *  - 自动挂载到所属工作区（支持 `ensureWorkspace`），可选立即投递首条新指令。
 */
export async function forkBridgeSession(
  ctx: Context,
  registry: BridgeRegistry,
  options: ForkBridgeSessionOptions,
): Promise<ForkedBridgeSession> {
  const sourceId = options.sourceSessionId.trim()
  if (sourceId === '') throw new Error('sourceSessionId must be a non-empty string')

  const liveSource = getLiveAgent(ctx, sourceId)
  let sourceEvents: readonly SessionEvent[]
  let sourceCwd: string | undefined
  let sourcePreset: string | undefined
  let donorCtx: Context | undefined

  if (liveSource !== undefined) {
    sourceEvents = sessionEvents(liveSource.session)
    sourceCwd = liveSource.session.header.cwd
    sourcePreset = liveSource.session.header.agentPreset
    donorCtx = liveSource.ctx
  } else {
    const inspected = await inspectPersistedSession(ctx, sourceId)
    sourceEvents = inspected.events
    sourceCwd = inspected.meta.cwd
    sourcePreset = (inspected.meta as { agentPreset?: string }).agentPreset
  }

  const targetCwd = await resolveTargetCwd(ctx, sourceCwd, options)
  const sourceModel = extractModelSelection(sourceEvents, liveSource)

  const hasExplicitProvider = typeof options.provider === 'string' && options.provider.trim() !== ''
  const hasExplicitModel = typeof options.model === 'string' && options.model.trim() !== ''
  const hasExplicitEffort = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''

  const provider = hasExplicitProvider ? options.provider!.trim() : (sourceModel?.provider ?? '')
  const model = hasExplicitModel ? options.model!.trim() : (sourceModel?.model ?? '')
  const reasoningEffort = hasExplicitEffort ? options.reasoningEffort!.trim() : sourceModel?.reasoningEffort

  const maxAvailable = sourceEvents.length - 1
  let forkedAtSeq = -1
  let inheritedEventCount = 0
  let seed: SessionEvent[] | undefined

  if (maxAvailable >= 0) {
    const boundary = options.atSeq !== undefined ? options.atSeq : maxAvailable
    if (!Number.isInteger(boundary) || boundary < 0 || boundary > maxAvailable) {
      throw new Error(`invalid atSeq ${String(options.atSeq)}: valid range is 0..${String(maxAvailable)}`)
    }
    forkedAtSeq = boundary
    inheritedEventCount = boundary + 1
    seed = constructForkSeed(sourceEvents, boundary)
  }

  const defaultPreset = (ctx.agentPresets as unknown as { defaultId?: unknown } | undefined)?.defaultId
  const requestedPreset =
    typeof options.agentPreset === 'string' && options.agentPreset.trim() !== ''
      ? options.agentPreset.trim()
      : (sourcePreset ?? (typeof defaultPreset === 'string' && defaultPreset !== '' ? defaultPreset : undefined))

  const selection: ModelSelectionRef = {
    current: {
      ...(provider !== '' ? { provider } : {}),
      ...(model !== '' ? { model } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    },
  }
  const installModelSelection = (agentApi as unknown as { installModelSelection?: InstallModelSelection }).installModelSelection

  const sessionId = `${options.idPrefix ?? 'sb-fork-'}${randomUUID()}`
  const agents = ctx.agents as unknown as {
    create(opts: {
      sessionId: string
      meta?: Record<string, unknown>
      seed?: readonly SessionEvent[]
      inheritedEventCount?: number
      agentOptions?: Record<string, unknown>
      setup?: (agentCtx: Context) => void | Promise<void>
    }): Promise<{ agent: LiveAgentLike }>
  }

  const handle = await agents.create({
    sessionId,
    meta: {
      cwd: targetCwd,
      parentSession: sourceId,
      ...(seed !== undefined ? { isSeeded: true } : {}),
      ...(requestedPreset === undefined ? {} : { agentPreset: requestedPreset }),
    },
    ...(seed !== undefined ? { seed, inheritedEventCount } : {}),
    agentOptions: {
      ...(provider !== '' ? { provider } : {}),
      ...(model !== '' ? { model } : {}),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    },
    setup: async (agentCtx: Context) => {
      if (requestedPreset !== undefined) {
        const presets = ctx.agentPresets as unknown as { mount(agentCtx: Context, id: string): Promise<unknown> }
        await presets.mount(agentCtx, requestedPreset)
      } else if (donorCtx !== undefined) {
        const presets = ctx.agentPresets as unknown as { composeFrom(agentCtx: Context, parentCtx: Context): string | undefined }
        presets.composeFrom(agentCtx, donorCtx)
      }
      if (installModelSelectionCompat(installModelSelection, agentCtx, selection)) return
      const hookable = agentCtx as unknown as { on(name: string, listener: (...args: unknown[]) => unknown): unknown }
      hookable.on('agent/request', async (_payload: unknown, next: unknown) => {
        const nxt = next as () => Promise<Record<string, unknown>>
        const resolved = await nxt()
        const sel = selection.current
        if (sel === undefined) return resolved
        const { reasoningEffort: _drop, ...rest } = resolved
        return {
          ...rest,
          ...(sel.provider === undefined ? {} : { provider: sel.provider }),
          ...(sel.model === undefined ? {} : { model: sel.model }),
          ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
        }
      })
    },
  })

  const agent = handle.agent
  // 关键：继承的种子里带有旧会话的 `request/header`（例如已失效模型）；
  // 若调用方显式指定了新模型，必须调用 `agent.model.select` 写入 `model/selection` 覆盖旧记录。
  if ((hasExplicitProvider || hasExplicitModel || hasExplicitEffort) && provider !== '' && model !== '') {
    const modelCtrl = (agent as unknown as { model?: { select?: (sel: Record<string, unknown>) => void } }).model
    if (modelCtrl !== undefined && typeof modelCtrl.select === 'function') {
      try {
        modelCtrl.select({
          provider,
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        })
      } catch {
        // 旧宿主无 model 投影时由上面的 agentOptions / agent/request 钩子兜底。
      }
    }
  }

  const workspaceId =
    (await attachSessionToWorkspace(ctx, sessionId as SessionId, targetCwd, {
      ensureWorkspace: options.ensureWorkspace !== false,
    })) ?? workspaceByPath(ctx, targetCwd)

  registry.record({
    sessionId,
    ...(typeof options.title === 'string' && options.title.trim() !== '' ? { title: options.title.trim() } : {}),
    cwd: targetCwd,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(provider !== '' ? { provider } : {}),
    ...(model !== '' ? { model } : {}),
    source: 'create',
  })

  let baselineSeq: number | undefined
  if (typeof options.prompt === 'string' && options.prompt.trim() !== '') {
    baselineSeq = maxSeq(sessionEvents(agent.session))
    agent.followup(userMessage(options.prompt.trim()))
    registry.touch(sessionId)
  }

  const effectiveModel = extractModelSelection(sessionEvents(agent.session), agent)
  return {
    sessionId,
    sourceSessionId: sourceId,
    forkedAtSeq,
    inheritedEventCount,
    cwd: targetCwd,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(effectiveModel === undefined ? {} : { modelSelection: effectiveModel }),
    agent,
    ...(baselineSeq === undefined ? {} : { baselineSeq }),
  }
}
