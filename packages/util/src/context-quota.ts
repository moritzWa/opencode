export type Week = { account: string; percent: number; resets_at: number }
export type Snapshot = { weeks: Week[]; now: number }
export function snapshot(): Snapshot | undefined {
  return undefined
}
export function floor(_session: string, _key: string, _epoch: string | undefined, target: number) {
  return target
}
