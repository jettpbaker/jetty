import type { ThreadEvent } from '@jetty/shared/events'

import { newId } from '@jetty/shared/wire'
import { Deferred, Effect, Fiber, Queue, Semaphore } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { isAbsolute, resolve } from 'node:path'

import type { Attachments } from './attachments'
import type { McpSessions } from './mcp-sessions'
import type { Store } from './store'

import {
  AgentError,
  causeMessage,
  toAgentError,
  compactFailureReason,
  couldntCompact,
  type Agent,
  type AgentImage,
  type Emit,
  type TurnInput,
} from './agent'
import { approvalChanges, type ApprovalChange } from './approval-changes'
import { prepareBot } from './bot-preparation'
import { DEFAULT_CODEX_ARGS, openCodexConnection } from './codex-rpc'
import { createCodexTranslator } from './codex-translate'
import { gitWritableRoots } from './git-process'
import {
  deniedApprovalNote,
  jettyInstructions,
  userAnswers,
  type ThreadWorkspace,
} from './jetty-instructions'
import { BOT_MCP_TIMEOUT_MS, JETTY_TOOLS } from './jetty-tools'
import { codexSkills } from './provider-skills'
import {
  object,
  string,
  type RpcId,
  type RpcMessage,
  type StdioConnection,
  type StdioProcessOptions,
} from './stdio-rpc'

export type CodexOptions = StdioProcessOptions & {
  interruptGraceMs?: number
  mcp?: McpSessions
  attachments?: Attachments
}
type Pending = {
  id: RpcId
  questions?: { id: string; question: string }[]
  mcpTool?: true
  permissions?: Record<string, unknown>
  form?: Record<string, unknown>
  mcpUrl?: true
  execpolicyAmendment?: string[]
}
type Session = {
  input: TurnInput
  emit: Emit
  translator: ReturnType<typeof createCodexTranslator>
  connection?: StdioConnection
  providerThreadId?: string
  providerTurnId?: string
  cwd: string
  steerUnread: string[]
  accepting: boolean
  settled: boolean
  reason: string | null
  // the user pressed Stop: tools it cut off read as stopped, not failed
  stopped: boolean
  pending: Map<string, Pending>
  asyncQuestions: Map<string, string[]>
  fileChanges: Map<string, ApprovalChange[]>
  fileChangeApprovals: Map<string, string>
  publication: Semaphore.Semaphore
  fiber?: Fiber.Fiber<void, AgentError>
  mcpErrorShown: boolean
}

function codexSkillInput(
  connection: StdioConnection,
  cwd: string,
  text: string,
  images?: AgentImage[],
  requiredSkill?: string
) {
  return Effect.gen(function* () {
    const tokens = [...text.matchAll(/(^|\s)\/([\w:-]+)(?=\s|$)/g)]
    if (!tokens.length && !requiredSkill) return codexInput(text, images)
    const available = yield* codexSkills(connection, cwd)
    const selected = new Map<string, { type: 'skill'; name: string; path: string }>()
    const rewritten = text.replace(/(^|\s)\/([\w:-]+)(?=\s|$)/g, (token, lead, name) => {
      const skill = available.find((skill) => skill.name === name)
      if (!skill) return token
      selected.set(name, { type: 'skill', name, path: skill.path })
      return `${lead}$${name}`
    })
    if (requiredSkill && !selected.has(requiredSkill))
      return yield* Effect.fail(new AgentError(`Skill ${requiredSkill} is unavailable on Codex`))
    return [...codexInput(rewritten, images), ...selected.values()]
  })
}

function codexInput(text: string, images?: AgentImage[]) {
  return [
    ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ...(images ?? []).map((image) => ({
      type: 'image',
      url: `data:${image.mimeType};base64,${image.base64data}`,
    })),
  ]
}

function uniquePaths(paths: readonly string[]) {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const path of paths) {
    if (seen.has(path)) continue
    seen.add(path)
    unique.push(path)
  }
  return unique
}

function runtimeWorkspaceRoots(cwd: string, writableRoots: readonly string[]) {
  const base = isAbsolute(cwd) ? cwd : resolve(cwd)
  const roots = uniquePaths([
    base,
    ...writableRoots.map((path) => (isAbsolute(path) ? path : resolve(cwd, path))),
  ])
  return roots.length > 1 ? roots : undefined
}

function customPermissionProfile(config: Record<string, unknown>) {
  const profile = string(config.default_permissions)
  return profile && !profile.startsWith(':') ? profile : undefined
}

// Explicit `sandbox` overrides a named Codex permission profile, and untrusted worktrees default
// to read-only without one. Selecting a user-defined `default_permissions` profile by id keeps its
// rules active across start, resume, and Full access round trips without dropping worktrees to
// read-only, while `runtimeWorkspaceRoots` adds git/bot roots without clobbering user config.
function threadOptions(
  input: TurnInput,
  cwd: string,
  instructions: string,
  writableRoots: readonly string[],
  permissionProfile?: string
) {
  const full = input.permissionMode === 'full_access'
  const roots = full ? undefined : runtimeWorkspaceRoots(cwd, writableRoots)
  return {
    cwd,
    model: input.model,
    serviceTier: input.fast ? 'fast' : 'default',
    approvalPolicy: full ? 'never' : 'on-request',
    approvalsReviewer: full ? 'user' : 'auto_review',
    developerInstructions: instructions,
    ...(full
      ? { sandbox: 'danger-full-access' as const }
      : permissionProfile
        ? { permissions: permissionProfile }
        : { sandbox: 'workspace-write' as const }),
    ...(roots ? { runtimeWorkspaceRoots: roots } : {}),
  }
}

export function createCodexAdapter(store: Store, options: CodexOptions = {}) {
  return Effect.gen(function* () {
    const owner = yield* Effect.scope
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const sessions = new Map<string, Session>()
    const admission = yield* Semaphore.make(1)

    function settleOpenItems(session: Session) {
      return Effect.gen(function* () {
        for (const [itemId, pending] of session.pending) {
          yield* session.emit({
            type: 'item.completed',
            itemId,
            patch: pending.questions
              ? { skipped: true }
              : { decision: 'deny', deniedReason: session.reason ?? 'Turn ended' },
          })
        }
        session.pending.clear()
        session.asyncQuestions.clear()
        for (const event of session.translator.finish(session.stopped)) yield* session.emit(event)
      })
    }

    // Codex fixes its approval policy when a turn starts. A thread switched to Full access mid-turn
    // answers what that turn still asks.
    function waived(session: Session, pending: Pending) {
      return Effect.gen(function* () {
        const response = approvalResponse(pending, 'allow')
        if (session.input.permissionMode !== 'full_access' || !response) return false
        yield* session.connection!.respond(pending.id, response)
        return true
      })
    }

    function handleRequest(session: Session, message: RpcMessage) {
      return Effect.gen(function* () {
        const connection = session.connection!
        const { id, method, params } = message
        if (id === undefined) return
        if (
          params.threadId !== session.providerThreadId ||
          (params.turnId !== session.providerTurnId &&
            !(method === 'mcpServer/elicitation/request' && params.turnId == null))
        ) {
          yield* connection.reject(id, 'Request does not belong to the active Jetty turn')
          return
        }
        const itemId = newId()
        const base = { id: itemId, turnId: session.input.turnId, createdAt: Date.now() }
        if (
          method === 'item/commandExecution/requestApproval' ||
          method === 'item/fileChange/requestApproval'
        ) {
          const changes =
            method === 'item/fileChange/requestApproval'
              ? (() => {
                  const direct = approvalChanges('fileChange', params)
                  return direct.length
                    ? direct
                    : (session.fileChanges.get(string(params.itemId)) ?? [])
                })()
              : []
          if (yield* waived(session, { id })) return
          if (method === 'item/fileChange/requestApproval' && !changes.length)
            session.fileChangeApprovals.set(string(params.itemId), itemId)
          const amendment = params.proposedExecpolicyAmendment
          const execpolicyAmendment =
            method === 'item/commandExecution/requestApproval' &&
            Array.isArray(amendment) &&
            amendment.length &&
            amendment.every((part) => typeof part === 'string')
              ? (amendment as string[])
              : undefined
          session.pending.set(itemId, {
            id,
            ...(execpolicyAmendment ? { execpolicyAmendment } : {}),
          })
          const toolCallId =
            string(params.itemId) && session.translator.toolItemId(string(params.itemId))
          yield* session.emit({
            type: 'item.started',
            item: {
              ...base,
              kind: 'approval',
              title: string(params.reason) || string(params.command) || 'Apply file changes',
              toolName:
                method === 'item/fileChange/requestApproval' ? 'fileChange' : 'commandExecution',
              ...(toolCallId ? { toolCallId } : {}),
              input: params,
              suggestions: [],
              ...(changes.length ? { changes } : {}),
              always: execpolicyAmendment
                ? { scope: 'user', patterns: [execpolicyAmendment.join(' ')] }
                : { scope: 'session', patterns: [] },
            },
          })
        } else if (method === 'item/permissions/requestApproval') {
          const permissions = Object.fromEntries(
            Object.entries(object(params.permissions)).filter(
              ([key, value]) => (key === 'network' || key === 'fileSystem') && value != null
            )
          )
          if (yield* waived(session, { id, permissions })) return
          session.pending.set(itemId, { id, permissions })
          yield* session.emit({
            type: 'item.started',
            item: {
              ...base,
              kind: 'approval',
              title: string(params.reason) || 'Grant additional permissions',
              toolName: 'request_permissions',
              toolCallId: session.translator.toolItemId(string(params.itemId)),
              input: params,
              suggestions: [],
              always: { scope: 'session', patterns: [] },
            },
          })
        } else if (
          method === 'mcpServer/elicitation/request' &&
          object(params._meta).codex_approval_kind === 'mcp_tool_call'
        ) {
          const meta = object(params._meta)
          const name = string(meta.tool_name)
          const server = string(params.serverName)
          const toolName = name.startsWith('mcp__')
            ? name
            : server && name
              ? `mcp__${server}__${name}`
              : name || 'mcpToolCall'
          if (yield* waived(session, { id, mcpTool: true })) return
          session.pending.set(itemId, { id, mcpTool: true })
          yield* session.emit({
            type: 'item.started',
            item: {
              ...base,
              kind: 'approval',
              title: string(params.message) || 'Run MCP tool',
              toolName,
              input: object(meta.tool_params),
              suggestions: [],
            },
          })
        } else if (method === 'mcpServer/elicitation/request' && params.mode === 'url') {
          session.pending.set(itemId, { id, mcpUrl: true })
          yield* session.emit({
            type: 'item.started',
            item: {
              ...base,
              kind: 'approval',
              title: string(params.message) || 'Open MCP authorization URL',
              toolName: `mcp__${string(params.serverName)}__elicitation`,
              input: { url: params.url, message: params.message },
              suggestions: [],
            },
          })
        } else if (method === 'mcpServer/elicitation/request') {
          const form = object(params.requestedSchema)
          const fields = Object.entries(object(form.properties))
          if (
            form.type !== 'object' ||
            !fields.length ||
            fields.some(
              ([, field]) =>
                !['string', 'number', 'integer', 'boolean'].includes(string(object(field).type)) ||
                object(field).format === 'password'
            )
          ) {
            yield* connection.reject(
              id,
              'Jetty supports MCP forms with non-secret scalar fields only'
            )
            return
          }
          const questions = fields.map(([key, field]) => ({
            id: key,
            question: string(object(field).title) ? `${key}: ${object(field).title}` : key,
          }))
          session.pending.set(itemId, { id, questions, form })
          yield* session.emit({
            type: 'item.started',
            item: {
              ...base,
              kind: 'question',
              questions: fields.map(([key, field], index) => {
                const schema = object(field)
                const values =
                  schema.type === 'boolean'
                    ? ['true', 'false']
                    : Array.isArray(schema.enum)
                      ? schema.enum
                      : []
                return {
                  question: questions[index]!.question,
                  header: string(params.message) || key,
                  multiSelect: false,
                  options: values.map((value) => ({
                    label: String(value),
                    description: string(schema.description),
                  })),
                }
              }),
            },
          })
        } else if (method === 'item/tool/requestUserInput') {
          const questions = Array.isArray(params.questions) ? params.questions.map(object) : []
          if (
            questions.length === 0 ||
            questions.some((q) => !string(q.id) || !string(q.question) || q.isSecret === true)
          ) {
            yield* connection.reject(id, 'Unsupported or malformed user input request')
            return
          }
          session.pending.set(itemId, {
            id,
            questions: questions.map((q) => ({ id: string(q.id), question: string(q.question) })),
          })
          yield* session.emit({
            type: 'item.started',
            item: {
              ...base,
              kind: 'question',
              questions: questions.map((q) => ({
                question: string(q.question),
                header: string(q.header),
                multiSelect: false,
                options: Array.isArray(q.options)
                  ? q.options.map((option) => ({
                      label: string(object(option).label),
                      description: string(object(option).description),
                    }))
                  : [],
              })),
            },
          })
        } else {
          yield* connection.reject(id, `Jetty does not support ${method}`)
          return
        }
        if (session.pending.has(itemId))
          yield* session.emit({ type: 'session.status', status: 'awaiting_approval' })
      })
    }

    function run(session: Session, cwd: string, workspace: ThreadWorkspace) {
      return Effect.scoped(
        Effect.gen(function* () {
          const bot = yield* prepareBot(
            store,
            session.input.threadId,
            cwd,
            session.input.permissionMode
          )
          const writableRoots =
            session.input.permissionMode === 'full_access'
              ? []
              : yield* gitWritableRoots(cwd).pipe(
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
                )
          const binding = options.mcp
            ? yield* options.mcp.open({ threadId: session.input.threadId, provider: 'codex' })
            : undefined
          const providerArgs = [
            ...(options.args ?? DEFAULT_CODEX_ARGS),
            ...(bot ? ['-c', 'tools.update_plan.enabled=false'] : []),
            ...(binding
              ? [
                  '-c',
                  `mcp_servers.jetty.url=${JSON.stringify(binding.url)}`,
                  '-c',
                  'mcp_servers.jetty.bearer_token_env_var="JETTY_MCP_TOKEN"',
                  ...(bot
                    ? ['-c', `mcp_servers.jetty.tool_timeout_sec=${BOT_MCP_TIMEOUT_MS / 1000}`]
                    : []),
                  // Codex sends MCP approvals straight to the user, with no reviewer of its own.
                  ...JETTY_TOOLS.flatMap((name) => [
                    '-c',
                    `mcp_servers.jetty.tools.${name}.approval_mode="approve"`,
                  ]),
                ]
              : []),
            // Children ask their parent through ask_parent.
            '-c',
            `features.default_mode_request_user_input=${!session.input.parentThreadId}`,
          ]
          const connection = yield* openCodexConnection(cwd, {
            ...options,
            args: providerArgs,
            env: {
              ...process.env,
              ...options.env,
              JETTY_THREAD_ID: session.input.threadId,
              ...(binding ? { JETTY_MCP_TOKEN: binding.token } : {}),
            },
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
          session.connection = connection
          const resume = yield* store.getProviderSessionId(session.input.threadId, 'codex')
          const instructions =
            bot?.snapshot ??
            (binding
              ? jettyInstructions(
                  yield* store.getAgentBehaviours(),
                  session.input.parentThreadId,
                  workspace
                )
              : '')
          const permissionProfile =
            session.input.permissionMode === 'full_access'
              ? undefined
              : yield* connection.request('config/read', { cwd, includeLayers: false }).pipe(
                  Effect.map((response) => customPermissionProfile(object(response.config))),
                  Effect.orElseSucceed(() => undefined)
                )
          const result = yield* connection.request(resume ? 'thread/resume' : 'thread/start', {
            ...threadOptions(
              session.input,
              cwd,
              instructions,
              [...writableRoots, ...(bot?.allowedPaths ?? [])],
              permissionProfile
            ),
            ...(resume ? { threadId: resume } : { ephemeral: false }),
          })
          const threadId = string(object(result.thread).id)
          if (!threadId) return yield* Effect.fail(new AgentError('Codex returned no thread id'))
          session.providerThreadId = threadId
          yield* store.setProviderSessionId(session.input.threadId, 'codex', threadId)
          if (bot) {
            const record = yield* store.getBotLifecycle(session.input.threadId)
            // Resume accepts developerInstructions but retains the original developer message.
            if (resume && record.codexInstructionsHash !== bot.hash)
              yield* connection.request('thread/inject_items', {
                threadId,
                items: [
                  {
                    type: 'message',
                    role: 'developer',
                    content: [{ type: 'input_text', text: bot.snapshot }],
                  },
                ],
              })
            yield* store.updateBotLifecycle(session.input.threadId, {
              codexInstructionsHash: session.input.compact ? undefined : bot.hash,
            })
          }
          yield* session.emit({ type: 'turn.started', turnId: session.input.turnId })
          if (session.input.compact) {
            yield* connection.request('thread/compact/start', { threadId })
          } else {
            const turn = yield* connection.request('turn/start', {
              threadId,
              input: yield* codexSkillInput(
                connection,
                cwd,
                session.input.text,
                session.input.images,
                session.input.skill
              ),
              effort: session.input.effort,
            })
            session.providerTurnId = string(object(turn.turn).id)
            if (!session.providerTurnId)
              return yield* Effect.fail(new AgentError('Codex returned no turn id'))
          }
          session.accepting = !session.input.compact
          const translator = session.translator
          while (true) {
            const message = yield* Queue.take(connection.messages)
            const terminal = yield* session.publication.withPermit(
              Effect.gen(function* () {
                if (
                  options.mcp &&
                  !session.mcpErrorShown &&
                  message.method === 'mcpServer/startupStatus/updated' &&
                  message.params.name === 'jetty' &&
                  message.params.status === 'failed' &&
                  (!message.params.threadId || message.params.threadId === threadId)
                ) {
                  session.mcpErrorShown = true
                  yield* session.emit({
                    type: 'item.started',
                    item: {
                      id: newId(),
                      turnId: session.input.turnId,
                      createdAt: Date.now(),
                      kind: 'error',
                      message: `Jetty tools failed to connect: ${string(message.params.error) || 'Codex MCP startup failed'}`,
                    },
                  })
                }
                if (message.id !== undefined) {
                  yield* handleRequest(session, message)
                  return null
                }
                if (message.params.threadId !== threadId) return null
                if (message.method === 'serverRequest/resolved') {
                  for (const [itemId, pending] of session.pending) {
                    if (pending.id !== message.params.requestId) continue
                    yield* session.emit({
                      type: 'item.completed',
                      itemId,
                      patch: pending.questions ? { skipped: true } : { withdrawn: true },
                    })
                    session.pending.delete(itemId)
                  }
                  yield* session.emit({
                    type: 'session.status',
                    status:
                      session.pending.size || session.asyncQuestions.size
                        ? 'awaiting_approval'
                        : 'running',
                  })
                  return null
                }
                if (session.input.compact && message.method === 'turn/started')
                  session.providerTurnId = string(object(message.params.turn).id)
                const rawItem = object(message.params.item)
                if (
                  message.method === 'item/started' &&
                  rawItem.type === 'userMessage' &&
                  Array.isArray(rawItem.content)
                ) {
                  for (const block of rawItem.content) {
                    const content = object(block)
                    if (content.type !== 'text') continue
                    const index = session.steerUnread.indexOf(string(content.text))
                    if (index !== -1) session.steerUnread.splice(index, 1)
                  }
                }
                const eventTurn = message.params.turnId ?? object(message.params.turn).id
                if (eventTurn !== session.providerTurnId) return null
                if (message.method === 'turn/completed') {
                  session.accepting = false
                  yield* settleOpenItems(session)
                  const completed = object(message.params.turn)
                  const terminal =
                    completed.status === 'completed' && session.reason === null
                      ? ({
                          type: 'turn.completed',
                          turnId: session.input.turnId,
                          ...(translator.usage() ? { usage: translator.usage() } : {}),
                        } satisfies ThreadEvent)
                      : ({
                          type: 'turn.failed',
                          turnId: session.input.turnId,
                          error:
                            session.reason ??
                            (string(object(completed.error).message) ||
                              string(completed.status) ||
                              'Codex turn failed'),
                        } satisfies ThreadEvent)
                  if (terminal.type === 'turn.failed' && session.input.compact) {
                    const detail = compactFailureReason(session.stopped, terminal.error)
                    if (detail) yield* session.emit(couldntCompact(session.input.turnId, detail))
                  }
                  return terminal
                }
                const raw = object(message.params.item)
                if (
                  message.method === 'item/completed' &&
                  raw.type === 'imageGeneration' &&
                  raw.status === 'completed' &&
                  options.attachments
                ) {
                  const attachments = options.attachments
                  let committed = false
                  yield* Effect.scoped(
                    Effect.gen(function* () {
                      const images = yield* Effect.acquireRelease(
                        string(raw.result)
                          ? attachments
                              .persist([
                                {
                                  name: 'generated.png',
                                  mimeType: 'image/png',
                                  dataUrl: `data:image/png;base64,${raw.result}`,
                                },
                              ])
                              .pipe(Effect.map((result) => result.meta))
                          : attachments
                              .persistFile(string(raw.savedPath), 'image')
                              .pipe(Effect.map((image) => [image])),
                        (images) =>
                          committed
                            ? Effect.void
                            : Effect.all(images.map((image) => attachments.remove(image.id))).pipe(
                                Effect.asVoid
                              )
                      )
                      const itemId = newId()
                      yield* session.emit(
                        {
                          type: 'item.started',
                          item: {
                            id: itemId,
                            turnId: session.input.turnId,
                            createdAt: Date.now(),
                            kind: 'image_gallery',
                            images,
                          },
                        },
                        Effect.sync(() => {
                          committed = true
                        })
                      )
                      yield* session.emit({ type: 'item.completed', itemId })
                    })
                  ).pipe(Effect.mapError(toAgentError))
                }
                if (
                  ((message.method === 'item/started' || message.method === 'item/completed') &&
                    raw.type === 'fileChange') ||
                  message.method === 'item/fileChange/patchUpdated'
                ) {
                  const changes = approvalChanges(
                    'fileChange',
                    message.method === 'item/fileChange/patchUpdated' ? message.params : raw
                  )
                  const providerItemId = string(raw.id) || string(message.params.itemId)
                  if (message.method === 'item/completed')
                    session.fileChanges.delete(providerItemId)
                  if (changes.length && session.input.permissionMode !== 'full_access') {
                    if (message.method !== 'item/completed')
                      session.fileChanges.set(providerItemId, changes)
                    const approvalId = session.fileChangeApprovals.get(providerItemId)
                    if (approvalId) {
                      session.fileChangeApprovals.delete(providerItemId)
                      yield* session.emit({
                        type: 'item.updated',
                        itemId: approvalId,
                        patch: { changes },
                      })
                    }
                  }
                }
                if (
                  (message.method === 'item/started' || message.method === 'item/completed') &&
                  raw.type === 'agentMessage' &&
                  raw.delivery === 'async' &&
                  Array.isArray(raw.questions)
                ) {
                  const questions = raw.questions.map(object)
                  if (message.method === 'item/completed' && questions.length) {
                    const itemId = newId()
                    const titles = questions.map((question) => string(question.title))
                    session.asyncQuestions.set(itemId, titles)
                    yield* session.emit({
                      type: 'item.started',
                      item: {
                        id: itemId,
                        turnId: session.input.turnId,
                        createdAt: Date.now(),
                        kind: 'question',
                        delivery: 'async',
                        questions: questions.map((question) => ({
                          question: string(question.title),
                          header: '',
                          multiSelect: false,
                          options: Array.isArray(question.options)
                            ? question.options.map((option) => ({
                                label: string(option),
                                description: '',
                              }))
                            : [],
                        })),
                      },
                    })
                    yield* session.emit({ type: 'session.status', status: 'awaiting_approval' })
                  }
                } else {
                  for (const event of translator.translate(message)) yield* session.emit(event)
                }
                return null
              })
            )
            if (terminal) return terminal
          }
        })
      ).pipe(
        Effect.flatMap((terminal) =>
          session.publication.withPermit(
            session.emit(
              terminal,
              Effect.sync(() => {
                session.settled = true
                if (sessions.get(session.input.threadId) === session)
                  sessions.delete(session.input.threadId)
              })
            )
          )
        ),
        Effect.mapError(toAgentError)
      )
    }

    return {
      supportsCompaction: true,
      startTurn(input, emit) {
        return Effect.gen(function* () {
          if (sessions.has(input.threadId))
            return yield* Effect.fail(new AgentError('Turn already active'))
          const thread = yield* store.getThread(input.threadId)
          const project = thread && (yield* store.getProject(thread.projectId))
          if (!project) return yield* Effect.fail(new AgentError('Thread project not found'))
          const done = yield* Deferred.make<void, AgentError>()
          const session: Session = {
            input,
            emit,
            translator: createCodexTranslator(input.turnId),
            cwd: input.cwd ?? project.path,
            steerUnread: [],
            accepting: false,
            settled: false,
            reason: null,
            stopped: false,
            pending: new Map(),
            asyncQuestions: new Map(),
            fileChanges: new Map(),
            fileChangeApprovals: new Map(),
            mcpErrorShown: false,
            publication: yield* Semaphore.make(1),
          }
          sessions.set(input.threadId, session)
          const lifecycle = run(session, input.cwd ?? project.path, {
            environment: thread!.environment,
            workingPath: input.cwd ?? project.path,
            projectPath: project.path,
          }).pipe(
            Effect.onInterrupt(() =>
              session.publication
                .withPermit(
                  Effect.gen(function* () {
                    session.accepting = false
                    if (session.settled) return
                    yield* settleOpenItems(session).pipe(Effect.ignore)
                    yield* emit({
                      type: 'turn.failed',
                      turnId: input.turnId,
                      error: session.reason ?? 'server shutdown',
                    })
                  })
                )
                .pipe(Effect.ignore)
            ),
            Effect.onError(() =>
              session.publication
                .withPermit(
                  Effect.gen(function* () {
                    session.accepting = false
                    yield* settleOpenItems(session)
                  })
                )
                .pipe(Effect.ignore)
            ),
            Effect.ensuring(
              Effect.sync(() => {
                if (sessions.get(input.threadId) === session) sessions.delete(input.threadId)
              })
            ),
            Effect.onExit((exit) => Deferred.done(done, exit))
          )
          session.fiber = yield* Effect.forkIn(lifecycle, owner)
          return { await: Deferred.await(done) }
        }).pipe(Effect.mapError(toAgentError), admission.withPermit)
      },
      hasPendingUserMessage(threadId) {
        return (sessions.get(threadId)?.steerUnread.length ?? 0) > 0
      },
      setPermissionMode(threadId, permissionMode) {
        return Effect.suspend(() => {
          const session = sessions.get(threadId)
          if (!session) return Effect.void
          return session.publication.withPermit(
            Effect.sync(() => {
              session.input = { ...session.input, permissionMode }
            })
          )
        })
      },
      steer(threadId, text, images?: AgentImage[], beforeAccept = Effect.void, fromUser = false) {
        return Effect.suspend(() => {
          const session = sessions.get(threadId)
          if (!session) return Effect.succeed(false)
          return session.publication
            .withPermit(
              Effect.gen(function* () {
                if (!session.accepting || !session.connection) return false
                yield* session.connection.request('turn/steer', {
                  threadId: session.providerThreadId,
                  expectedTurnId: session.providerTurnId,
                  input: yield* codexSkillInput(session.connection!, session.cwd, text, images),
                })
                yield* beforeAccept
                if (fromUser) session.steerUnread.push(text)
                return true
              })
            )
            .pipe(
              Effect.uninterruptible,
              Effect.onError((cause) => stopOnFailure(session, causeMessage(cause)))
            )
        })
      },
      interrupt(threadId, reason = 'interrupted') {
        return Effect.gen(function* () {
          const session = sessions.get(threadId)
          if (!session) return
          yield* session.publication.withPermit(
            Effect.sync(() => {
              session.reason = reason
              session.stopped = true
              session.accepting = false
            })
          )
          if (session.connection && session.providerTurnId) {
            yield* session.connection
              .request('turn/interrupt', {
                threadId: session.providerThreadId,
                turnId: session.providerTurnId,
              })
              .pipe(Effect.timeout(options.interruptGraceMs ?? 2000), Effect.ignore)
          }
          if (session.fiber) yield* Fiber.interrupt(session.fiber)
        })
      },
      respondToApproval(threadId, itemId, decision, message?: string, decidedBy?) {
        return respond(
          threadId,
          itemId,
          (pending) => approvalResponse(pending, decision),
          {
            decision,
            ...(message ? { deniedReason: message } : {}),
            ...(decidedBy ? { decidedBy } : {}),
          },
          decision === 'deny' && message?.trim() ? deniedApprovalNote(message.trim()) : undefined
        )
      },
      respondToQuestion(threadId, itemId, answers) {
        const session = sessions.get(threadId)
        if (session?.asyncQuestions.has(itemId))
          return session.publication.withPermit(
            Effect.gen(function* () {
              const titles = session.asyncQuestions.get(itemId)
              if (!titles || !session.accepting || !session.connection) return false
              const text = answers
                ? userAnswers(titles.map((title) => `${title}: ${answers[title] ?? ''}`))
                : 'The user dismissed the questions.'
              yield* session.connection.request('turn/steer', {
                threadId: session.providerThreadId,
                expectedTurnId: session.providerTurnId,
                input: codexInput(text),
              })
              yield* session.emit({
                type: 'item.completed',
                itemId,
                patch: answers ? { answers } : { dismissed: true },
              })
              session.asyncQuestions.delete(itemId)
              yield* session.emit({
                type: 'session.status',
                status:
                  session.pending.size || session.asyncQuestions.size
                    ? 'awaiting_approval'
                    : 'running',
              })
              return true
            })
          )
        return respond(
          threadId,
          itemId,
          (pending) =>
            pending.form
              ? elicitationAnswers(pending, answers)
              : pending.questions
                ? {
                    answers: Object.fromEntries(
                      pending.questions.map((q) => [
                        q.id,
                        {
                          answers: answers?.[q.question] === undefined ? [] : [answers[q.question]],
                        },
                      ])
                    ),
                  }
                : undefined,
          answers ? { answers } : { dismissed: true }
        )
      },
    } satisfies Agent

    function respond(
      threadId: string,
      itemId: string,
      result: (pending: Pending) => unknown,
      patch: Record<string, unknown>,
      note?: string
    ) {
      return Effect.suspend(() => {
        const session = sessions.get(threadId)
        if (!session) return Effect.succeed(false)
        return session.publication
          .withPermit(
            Effect.gen(function* () {
              const pending = session.pending.get(itemId)
              if (!session.accepting || !pending || !session.connection) return false
              const response = result(pending)
              if (!response) return false
              yield* session.emit(
                { type: 'item.completed', itemId, patch },
                Effect.sync(() => {
                  session.pending.delete(itemId)
                })
              )
              yield* session.connection.respond(pending.id, response)
              if (note)
                yield* session.connection.request('turn/steer', {
                  threadId: session.providerThreadId,
                  expectedTurnId: session.providerTurnId,
                  input: codexInput(note),
                })
              yield* session.emit({
                type: 'session.status',
                status:
                  session.pending.size || session.asyncQuestions.size
                    ? 'awaiting_approval'
                    : 'running',
              })
              return true
            })
          )
          .pipe(
            Effect.uninterruptible,
            Effect.onError((cause) => stopOnFailure(session, causeMessage(cause)))
          )
      })
    }

    function stopOnFailure(session: Session, reason: string) {
      return Effect.gen(function* () {
        session.reason = reason
        session.accepting = false
        if (session.fiber) yield* Fiber.interrupt(session.fiber)
      })
    }
  })
}

function elicitationAnswers(pending: Pending, answers: Record<string, string> | null) {
  if (!answers) return { action: 'cancel', content: null, _meta: null }
  const content: Record<string, unknown> = {}
  const form = pending.form!
  const properties = object(form.properties)
  for (const question of pending.questions ?? []) {
    const value = answers[question.question]
    const schema = object(properties[question.id])
    if (value === undefined || value === '') {
      if (Array.isArray(form.required) && form.required.includes(question.id)) return undefined
      continue
    }
    let parsed: string | number | boolean = value
    if (schema.type === 'boolean') {
      if (value !== 'true' && value !== 'false') return undefined
      parsed = value === 'true'
    } else if (schema.type === 'number' || schema.type === 'integer') {
      parsed = Number(value)
      if (!Number.isFinite(parsed) || (schema.type === 'integer' && !Number.isInteger(parsed)))
        return undefined
      if (typeof schema.minimum === 'number' && parsed < schema.minimum) return undefined
      if (typeof schema.maximum === 'number' && parsed > schema.maximum) return undefined
    } else {
      if (typeof schema.minLength === 'number' && value.length < schema.minLength) return undefined
      if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return undefined
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(parsed)) return undefined
    content[question.id] = parsed
  }
  return { action: 'accept', content, _meta: null }
}

function approvalResponse(pending: Pending, decision: 'allow' | 'always' | 'deny') {
  if (pending.questions) return undefined
  if (pending.permissions)
    return {
      permissions: decision === 'deny' ? {} : pending.permissions,
      scope: decision === 'always' ? 'session' : 'turn',
    }
  if (pending.mcpUrl)
    return { action: decision === 'deny' ? 'decline' : 'accept', content: null, _meta: null }
  if (pending.mcpTool)
    return decision === 'deny'
      ? { action: 'decline', content: null }
      : { action: 'accept', content: {} }
  return {
    decision:
      decision === 'always'
        ? pending.execpolicyAmendment
          ? { acceptWithExecpolicyAmendment: { execpolicy_amendment: pending.execpolicyAmendment } }
          : 'acceptForSession'
        : decision === 'allow'
          ? 'accept'
          : 'decline',
  }
}
