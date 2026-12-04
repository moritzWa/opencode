import type { LocationRef } from "@opencode/client"
import { createMemo } from "solid-js"
import { useData } from "../context/data"
import { hasConnectedProvider } from "../util/connected-provider"

/** Whether `location` (the default Location when omitted) has a connection; see `hasConnectedProvider`. */
export function useConnected(location?: () => LocationRef | undefined) {
  const data = useData()
  return createMemo(() =>
    hasConnectedProvider({
      integrations: data.location.integration.list(location?.()),
      providers: data.location.provider.list(location?.()),
      models: data.location.model.list(location?.()),
    }),
  )
}
