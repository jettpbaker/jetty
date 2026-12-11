import { expect, test } from 'bun:test'
import { Deferred, Effect, Result, Schema, Stream } from 'effect'
import { RpcSchema, RpcTest } from 'effect/rpc'

import { emptyThread } from './reducer'
import { JettyRpcs, ThreadUpdate } from './rpc'
import { methods, type Project, type WireError } from './wire'

test('RPC operations preserve unary schemas and replace subscription messages with streams', () => {
  expect([...JettyRpcs.requests.keys()].sort()).toEqual(Object.keys(methods).sort())
  for (const [name, rpc] of JettyRpcs.requests) {
    if (
      name === 'chrome.subscribe' ||
      name === 'github.activity' ||
      name === 'bot.presence' ||
      name === 'thread.subscribe' ||
      name === 'pullRequest.subscribe' ||
      name === 'pullRequestList.subscribe'
    ) {
      expect(RpcSchema.isStreamSchema(rpc.successSchema)).toBe(true)
    } else {
      expect(rpc.payloadSchema).toBe(methods[name as keyof typeof methods].params)
      expect(rpc.successSchema === methods[name as keyof typeof methods].result).toBe(true)
    }
  }
})

test('thread streams validate snapshots, sequenced events, and replay completion watermarks', () => {
  const values: ThreadUpdate[] = [
    { type: 'snapshot', snapshot: emptyThread, seq: 0 },
    { type: 'event', seq: 1, ts: 0, event: { type: 'turn.started', turnId: 'turn' } },
    { type: 'ready', seq: 1 },
  ]
  for (const value of values) {
    const encoded = Schema.encodeSync(Schema.fromJsonString(ThreadUpdate))(value)
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(ThreadUpdate))(encoded)).toEqual(value)
  }
  for (const value of [
    { type: 'snapshot', snapshot: emptyThread, seq: -1 },
    { type: 'event', seq: 0, ts: 0, event: { type: 'turn.started', turnId: 'turn' } },
    { type: 'ready', seq: 0.5 },
    { type: 'ready', seq: Infinity },
    { type: 'ready' },
  ]) {
    expect(Result.isFailure(Schema.decodeUnknownResult(ThreadUpdate)(value))).toBe(true)
  }
})

test('generated RPC clients retain unary types, typed failures, and scoped stream cancellation', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const released = yield* Deferred.make<void>()
        const handlers = JettyRpcs.toLayer({
          'jetty.update': () => Effect.succeed(null),
          'settings.providerUsage': ({ provider }) =>
            Effect.succeed({ provider, connected: false, windows: [] }),
          'models.refresh': () => Effect.succeed(null),
          'settings.setBranchPrefix': () => Effect.succeed(null),
          'settings.info': () =>
            Effect.succeed({
              home: '/jetty',
              userHome: '/user',
              databaseBytes: 0,
              sharedPreferences: '',
            }),
          'settings.setDefaultEnvironment': () => Effect.succeed(null),
          'settings.setCodexSandbox': () => Effect.succeed(null),
          'project.branches': () =>
            Effect.succeed({
              git: 'ok' as const,
              defaultRef: 'origin/main',
              currentBranch: 'main',
              branches: [],
            }),
          'thread.worktreeChanges': () => Effect.succeed({ count: 0 }),
          'thread.retrySetup': () => Effect.succeed(null),
          'thread.compact': () => Effect.succeed(null),
          'thread.continue': () => Effect.succeed(null),
          'settings.setJobModel': () => Effect.succeed(null),
          'settings.setAgentBehaviour': () => Effect.succeed(null),
          'github.connection': () => Effect.succeed({ state: 'connected' as const }),
          'user.identity': () => Effect.succeed({ login: null, name: 'Test', avatarUrl: null }),
          'project.create': ({ path }) =>
            Effect.succeed({
              project: { id: 'project', path, title: 'Project', createdAt: 0 },
            }),
          'project.delete': () => Effect.succeed(null),
          'project.setIcon': () => Effect.succeed(null),
          'project.rename': () => Effect.succeed(null),
          'fs.browse': ({ partialPath }) =>
            Effect.succeed({ parentPath: partialPath, entries: [] }),
          'fs.search': () => Effect.succeed({ files: [] }),
          'skills.list': () => Effect.succeed({ skills: [] }),
          'thread.create': ({ id, projectId }) =>
            Effect.succeed({
              thread: {
                id,
                projectId,
                environment: 'local' as const,
                title: 'Thread',
                status: 'idle' as const,
                archived: false,
                pinned: false,
                updatedAt: 0,
              },
            }),
          'thread.archive': () => Effect.succeed(null),
          'thread.searchArchived': () => Effect.succeed({ hits: [] }),
          'thread.rename': () => Effect.succeed(null),
          'thread.pin': () => Effect.succeed(null),
          'thread.setPermissionMode': () => Effect.succeed(null),
          'thread.delete': () => Effect.succeed(null),
          'thread.history': () =>
            Effect.succeed({
              items: [],
              start: 0,
              total: 0,
              seq: 0,
              turnOutcomes: {},
              turnLoadouts: {},
              todoUpdates: {},
            }),
          'thread.toolOutputs': () => Effect.succeed({ seq: 0, outputs: [] }),
          'thread.diff': () => Effect.succeed({ diff: '' }),
          'thread.diffFile': () => Effect.succeed({ before: null, after: null }),
          'thread.readFile': () => Effect.succeed({ contents: null }),
          'thread.readDirectory': () => Effect.succeed({ entries: [] }),
          'thread.writeFile': () => Effect.succeed({ saved: true as const }),
          'pullRequest.link': () =>
            Effect.fail({ code: 'not_found' as const, message: 'Not found' }),
          'pullRequest.unlink': () =>
            Effect.fail({ code: 'not_found' as const, message: 'Not found' }),
          'pullRequest.prefetch': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'issue.prefetch': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'not_found' as const }),
          'pullRequest.refresh': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.diffFile': () => Effect.succeed({ before: '', after: '' }),
          'pullRequest.guide': () =>
            Effect.succeed({ status: 'skipped', headSha: 'head', outdated: false }),
          'pullRequest.reviewerCandidates': () =>
            Effect.succeed({ candidates: [], truncated: false }),
          'pullRequest.setReviewRequest': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.updateTitle': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.updateBody': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.setState': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.comment': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.reply': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.resolveThread': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.setViewed': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.commitFiles': () => Effect.succeed({ files: [], parentSha: null }),
          'pullRequest.merge': ({ repo, number }) =>
            Effect.succeed({ repo, number, status: 'loading' as const }),
          'pullRequest.uploadAttachment': () =>
            Effect.succeed({ url: 'https://github.com/user-attachments/assets/example' }),
          'pullRequest.subscribe': ({ repo, number }) =>
            Stream.succeed({ repo, number, status: 'loading' as const }),
          'pullRequestList.prefetch': () => Effect.succeed([]),
          'pullRequestList.refresh': ({ tab }) =>
            Effect.succeed({ tab, status: 'loading' as const }),
          'pullRequestList.subscribe': ({ tab }) =>
            Stream.succeed({ tab, status: 'loading' as const }),
          'queue.add': () => Effect.succeed(null),
          'queue.edit': () => Effect.succeed(null),
          'queue.hold': () => Effect.succeed(null),
          'queue.release': () => Effect.succeed(null),
          'queue.remove': () => Effect.succeed(null),
          'queue.restore': () => Effect.succeed(null),
          'queue.sendNow': () => Effect.succeed(null),
          'turn.start': () =>
            Effect.fail({ code: 'not_found' as const, message: 'Thread not found' }),
          'turn.interrupt': () => Effect.succeed(null),
          'background.stop': () => Effect.succeed(null),
          'workflow.stop': () => Effect.succeed(null),
          'approval.respond': () => Effect.succeed(null),
          'secret.respond': () => Effect.succeed(null),
          'question.respond': () => Effect.succeed(null),
          'question.dismiss': () => Effect.succeed(null),
          'bot.create': (params) =>
            Effect.succeed({
              bot: {
                ...params,
                checkIns: true,
                createdAt: 0,
                activity: 'typing' as const,
                needsYou: false,
                failed: false,
                unread: false,
                archived: false,
                tasks: [],
                allowRules: [],
              },
            }),
          'bot.update': () => Effect.fail({ code: 'not_found' as const, message: 'Bot not found' }),
          'bot.archive': () =>
            Effect.fail({ code: 'not_found' as const, message: 'Bot not found' }),
          'bot.delete': () => Effect.succeed(null),
          'bot.conversation': () => Effect.succeed({ messages: [] }),
          'bot.send': () => Effect.succeed(null),
          'bot.setAllowRules': () => Effect.succeed(null),
          'bot.getInstructions': () => Effect.succeed({ instructions: '' }),
          'bot.saveInstructions': () => Effect.succeed({ saved: true as const }),
          'bot.markSeen': () => Effect.succeed(null),
          'chrome.subscribe': () =>
            Stream.succeed({
              type: 'snapshot' as const,
              serverTime: 0,
              projects: [],
              threads: [],
              bots: [],
              botThreads: [],
            }),
          'github.activity': () => Stream.never,
          'bot.presence': () => Stream.never,
          'thread.subscribe': ({ threadId }) =>
            threadId === 'missing'
              ? Stream.fail({ code: 'not_found' as const, message: 'Thread not found' })
              : Stream.succeed({ type: 'ready' as const, seq: 0 }).pipe(
                  Stream.concat(Stream.never),
                  Stream.ensuring(Deferred.succeed(released, undefined))
                ),
        })
        const client = yield* RpcTest.makeClient(JettyRpcs).pipe(Effect.provide(handlers))
        const result: { readonly project: Project } = yield* client['project.create']({
          path: '/workspace',
        })
        expect(result.project.path).toBe('/workspace')
        const failure: WireError = yield* client['turn.start']({
          threadId: 'missing',
          text: 'hello',
        }).pipe(Effect.flip)
        expect(failure).toEqual({ code: 'not_found', message: 'Thread not found' })
        const streamFailure: WireError = yield* client['thread.subscribe']({
          threadId: 'missing',
        }).pipe(Stream.runCollect, Effect.flip)
        expect(streamFailure).toEqual(failure)
        const updates = yield* client['thread.subscribe']({ threadId: 'thread', afterSeq: 0 }).pipe(
          Stream.take(1),
          Stream.runCollect
        )
        expect(updates).toEqual([{ type: 'ready', seq: 0 }])
        yield* Deferred.await(released)
      })
    )
  )
})
