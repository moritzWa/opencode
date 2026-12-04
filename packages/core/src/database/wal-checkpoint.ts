export * as WalCheckpoint from "./wal-checkpoint.js"

import { Effect } from "effect"

/**
 * Runs WAL checkpoints on a worker thread, scoped to the database's layer. The caller turns SQLite's inline
 * auto-checkpoint off for the main connection once this succeeds: an auto-checkpoint fsyncs on the committing thread
 * (bun's SQLite uses F_FULLFSYNC), which blocked the server's event loop for seconds while several agents wrote.
 * Fails, leaving auto-checkpoint on, when the worker cannot start. `onLost` runs if the worker dies while the
 * database is still open.
 */
export const start = (filename: string, onLost: () => void, intervalMs = 2000) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const { Worker } = await import("node:worker_threads")
        const worker = new Worker(new URL("./wal-checkpoint-worker.js", import.meta.url), {
          workerData: { filename, intervalMs },
        })
        try {
          await new Promise<void>((resolve, reject) => {
            worker.once("message", () => resolve())
            worker.once("error", reject)
            worker.once("exit", (code) => reject(new Error(`wal checkpoint worker exited with code ${code}`)))
          })
        } catch (cause) {
          void worker.terminate()
          throw cause
        }
        worker.removeAllListeners()
        worker.unref()
        return worker
      },
      catch: (cause) => cause,
    }).pipe(
      Effect.tap((worker) =>
        Effect.sync(() => {
          worker.once("exit", onLost)
          worker.once("error", () => {})
        }),
      ),
    ),
    (worker) =>
      Effect.promise(async () => {
        worker.removeAllListeners()
        await worker.terminate()
      }),
  )
