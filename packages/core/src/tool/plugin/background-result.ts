export * as BackgroundResultTool from "./background-result.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { BackgroundNotification } from "../../session/background-notification.js"

export const Input = Schema.Struct({
  jobID: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "The shellID or Code Mode jobID returned when the work backgrounded.",
  }),
  timeout: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 600000 }))).annotate({
    description:
      "Maximum milliseconds to wait, default 120000. A timeout does not consume or suppress any later result.",
  }),
})

export const Plugin = {
  id: "opencode.tool.background-result",
  effect: Effect.fn("BackgroundResultTool.Plugin")(function* (ctx: Context) {
    const notifications = yield* BackgroundNotification.make()
    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "background_result",
          description:
            "Read and consume a shell/Code Mode job's terminal result in this session, waiting natively if necessary. Use this instead of reading an output file when you need the final result now. The terminal output, including failures and nonzero exit details, is durably delivered as this tool result instead of a later background notification. Status running means the wait timed out and later results remain reportable. Already-delivered notices return their known text with status already_delivered; they cannot be recalled. This does not stop work. Do not add a monitor, sleep or repeated output-file reads.",
          options: { codemode: false },
          input: Input,
          output: Schema.String,
          execute: (input, context) =>
            Effect.gen(function* () {
              return {
                output: JSON.stringify(
                  yield* notifications.result(context.sessionID, input.jobID, input.timeout ?? 120000),
                ),
              }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
