import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"
import type { TargetId } from "@/core/nodes"
import type { SubscriptionDraft, SubscriptionSummary } from "@/core/subscriptions"
import { useTokenUsable } from "@/features/session"
import { showError, showSuccess } from "@/shared/notify"
import type { CredentialPayload } from "./api/contract"
import * as api from "./api/server-fn"

const NO_SUBSCRIPTIONS: SubscriptionSummary[] = []

// Credentials stay out of query keys; connect clears the cache before changing credentials.
export const keys = {
  snapshot: (id: string, target: TargetId) => ["subscriptions", id, "snapshot", target] as const,
  subscription: (id: string) => ["subscriptions", id] as const,
  subscriptions: ["subscriptions"] as const,
}

function subscriptionsQuery() {
  return queryOptions({
    queryKey: keys.subscriptions,
    queryFn: () => api.listSubscriptions().then((payload) => payload.subscriptions),
  })
}

function subscriptionQuery(id: string) {
  return queryOptions({
    queryKey: keys.subscription(id),
    queryFn: () => api.getSubscription({ data: { id } }).then((payload) => payload.subscription),
    staleTime: 0,
  })
}

function invalidateSubscriptions(client: QueryClient) {
  return client.invalidateQueries({ queryKey: keys.subscriptions })
}

async function refreshInBackground(client: QueryClient, id: string) {
  try {
    await api.refreshSubscription({ data: { id } })
    await invalidateSubscriptions(client)
  } catch {
    // Best-effort live check after mutation; dashboard polling and manual check can retry.
  }
}

export function useSubscriptions() {
  // A key the API has already refused buys nothing here: the gate is about to take this page away, so
  // firing the read would only spend a round trip to be told again.
  const query = useQuery({ ...subscriptionsQuery(), enabled: useTokenUsable() })
  return {
    failure: query.error,
    items: query.data ?? NO_SUBSCRIPTIONS,
    loaded: query.isSuccess,
  }
}

export function useSubscription(id: string | null) {
  const query = useQuery({ ...subscriptionQuery(id ?? ""), enabled: id !== null })

  useEffect(() => {
    if (query.error) showError(query.error, "加载订阅失败。")
  }, [query.error])

  return query.data ?? null
}

export function useSubscriptionSnapshot(id: string, target: TargetId, enabled: boolean) {
  const query = useQuery({
    queryKey: keys.snapshot(id, target),
    queryFn: () => api.readSubscriptionSnapshot({ data: { id, target } }).then((p) => p.snapshot),
    enabled,
  })

  return { failure: query.error, snapshot: query.data ?? null, loaded: query.isSuccess }
}

type SaveResult = CredentialPayload | undefined

async function discardResult(promise: Promise<unknown>): Promise<undefined> {
  await promise
}

export function useSaveSubscription() {
  const client = useQueryClient()

  return useMutation({
    mutationFn: ({
      draft,
      id,
      expectedVersion,
    }: {
      draft: SubscriptionDraft
      id?: string
      expectedVersion?: number
    }): Promise<SaveResult> =>
      id
        ? discardResult(
            api.updateSubscription({ data: { id, patch: { ...draft, expectedVersion } } }),
          )
        : api.createSubscription({ data: { draft } }),
    onSuccess: async (result, { id }) => {
      await invalidateSubscriptions(client)
      showSuccess(id ? "订阅已更新" : "订阅已创建", id ? undefined : "请立即保存新生成的订阅地址。")
      const savedId = id ?? result?.subscription?.id
      if (savedId) void refreshInBackground(client, savedId)
    },
    onError: (error) => showError(error, "保存失败。"),
  })
}

export function useRemoveSubscription() {
  const client = useQueryClient()

  return useMutation({
    mutationFn: (id: string) => api.removeSubscription({ data: { id } }),
    onSuccess: async () => {
      await invalidateSubscriptions(client)
      showSuccess("订阅已删除")
    },
    onError: (error) => showError(error, "删除失败。"),
  })
}

export function useRotateToken() {
  const client = useQueryClient()

  return useMutation({
    mutationFn: (id: string) => api.rotateSubscriptionToken({ data: { id } }),
    onSuccess: async () => {
      await invalidateSubscriptions(client)
      showSuccess("token 已轮换", "旧订阅地址已失效，请保存新的订阅地址。")
    },
    onError: (error) => showError(error, "轮换失败。"),
  })
}

export function useSetSubscriptionEnabled() {
  const client = useQueryClient()

  return useMutation({
    mutationFn: ({
      enabled,
      subscription,
    }: {
      enabled: boolean
      subscription: SubscriptionSummary
    }) =>
      api.updateSubscription({
        data: {
          id: subscription.id,
          patch: { enabled, expectedVersion: subscription.version },
        },
      }),
    onSuccess: async (_result, { enabled, subscription }) => {
      await invalidateSubscriptions(client)
      showSuccess(enabled ? "订阅已启用" : "订阅已停用")
      if (enabled) void refreshInBackground(client, subscription.id)
    },
    onError: (error) => showError(error, "状态更新失败。"),
  })
}

export function useRefreshSubscriptions() {
  const client = useQueryClient()
  const [checking, setChecking] = useState(false)
  const inFlight = useRef(false)
  const clientRef = useRef(client)
  useEffect(() => {
    clientRef.current = client
  }, [client])

  const checkSubscriptions = useCallback(async (ids: string[], options?: { notify?: boolean }) => {
    if (inFlight.current || ids.length === 0) return
    inFlight.current = true
    setChecking(true)
    try {
      for (const id of ids) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- Check sequentially to stay within Worker connection limits and stream live progress.
          await api.refreshSubscription({ data: { id } })
          // oxlint-disable-next-line no-await-in-loop -- Update the dashboard as each subscription completes.
          await invalidateSubscriptions(clientRef.current)
        } catch (error) {
          if (options?.notify) showError(error, "检测订阅失败。")
        }
      }
      if (options?.notify) showSuccess("节点检测已完成")
    } finally {
      inFlight.current = false
      setChecking(false)
    }
  }, [])

  return { checking, checkSubscriptions }
}
