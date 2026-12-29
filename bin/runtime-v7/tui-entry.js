import runtime from "./tui.js"
import config from "./hooks-config.cjs"

export default {
  id: runtime.id,
  async setup(ctx) {
    const directory = ctx.location?.directory ?? ctx.data?.location?.default()?.directory
    if (!config.hooksEnabled(directory)) return
    const release = config.claim(directory, "tui")
    if (!release) return
    try {
      const dispose = await runtime.setup(ctx)
      return async () => { try { await dispose?.() } finally { release() } }
    } catch (error) {
      release()
      throw error
    }
  },
}
