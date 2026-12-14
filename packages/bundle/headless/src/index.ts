/**
 * @deepseek-ai/dsh-headless — one-shot direct Agent driver. The bundle patch
 * rides over dsh-base without Host, HTTP, or browser plugins; this runner
 * creates one Agent through the core registry (or adopts the exact Session a
 * `--session-id` names), drives the task to quiescence, optionally streams provider
 * reasoning to stderr, flushes its Session, prints the final assistant text to
 * stdout, and exits. With `--json` it projects the run as newline-delimited
 * events instead of the final text.
 *
 * @module @deepseek-ai/dsh-headless
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { APPROVAL_POLICIES, setApprovalPolicy, type ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { SessionEvent, SessionId, SessionLogOffset, SessionOrigin, TurnEndReason } from '@deepseek-ai/dsh-session'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
// Empty type imports carry the loader Context merge for the settlement await,
// the cmdline Context merge for the appExit host value, and the sessionQuery
// and agentPresets Context merges for exact Session adoption.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
// Optional service peers stay type-only so profiles can omit their packages.
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { HeadlessOutputFormat } from './startup.ts'
import { internals } from './runner-internals.ts'
import { projectJsonRun, boundJsonLine } from './json-stream.ts'

/** Stable Cordis plugin name. */
export const name = 'headless-runner'

/** Core services required before the one-shot turn can start. */
export const inject = ['agentDefaultModel', 'agents', 'sessions']

/** Stable schema version for one final JSON result. */
export const HEADLESS_RESULT_SCHEMA_VERSION = '1.0.0' as const

/** Stable discriminator for one final JSON result. */
export const HEADLESS_RESULT_TYPE = 'dsh-headless-result' as const

/** Plugin config: the task and run options resolved from this app's injected provider service. */
export interface Config {
  /** The prompt text for the single run; absent when the task arrives on stdin. */
  task?: string
  /** Exact Session identity to adopt; absent for a fresh random identity. An id with no stored Session fails. */
  sessionId?: string
  /** Whether stdout carries the machine-readable event stream instead of final text. */
  json?: boolean
  /** Permission preset applied before the task; an explicit CLI flag takes precedence. Omission keeps current policy. */
  permissionMode?: string
  /** Approval behavior applied after preset selection; an explicit CLI flag takes precedence. Omission keeps current policy. */
  approvalPolicy?: ApprovalPolicy
  /** Suppress reasoning deltas and publish bounded status lines. */
  accessibility?: boolean
  /** Final-result format, independent from the upstream event stream. */
  outputFormat?: HeadlessOutputFormat
}

export const Config: z<Config> = z.object({
  task: z.string(),
  sessionId: z.string(),
  json: z.boolean(),
  permissionMode: z.string(),
  approvalPolicy: z.union([...APPROVAL_POLICIES]),
  accessibility: z.boolean().default(false),
  outputFormat: z.union(['text', 'json'] as const).default('text'),
})

/** Versioned machine-readable projection of the durable turn outcome. */
export type HeadlessResultReason =
  | { kind: 'completed' }
  | { kind: 'error'; code: string; message: string }
  | { kind: 'aborted'; cause: string }
  | { kind: 'blocked' }
  | { kind: 'max-tokens' }
  | { kind: 'interrupted' }
  | { kind: 'incomplete' }
  | { kind: 'other'; name: string }

/** One `--output-format json` record written after the Session flush. */
export interface HeadlessResult {
  /** Discriminator for this one-shot result record. */
  type: typeof HEADLESS_RESULT_TYPE
  /** Version of this JSON record, independent of the Session format. */
  schemaVersion: typeof HEADLESS_RESULT_SCHEMA_VERSION
  /** Whether the owned turn reached its durable completed boundary. */
  status: 'completed' | 'failed'
  /** Final assistant text, empty when the turn produced none. */
  text: string
  /** Closed public projection of the durable end reason. */
  reason: HeadlessResultReason
}

/** Outcome of one owned run interval. */
interface RunOutcome {
  /** Whether the interval has opened a turn; earlier events are not part of the run. */
  started: boolean
  text: string
  reason: TurnEndReason | undefined
}

/** Process-facing effects of one run: output streams plus the launcher's bounded exit request. */
interface HeadlessIo {
  stdout: { write(chunk: string): unknown }
  stderr: { write(chunk: string): unknown }
  /** Request process exit with `code` after the tree disposes. */
  exit(code: number): void
}

/**
 * Fold one event of the interval that starts at `firstSeq`: keep the last
 * assistant text; only the final turn can establish completion.
 */
function summarize(outcome: RunOutcome, firstSeq: SessionLogOffset, event: SessionEvent): void {
  if (event.seq < firstSeq) return
  if (event.type === 'turn/start') {
    outcome.started = true
    outcome.reason = undefined
    return
  }
  if (!outcome.started) return
  if (event.type === 'assistant/message') {
    const joined = extractTextContent(event.data.message.content)
    if (joined !== '') outcome.text = joined
  }
  if (event.type === 'turn/end') outcome.reason = event.data.reason
}

/**
 * Remove terminal controls while retaining printable Unicode, tabs, and line
 * boundaries for the explicit assistive-technology presentation.
 * @param text - untrusted model or provider text headed to a terminal.
 * @returns line-oriented text without C0/C1 controls or escape sequences.
 */
function accessibleText(text: string): string {
  const skipStringControl = (start: number): number => {
    let cursor = start
    while (cursor < text.length) {
      const current = text.charCodeAt(cursor)
      if (current === 0x07 || current === 0x9c) return cursor + 1
      if (current === 0x1b && text[cursor + 1] === '\\') return cursor + 2
      cursor += 1
    }
    return cursor
  }
  const skipControlSequence = (start: number): number => {
    let cursor = start
    while (cursor < text.length) {
      const final = text.charCodeAt(cursor)
      cursor += 1
      if (final >= 0x40 && final <= 0x7e) break
    }
    return cursor
  }
  let sanitized = ''
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (code === 0x1b) {
      const family = text[index + 1]
      if (family === '[') {
        index = skipControlSequence(index + 2)
        continue
      }
      if (family === ']' || family === 'P' || family === 'X' || family === '^' || family === '_') {
        index = skipStringControl(index + 2)
        continue
      }
      index += family === undefined ? 1 : 2
      continue
    }
    if (code === 0x9b) {
      index = skipControlSequence(index + 1)
      continue
    }
    if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
      index = skipStringControl(index + 1)
      continue
    }
    if (code === 0x0d) {
      sanitized += '\n'
      index += text.charCodeAt(index + 1) === 0x0a ? 2 : 1
      continue
    }
    if (code === 0x0a || code === 0x09) {
      sanitized += text.charAt(index)
      index += 1
      continue
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      index += 1
      continue
    }
    sanitized += text.charAt(index)
    index += 1
  }
  return sanitized
}

/** Project any diagnostic into one safe status line. */
function accessibleLine(text: string): string {
  return accessibleText(text).replace(/\s+/gu, ' ').trim()
}

/** Project the merge-extensible Session reason into the versioned public record. */
function projectReason(reason: TurnEndReason | undefined): HeadlessResultReason {
  if (reason === undefined) return { kind: 'incomplete' }
  const kind: string = reason.kind
  if (kind === 'completed') return { kind: 'completed' }
  if (kind === 'error') {
    const failure = reason as Extract<TurnEndReason, { kind: 'error' }>
    return { kind: 'error', code: failure.error.code, message: failure.error.message }
  }
  if (kind === 'aborted') {
    const aborted = reason as Extract<TurnEndReason, { kind: 'aborted' }>
    return { kind: 'aborted', cause: aborted.reason.kind }
  }
  if (kind === 'blocked') return { kind: 'blocked' }
  if (kind === 'max-tokens') return { kind: 'max-tokens' }
  if (kind === 'interrupted') return { kind: 'interrupted' }
  return { kind: 'other', name: kind }
}

/** Build one public result from the flushed durable interval. */
function projectResult(outcome: RunOutcome): HeadlessResult {
  const reason = projectReason(outcome.reason)
  return {
    type: HEADLESS_RESULT_TYPE,
    schemaVersion: HEADLESS_RESULT_SCHEMA_VERSION,
    status: reason.kind === 'completed' ? 'completed' : 'failed',
    text: outcome.text,
    reason,
  }
}

/** Write one stable terminal state for the assistive-technology presentation. */
function writeAccessibleEnd(stderr: HeadlessIo['stderr'], reason: HeadlessResultReason): void {
  switch (reason.kind) {
    case 'completed':
      stderr.write('dsh: task completed\n')
      return
    case 'error':
      stderr.write(`dsh: task failed: ${accessibleLine(reason.code)}: ${accessibleLine(reason.message)}\n`)
      return
    case 'aborted':
      stderr.write(`dsh: task aborted: ${accessibleLine(reason.cause)}\n`)
      return
    case 'blocked':
      stderr.write('dsh: task blocked\n')
      return
    case 'max-tokens':
      stderr.write('dsh: task stopped at the token limit\n')
      return
    case 'interrupted':
      stderr.write('dsh: task interrupted\n')
      return
    case 'incomplete':
      stderr.write('dsh: task ended without a durable result\n')
      return
    case 'other':
      stderr.write(`dsh: task failed: ${accessibleLine(reason.name)}\n`)
      return
    /* v8 ignore next -- closed public output union exhaustiveness guard */
    default:
      return assertNever(reason, 'headless accessible result')
  }
}

/** Write one completed projection without mixing output formats. */
function writeResult(io: HeadlessIo, config: Config, result: HeadlessResult): void {
  if (config.outputFormat === 'json') {
    io.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }
  io.stdout.write(`${config.accessibility ? accessibleText(result.text) : result.text}\n`)
  if (config.accessibility) {
    writeAccessibleEnd(io.stderr, result.reason)
    return
  }
  if (result.reason.kind === 'error') {
    io.stderr.write(`dsh: ${result.reason.code}: ${result.reason.message}\n`)
  }
}

/**
 * Project provider-reported reasoning from one owned run to stderr as it is
 * streamed, while keeping final outcome derivation on committed Session events.
 * @param ctx - plugin context carrying the live Assistant frame feed.
 * @param agent - the exact Agent whose reasoning belongs to this invocation.
 * @param stderr - progress output sink.
 * @returns a disposer that also terminates an unterminated reasoning line.
 */
function streamReasoning(
  ctx: Context,
  agent: Agent,
  stderr: HeadlessIo['stderr'],
): () => void {
  let open = false
  let endsWithNewline = true
  const close = (): void => {
    if (!open) return
    if (!endsWithNewline) stderr.write('\n')
    open = false
    endsWithNewline = true
  }
  const dispose = ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
    if (subject !== agent) return
    if (frame.type === 'start') {
      close()
      return
    }
    if (frame.type === 'end') {
      close()
      return
    }
    const chunk = frame.chunk
    switch (chunk.type) {
      case 'reasoning-delta':
        if (chunk.text === '') return
        if (!open) {
          stderr.write('dsh: reasoning:\n')
          open = true
        }
        stderr.write(chunk.text)
        endsWithNewline = chunk.text.endsWith('\n')
        return
      case 'block-start':
        if (chunk.blockType !== 'reasoning') close()
        return
      case 'block-end':
        if (chunk.block.type !== 'reasoning') close()
        return
      case 'usage':
        return
      case 'text-delta':
      case 'tool-call-delta':
      case 'finish':
        close()
        return
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        return assertNever(chunk, 'headless reasoning stream')
    }
  })
  return () => {
    dispose()
    close()
  }
}

/** The Session facts that decide whether the runner may drive it directly. */
interface AdoptableHeader {
  cwd?: string | undefined
  origin?: SessionOrigin | undefined
}

/**
 * The registry whose projection records the preset a Session currently runs
 * under. The header names only the creation-time preset, which a blank Session
 * can replace.
 */
function requirePresets(ctx: Context): Context['agentPresets'] {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    throw new Error('headless --session-id requires the agentPresets service; the dsh-headless bundle mounts it')
  }
  return presets
}

/** Reject a Session the one-shot runner must not adopt. */
function assertAdoptable(header: AdoptableHeader, preset: string | null, sessionId: SessionId, cwd: string): void {
  if (preset !== null) {
    // This bundle composes no preset roster, so resuming the session here would
    // silently run it under the headless tools and prompts instead of the
    // composition its log records.
    throw new Error(
      `session "${sessionId}" runs under agent preset "${preset}", which the one-shot runner does not compose`,
    )
  }
  if (header.origin === 'subagent') {
    throw new Error(`session "${sessionId}" is a subagent session and cannot be driven directly`)
  }
  if (header.cwd === undefined) {
    throw new Error(`session "${sessionId}" recorded no working directory, so it cannot be adopted`)
  }
  if (header.cwd !== cwd) {
    throw new Error(`session "${sessionId}" was recorded in "${header.cwd}", not "${cwd}"`)
  }
}

/**
 * Resolve the Agent for one run: adopt the persisted Session with the requested
 * id. The identity must already exist, and no Agent may be live under it; a
 * first round omits the option instead, so a typo cannot pass as a brand-new
 * conversation.
 * @param ctx - plugin context carrying the Session query service.
 * @param agents - the core Agent registry.
 * @param sessionId - exact Session identity to adopt.
 * @param agentOptions - provider/model pair for this run.
 * @param setup - per-Agent scope setup installing the model selection.
 * @param cwd - working directory resolved in the mounted filesystem.
 * @returns the resumed Agent.
 */
async function resolveAgent(
  ctx: Context,
  agents: Context['agents'],
  sessionId: SessionId,
  agentOptions: AgentOptions,
  setup: (agentCtx: Context, agent: Agent) => void | Promise<void>,
  cwd: string,
): Promise<Agent> {
  // Resuming promises the caller a log a later process can continue. Without a
  // durable log the run would succeed, print the id, and still lose the whole
  // history at exit, so a miscomposed profile fails loud before the resume.
  if (ctx.get('sessionPersistence') === undefined) {
    throw new Error('headless --session-id requires the sessionPersistence service; the Session would not survive this process')
  }
  // A later process holds no live Agent and has to find the id through the
  // query service, so every --session-id run requires it.
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    throw new Error('headless --session-id requires the sessionQuery service; dsh-base provides it')
  }
  const presets = requirePresets(ctx)
  const live = agents.get(sessionId)
  if (live !== undefined) {
    // A live Agent already has an owner that may still drive it, and `whenIdle`
    // is not a single-message signal: folding its next interval into this run
    // would mix that owner's events — even its final answer — into the stream.
    // The runner cannot claim an exclusive interval over an Agent it did not
    // create, so it refuses the identity; the adoptability rules run first so a
    // real mismatch is named instead of the generic refusal.
    assertAdoptable(live.session.header, presets.presetForSession(live.session), sessionId, cwd)
    throw new Error(`session "${sessionId}" is live in this process, so the one-shot runner cannot own an exclusive run interval`)
  }
  try {
    using observation = await query.observeSession(sessionId)
    const observedPreset = observation.projections?.values.agentPreset
    if (observedPreset === undefined) {
      throw new Error(`session "${sessionId}" was observed without its agent preset projection, so it cannot be adopted`)
    }
    assertAdoptable(observation.header, observedPreset, sessionId, cwd)
    const { agent } = await agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
    // The observation is a snapshot: another writer may have appended a preset
    // selection before this process took the write lease. Re-check the Session
    // resume actually attached, now that no other process can append.
    assertAdoptable(agent.session.header, presets.presetForSession(agent.session), sessionId, cwd)
    return agent
  } catch (error: unknown) {
    if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
    // --session-id resumes a conversation that already exists; starting a new
    // one is the no-id path, which generates its own identity and reports it in
    // the `session` event. Creating the requested id here would turn a typo
    // into a brand-new empty history the caller believes it is continuing.
    throw new Error(`session "${sessionId}" does not exist; omit --session-id to start a new Session`)
  }
}

/** Report an unexpected direct-driver failure through the selected presentation. */
function fail(io: HeadlessIo, config: Config, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  const result: HeadlessResult = {
    type: HEADLESS_RESULT_TYPE,
    schemaVersion: HEADLESS_RESULT_SCHEMA_VERSION,
    status: 'failed',
    text: '',
    reason: { kind: 'error', code: 'INTERNAL', message },
  }
  if (config.json === true) {
    io.stdout.write(`${boundJsonLine({ type: 'error', message })}\n`)
    io.stderr.write(`dsh: ${message}\n`)
  }
  else if (config.outputFormat === 'json') io.stdout.write(`${JSON.stringify(result)}\n`)
  else if (config.accessibility) writeAccessibleEnd(io.stderr, result.reason)
  else io.stderr.write(`dsh: ${message}\n`)
  io.exit(1)
}

/**
 * Run one task through one Agent and request process exit.
 * Live Agent failures require a later durable terminal before a recovered run can succeed.
 * @param ctx - plugin context carrying the Agent, default model, Session, and launcher IO services.
 * @param config - task, exact Session identity, output mode, permission preset, and approval policy.
 * @param io - process-facing effects.
 */
async function run(ctx: Context, config: Config, io: HeadlessIo): Promise<void> {
  if (config.json === true && config.outputFormat === 'json') {
    throw new Error('headless event streaming cannot be combined with final JSON output')
  }
  if (config.accessibility && config.outputFormat !== 'json' && config.json !== true) {
    io.stderr.write('dsh: task started\n')
  }
  // Loader siblings mount concurrently. Await the complete application before
  // creating an Agent so its scoped tools and adapters are not half-composed.
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const sessions = ctx.get('sessions')
  // Early process shutdown can dispose the tree while settlement is pending.
  if (agents === undefined || defaultModel === undefined || sessions === undefined) return

  // A Cordis overlay sets the row directly and bypasses the CLI trim check, so
  // the same public setting must fail here rather than become a blank identity.
  if (config.sessionId !== undefined && config.sessionId.trim() === '') {
    throw new Error('headless-runner: sessionId must not be blank')
  }

  const startup = ctx.get('headlessStartup')
  const permissionMode = startup?.permissionMode ?? config.permissionMode
  const approvalPolicy = startup?.approvalPolicy ?? config.approvalPolicy
  const approval = ctx.get('approval')
  const permissions = ctx.get('permissionPresets')
  if (permissionMode !== undefined) {
    if (permissions === undefined) throw new Error('headless --permission-mode requires the permissionPresets service')
    permissions.resolve(permissionMode)
  }
  if (approvalPolicy !== undefined && approval === undefined) {
    throw new Error('headless --approval-policy requires the approval service')
  }
  const requestedRoots = startup?.additionalWritableRoots
  if (requestedRoots !== undefined && requestedRoots.length > 0) {
    const policy = ctx.get('sandboxPolicy')
    if (policy === undefined || requestedRoots.some(root => !policy.additionalWritableRoots?.includes(root))) {
      throw new Error('headless --add-dir requires the sandbox-policy row to include headlessStartup.additionalWritableRoots; check the profile overlays')
    }
  }

  const task = config.task === undefined || config.task === '-'
    ? await internals.readStdin()
    : config.task
  if (task.trim() === '') {
    throw new Error('a task is required, for example: dsh --profile headless "run the tests"')
  }

  const selection = defaultModel.currentSelection()
  const agentOptions: AgentOptions = { ...selection }
  // This bundle composes no preset roster, so the model-facing rows sit in the
  // host plane and the agent reads them from the global layer. A deployment
  // that DOES configure one has to join it here first
  // (@deepseek-ai/dsh-agent-preset-registry README, "Composing a child agent").
  const setup = (agentCtx: Context, agent: Agent): void => {
    // A resumed Session continues with this run's configured model.
    if (config.sessionId !== undefined) {
      const previous = agent.model.current()
      const configured = { ...selection }
      if (configured.reasoningEffort === undefined && previous !== undefined
        && previous.provider === configured.provider && previous.model === configured.model
        && previous.reasoningEffort !== undefined) {
        configured.reasoningEffort = previous.reasoningEffort
      }
      agent.model.select(configured)
    }
    installModelSelection(agentCtx)
  }
  const sessionId = brandString<SessionId>(config.sessionId ?? `session-${randomUUID()}`)
  const fs = ctx.get('fs')
  const cwd = fs === undefined ? process.cwd() : fs.processPath(await fs.resolve('.'))
  const agent = config.sessionId === undefined
    ? (await agents.create({
      sessionId,
      meta: { cwd },
      agentOptions,
      setup,
    })).agent
    : await resolveAgent(ctx, agents, sessionId, agentOptions, setup, cwd)
  await agent.whenIdle()
  if (config.sessionId !== undefined) {
    // The resume-time check read a snapshot; an overlay can still append a
    // preset selection between it and the interval this run now owns, so
    // re-read the Session the runner holds before submitting the task.
    assertAdoptable(agent.session.header, requirePresets(ctx).presetForSession(agent.session), sessionId, cwd)
  }
  if (permissionMode !== undefined && permissions !== undefined) permissions.set(agent.session, permissionMode)
  if (approvalPolicy !== undefined && approval?.overrideOf(agent.session) !== approvalPolicy) {
    setApprovalPolicy(agent.session, approvalPolicy)
  }
  const firstSeq = agent.session.seq
  const outcome: RunOutcome = { started: false, text: '', reason: undefined }
  const projection = config.json === true ? projectJsonRun(ctx, agent, io.stdout, { cwd }) : undefined
  const stopReasoning = projection === undefined && !config.accessibility && config.outputFormat !== 'json'
    ? streamReasoning(ctx, agent, io.stderr) : undefined
  let failure: { error: unknown; atOffset: SessionLogOffset } | undefined
  const stopErrors = ctx.on('agent/error', ({ agent: subject, error }) => {
    if (subject === agent) failure = { error, atOffset: agent.session.seq }
  })
  const stopTerminals = ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'turn/end'
      && failure !== undefined && event.seq >= failure.atOffset) failure = undefined
  })
  // The Agent's own scope keeps this listener until the Agent is idle, so a
  // tree disposal that removes the listeners above still folds the cancelled turn.
  // Dispatch discards a listener exception; keep the first for the read below.
  let foldFailure: { error: unknown } | undefined
  const stopOutcome = agent.ctx.on('session/event', (session, event) => {
    if (session !== agent.session || foldFailure !== undefined) return
    try {
      summarize(outcome, firstSeq, event)
    } catch (error: unknown) {
      foldFailure = { error }
    }
  })
  try {
    try {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: task }],
        source: { kind: 'user' },
      }))
      const subagents = ctx.get('subagents')
      while (true) {
        await agent.whenIdle()
        const idleSeq = agent.session.seq
        // Child settlement can wake the parent before the child wait observes it.
        if (!await subagents?.waitForTreeWork(agent)
          && agent.status === 'idle' && agent.session.seq === idleSeq) break
      }
    } finally {
      stopReasoning?.()
    }
    await sessions.flush(agent.session)
    if (failure !== undefined) throw failure.error
    if (foldFailure !== undefined) throw foldFailure.error
    if (projection === undefined) writeResult(io, config, projectResult(outcome))
    else projection.finish(outcome.text, outcome.reason)
    if (projection !== undefined && outcome.reason?.kind === 'error') {
      io.stderr.write(`dsh: ${outcome.reason.error.code}: ${outcome.reason.error.message}\n`)
    }
    io.exit(outcome.reason?.kind === 'completed' ? 0 : 1)
  } finally {
    stopErrors()
    stopTerminals()
    stopOutcome()
    projection?.dispose()
  }
}

/**
 * Mount the one-shot direct driver.
 * @param ctx - plugin context carrying core services and the launcher-provided exit request.
 * @param config - validated task and run options.
 */
export function apply(ctx: Context, config: Config): void {
  // Read through the global service store, not the property proxy: appExit is
  // an optional host value, never an injected dependency.
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('headless-runner: the launcher must provide ctx.appExit before the tree mounts')
  }
  const io: HeadlessIo = { stdout: internals.stdout, stderr: internals.stderr, exit }
  void run(ctx, config, io).catch((error: unknown) => { fail(io, config, error) })
}
