// nitm v7 server plugin (OpenCode 2.6.7): workflow gates and light effects.
// Optional and off by default: nothing here runs unless a project lists this
// package under `plugins`.

import { createRequire } from "node:module"
import { askEngine, askGate, createInterceptor, createSessions, hasRunConsent } from "./opencode-adapter.mjs"
import { createAnalytics } from "./analytics.mjs"
import { createAnswers, createEffects } from "./sink.mjs"

const EVENTS = [
  "model.updated",
  "session.deleted",
  "session.moved",
  "session.forked",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]

// The packaged binary, checked against its pin and copied to a private place.
function packagedEngine() {
  const { resolveEngine, materialize } = createRequire(import.meta.url)("../engine.js")
  return materialize(resolveEngine())
}

export function createPlugin({ engine = packagedEngine, spawn, timeoutMs, configDir, pollMs, sendMs } = {}) {
  return {
    id: "nitm.runtime-v7",
    async setup(ctx) {
      let copy
      const getEngine = () => copy ??= Promise.resolve().then(engine).catch((error) => {
        copy = undefined
        throw error
      })
      let closing
      let detached = false
      const tasks = new Set()
      const track = (work, finishReceipt = false) => {
        if (closing && (!finishReceipt || detached)) return
        const task = Promise.resolve().then(work)
        tasks.add(task)
        const forget = () => tasks.delete(task)
        void task.then(forget, forget)
        return task
      }
      // `factory delivery` and `factory session`; the reply carries its own outcome.
      const call = async (args, cwd, request) => {
        const { file } = await getEngine()
        return (await askEngine({ file, args, cwd, request, spawn, timeoutMs }))?.reply ?? null
      }
      const sessions = createSessions(ctx, {
        configDir,
        timeoutMs,
        damaged: (session) => effects.damaged(session),
        tell: (cwd, request) => call(["factory", "delivery"], cwd, { schemaVersion: 1, ...request }),
        discover: async (cwd, sessionID) => {
          const { file } = await getEngine()
          return askGate({ file, cwd, spawn, timeoutMs, request: { schemaVersion: 1, sessionID, action: "binding", paths: [] } })
        },
        published: (question) => void track(() => quiet(() => Promise.resolve(answers.unowned(question)).catch(() => answers.retryRestore()))),
      })
      const analytics = createAnalytics({ ctx, spawn, timeoutMs, snapshot: (session) => {
        const resolved = sessions.peek(session)
        const info = sessions.cached(session)
        if (!resolved?.binding || !info) return
        return { owner: resolved.sessionID, parent: info.parentID, directory: info.location?.directory,
          checkout: sessions.cached(resolved.sessionID)?.location?.directory,
          job: resolved.binding.job, incarnation: resolved.binding.incarnation }
      } })
      const interceptor = createInterceptor({
        sessions,
        directory: ctx.location?.directory,
        engine: async () => {
          const checked = await getEngine()
          analytics.useEngine(checked?.file)
          return checked
        },
        spawn,
        timeoutMs,
        configDir,
      })
      const effects = createEffects({ ctx, sessions, gateDown: interceptor.down, retry: () => answers.retryRestore(), reminded: analytics.reminder })
      const answers = createAnswers({
        ctx,
        sessions,
        pollMs,
        sendMs,
        call,
        hasConsent: hasRunConsent,
        waiting: effects.waiting,
      })
      const quiet = async (work) => { try { await work() } catch {} }
      const registrations = []
      const register = (domain, name, hook) => quiet(async () => registrations.push(await ctx[domain].hook(name, hook)))

      // The gate goes first and is the only thing allowed to throw.
      await register("tool", "execute.before", (event) => track(async () => {
        // Not awaited: only the gate may hold a tool call up.
        void track(() => quiet(() => effects.start(event.sessionID)))
        await interceptor.before(event)
        void quiet(() => analytics.before(event))
      }))
      await register("tool", "execute.after", (event) => track(async () => {
        if (closing) return quiet(() => effects.preserveQuestion(event))
        try { interceptor.after(event) } catch {}
        void track(() => quiet(() => answers.peek(event.sessionID, effects.answerPointer)))
        await quiet(() => effects.after(event))
        void quiet(() => analytics.after(event))
      }, true))
      await register("shell", "create.before", (event) => track(() => quiet(() => effects.env(event))))

      const abort = new AbortController()
      void quiet(async () => {
        for await (const event of ctx.event.subscribe({ types: EVENTS, signal: abort.signal })) {
          if (abort.signal.aborted) break
          void quiet(() => analytics.event(event))
          if (event.type.startsWith("session.execution.") && event.type !== "session.execution.started") interceptor.ended(event.data?.sessionID)
          // Not awaited: an engine read must not hold up later events.
          void track(() => quiet(() => answers.event(event)))
          await track(() => quiet(() => effects.event(event)))
        }
      })
      void track(() => quiet(() => answers.restore()))

      return () => closing ??= Promise.resolve().then(async () => {
        abort.abort()
        const drained = answers.dispose()
        const stoppedAnalytics = analytics.dispose()
        for (const registration of registrations) await quiet(() => registration.dispose?.())
        detached = true
        await Promise.allSettled([drained, stoppedAnalytics, ...tasks])
        await quiet(() => sessions.retryQuestions())
        await effects.dispose()
        sessions.clear()
        await quiet(async () => (await copy)?.cleanup?.())
      })
    },
  }
}

export default createPlugin()
