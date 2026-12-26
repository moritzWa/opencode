import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { roots } from "#global-roots"
import type { Snapshot, Week } from "./context-quota.js"

const root = roots("agentview").state
const source = root + "/quota-history/observations.db"
let cached: Snapshot | undefined
let refresh = 0

// Agent View records all accounts in one sample every five minutes. Never block on a writer.
export function snapshot(): Snapshot | undefined {
  const now = Math.floor(Date.now() / 1000)
  if (now < refresh) return cached
  refresh = now + 60
  cached = existsSync(source) ? { weeks: [], now } : undefined
  if (!cached) return
  try {
    using db = new Database(source, { readonly: true })
    db.exec("PRAGMA busy_timeout=0")
    const weeks = db
      .query<Week, [number]>(
        `
      SELECT account, percent, resets_at FROM observations
      WHERE at = (SELECT max(at) FROM observations WHERE window='week' AND at >= ?)
      AND window='week'
    `,
      )
      .all(now - 1200)
    if (weeks.length) cached = { weeks, now }
  } catch {
    // An absent or locked quota database means ordinary model defaults.
  }
  return cached
}

// Only the runner supplies an epoch and advances the floor. A client can preview a
// new model without locking a budget in. Keep just the latest cycle per session/model.
let state: Database | undefined
const recent = new Map<string, { epoch: string | undefined; tokens: number; until: number }>()
export function floor(session: string, key: string, epoch: string | undefined, target: number) {
  const id = session + ":" + key
  const hit = recent.get(id)
  if (hit && hit.epoch === epoch && hit.until > Date.now() && hit.tokens >= target) return hit.tokens
  try {
    if (!state) {
      if (!epoch && !existsSync(root + "/context-budgets.db")) return target
      const db = new Database(root + "/context-budgets.db", { create: true })
      db.exec(
        "PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS budgets(session TEXT, model TEXT, epoch TEXT, tokens INTEGER, PRIMARY KEY(session,model))",
      )
      state = db
    }
    const row = state
      .query<{ epoch: string; tokens: number }, [string, string]>(
        "SELECT epoch,tokens FROM budgets WHERE session=? AND model=?",
      )
      .get(session, key)
    const tokens = row && (!epoch || row.epoch === epoch) ? Math.max(row.tokens, target) : target
    if (epoch && (row?.epoch !== epoch || row.tokens !== tokens))
      state.query("INSERT OR REPLACE INTO budgets VALUES (?,?,?,?)").run(session, key, epoch, tokens)
    if (recent.size >= 1024) recent.clear()
    recent.set(id, { epoch, tokens, until: Date.now() + 5000 })
    return tokens
  } catch {
    // A read-only profile still gets the current policy.
  }
  return target
}
