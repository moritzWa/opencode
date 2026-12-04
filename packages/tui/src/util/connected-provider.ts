import type { IntegrationInfo, ModelInfo, ProviderInfo } from "@opencode/client"

// Any stored or detected connection, or a listed provider with models beyond the keyless OpenCode catalog, such as
// one declared only in config. Matches `anyConnection` in packages/app/src/providers/catalog/providers.ts.
//
// A list that has not loaded yet proves nothing, so it counts as connected: callers use `false` to offer only the free
// models and a connect prompt, which must not replace the picker of a user whose credentials are still loading. The
// server builds models from available providers only, so models of providers beyond OpenCode next to an empty provider
// list mean the two lists were read on either side of a catalog rebuild; that also counts as connected.
export function hasConnectedProvider(input: {
  integrations: readonly Pick<IntegrationInfo, "connections">[] | undefined
  providers: readonly Pick<ProviderInfo, "id">[] | undefined
  models: readonly Pick<ModelInfo, "providerID" | "status">[] | undefined
}) {
  if (!input.integrations || !input.providers || !input.models) return true
  if (input.integrations.some((integration) => integration.connections.length > 0)) return true
  const listed = input.models.filter((model) => model.providerID !== "opencode" && model.status !== "deprecated")
  if (input.providers.length === 0) return listed.length > 0
  const providers = new Set(input.providers.map((provider) => provider.id))
  return listed.some((model) => providers.has(model.providerID))
}
