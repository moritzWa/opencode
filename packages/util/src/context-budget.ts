import { snapshot, floor } from "#context-quota"
import type { Snapshot, Week } from "./context-quota.js"

const day = 86400
const week = 7 * day

// Match Agent View's capacity trend: demand through the last reset divided by
// remaining supply, including the fraction of each intervening refill.
function trend(rows: Week[], now: number) {
  if (!rows.length) return undefined
  const end = Math.max(...rows.map((row) => row.resets_at))
  let demand = 0
  let supply = 0
  for (const row of rows) {
    const elapsed = week - (row.resets_at - now)
    if (elapsed < 6 * 3600 || elapsed >= week || !(row.percent >= 0 && row.percent <= 100)) return undefined
    demand += (row.percent * (end - now)) / Math.max(day, elapsed)
    supply += 100 - row.percent + (100 * (end - row.resets_at)) / week
  }
  return supply > 0 ? (100 * demand) / supply : Infinity
}

export function target(sample: Snapshot | undefined, provider: string, normal: number, max: number) {
  if (!sample) return normal
  const prefix = provider === "openai" ? "codex:" : "Claude Code-credentials"
  const own = trend(
    sample.weeks.filter((row) => row.account.startsWith(prefix)),
    sample.now,
  )
  if (own === undefined) return normal
  const pressure = Math.max(own, trend(sample.weeks, sample.now) ?? 70)
  if (pressure < 70) return max
  if (pressure < 100) return normal
  return Math.min(normal, pressure < 130 ? 400000 : 250000)
}

type Session = { id: string; metadata?: Readonly<Record<string, unknown>> }
type Model = { providerID: string; id: string }
type Limit = { context: number; input?: number }

export function contextBudget(session: Session, model: Model, limit: Limit, epoch?: string) {
  const key = model.providerID + "/" + model.id
  const astra = key === "openai/gpt-6.3-astra"
  const claude = /^anthropic\/claude-(sonnet|opus)-5-(5|6)$/.test(key)
  if (!astra && !claude) return
  const window = Math.min(limit.input || limit.context, limit.context)
  if (window < 700000) return
  const pinned = session.metadata?.maxContextSession === session.id
  const max = Math.min(astra ? 800000 : 900000, window - (astra ? 72000 : 100000))
  if (pinned) return { tokens: max, pinned }
  const sample = snapshot()
  if (!sample) return
  const normal = Math.min(max, astra ? 650000 : model.id.endsWith("-5") ? 630000 : 900000)
  const proposed = target(sample, model.providerID, normal, max)
  const tokens = Math.min(max, floor(session.id, key, epoch, proposed))
  return { tokens, pinned }
}
