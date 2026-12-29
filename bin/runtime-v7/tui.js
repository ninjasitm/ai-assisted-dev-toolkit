// nitm v7 TUI plugin: one toast when a session's work ends or needs a decision.

const WAIT_MS = 2000

export default {
  id: "nitm.runtime-v7",
  setup(context) {
    const waiting = new Map() // request id -> timer
    const done = new Set()
    let disposed = false

    const once = (id) => {
      if (done.has(id)) return false
      if (done.size >= 1024) done.delete(done.values().next().value)
      done.add(id)
      return true
    }

    // The session, only when it belongs to the project this TUI is showing.
    async function local(sessionID) {
      let session = context.data.session.get(sessionID)
      if (!session) {
        await context.data.session.sync(sessionID)
        session = context.data.session.get(sessionID)
      }
      const here = context.location?.directory ?? context.data.location.default()?.directory
      return here && session?.location?.directory === here ? session : null
    }

    const quiet = async (work) => { try { await work() } catch {} }

    const ended = (failed) => (event) => quiet(async () => {
      const session = await local(event.data.sessionID)
      // Subagents report to their parent, not to the user.
      if (disposed || !session || session.parentID || !once(event.id)) return
      context.ui.toast.show({
        message: failed ? "Session failed." : "Session completed.",
        variant: failed ? "error" : "success",
        sessionID: session.id,
      })
    })

    function asked(kind, sessionID, id) {
      if (disposed || waiting.has(id) || done.has(id)) return
      waiting.set(id, setTimeout(() => quiet(async () => {
        const store = context.data.session[kind]
        await store.sync(sessionID)
        const request = store.list(sessionID)?.find((item) => item.id === id)
        // The TUI's FormInfo has no `state`: the list holds pending requests only, and reply events
        // remove them. (The server plugin's `form.get` keeps answered forms, with `state.status`.)
        const pending = request !== undefined
        if (!pending || !(await local(sessionID))) return
        // A reply while we were looking removes the entry.
        if (disposed || !waiting.has(id) || !once(id)) return
        context.ui.toast.show({ message: "A decision is waiting for you.", variant: "warning", sessionID })
      }).finally(() => waiting.delete(id)), WAIT_MS))
    }

    function resolved(id) {
      clearTimeout(waiting.get(id))
      waiting.delete(id)
    }

    const listeners = [
      context.data.on("session.execution.succeeded", ended(false)),
      context.data.on("session.execution.failed", ended(true)),
      context.data.on("permission.asked", (e) => asked("permission", e.data.sessionID, e.data.id)),
      context.data.on("permission.replied", (e) => resolved(e.data.requestID)),
      context.data.on("form.created", (e) => asked("form", e.data.form.sessionID, e.data.form.id)),
      context.data.on("form.replied", (e) => resolved(e.data.id)),
      context.data.on("form.cancelled", (e) => resolved(e.data.id)),
    ]

    return () => {
      disposed = true
      for (const timer of waiting.values()) clearTimeout(timer)
      waiting.clear()
      for (const dispose of listeners) dispose()
    }
  },
}
