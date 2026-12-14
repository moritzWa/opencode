import { EOL } from "os"
import { Effect, FileSystem, Option, Schema } from "effect"
import { Global } from "@opencode/util/global"
import { RestartRecovery } from "@opencode/util/restart-recovery"
import path from "node:path"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.restart,
  Effect.fn("cli.service.restart")(function* (input) {
    const configured = yield* ServiceConfig.options()
    const file = Option.match(input.serviceFile, { onNone: () => configured.file, onSome: path.resolve })
    const options = { ...configured, file, env: { ...configured.env, OPENCODE_SERVICE_FILE: file } }
    const expectedPID = Option.getOrUndefined(input.expectedPid)
    if (Option.isSome(input.recoveryScope) && (!input.safe || expectedPID === undefined))
      return yield* Effect.fail(new Error("--recovery-scope requires --safe and --expected-pid"))
    if (Option.isSome(input.recoveryScope)) {
      if (expectedPID === undefined) return yield* Effect.fail(new Error("Missing expected source PID"))
      const fs = yield* FileSystem.FileSystem
      const global = yield* Global.Service
      const scope = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RestartRecovery.Scope))(
        yield* fs.readFileString(input.recoveryScope.value),
      )
      const previous = yield* RestartRecovery.read(global.state)
      const retry =
        previous?.scope.id === scope.id && previous.sourcePID === expectedPID && previous.serviceFile === file
      const current = yield* fs.readFileString(file).pipe(Effect.option)
      const info = Option.isSome(current)
        ? yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Service.Info))(current.value)
        : undefined
      const sourceAlive = yield* Effect.try(() => {
        process.kill(expectedPID, 0)
        return true
      }).pipe(Effect.orElseSucceed(() => false))
      // A retry after the source exited must start/adopt the successor, never stop it a second time.
      if (
        retry &&
        (info?.pid !== expectedPID ||
          info?.id !== previous.sourceID ||
          info?.url !== previous.sourceURL ||
          !sourceAlive)
      ) {
        const transport = yield* Service.ensure(options)
        process.stdout.write(transport.url + EOL)
        return
      }
      if (info?.pid !== expectedPID) return yield* Effect.fail(new Error("Service registration changed before restart"))
      if (!retry)
        yield* RestartRecovery.write(global.state, {
          scope,
          sourcePID: expectedPID,
          sourceID: info.id,
          sourceURL: info.url,
          serviceFile: file,
          losses: {},
          complete: false,
        })
    }
    // Safe replacement requires the handoff. Ordinary restart retains its existing stop behavior.
    yield* Service.stop({ ...options, safe: input.safe, expectedPID })
    const transport = yield* Service.ensure(options)
    process.stdout.write(transport.url + EOL)
  }),
)
