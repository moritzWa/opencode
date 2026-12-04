// Worker entry: checkpoints the write-ahead log on its own connection so the main thread never waits for the
// checkpoint's fsync (bun's SQLite fsyncs with F_FULLFSYNC, seconds long when the disk is busy).
import { Database } from "bun:sqlite"
import { parentPort, workerData } from "node:worker_threads"

const { filename, intervalMs } = workerData as { filename: string; intervalMs: number }
const db = new Database(filename)
db.exec("PRAGMA busy_timeout = 5000")
setInterval(() => {
  try {
    db.exec("PRAGMA wal_checkpoint(PASSIVE)")
  } catch {}
}, intervalMs)
parentPort?.postMessage("ready")
