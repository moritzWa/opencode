export * as ToolResultUncertain from "./tool-result-uncertain.js"

/** An operator verifies the existing external outcome first. This command records it; it never executes a tool. */
export const error = (input: { readonly sessionID: string; readonly assistantMessageID: string; readonly callID: string }) => ({
  type: "tool.result-uncertain",
  message: "A tool may have completed without a saved result. Do not repeat it. Verify the existing outcome externally, then record only that verified outcome with: opencode api post /api/experimental/recovery/tool/reconcile --data '" +
    JSON.stringify({ ...input, verified: true, evidence: "<external verification evidence>", outcome: { status: "success", text: "<verified result>" } }) +
    "'. For a verified failure use outcome " + JSON.stringify({ status: "failure", detail: "<verified failure>" }) + ". This does not execute or resume work.",
})
