import { ConflictError, ValidationError } from "@/core/errors"
import { TARGET_IDS } from "@/core/nodes"
import type { CanonicalNode, TargetId } from "@/core/nodes"
import { MAX_CHECK_BATCH } from "@/core/subscriptions"
import { checkProxyNodes } from "@/platform/node-checker"
import { subscriptionDelivery, subscriptionPublishing } from "@/server/subscription-services"
import { AdminFailure } from "@/shared/admin-error"
import type { CredentialPayload, SubscriptionListPayload, SubscriptionPayload } from "./contract"

export async function listSubscriptions(): Promise<SubscriptionListPayload> {
  return { subscriptions: await subscriptionPublishing().list() }
}

export async function getSubscription({ id }: { id: string }): Promise<SubscriptionPayload> {
  const subscription = await subscriptionPublishing().get(id)
  if (!subscription) throw new AdminFailure("not_found", "Subscription not found.")
  return { subscription }
}

export async function createSubscription({
  draft,
  origin,
}: {
  draft: unknown
  origin: string
}): Promise<CredentialPayload> {
  try {
    const { token, ...subscription } = await subscriptionPublishing().publish(draft)
    return { subscription, token, url: new URL(`/subscribe/${token}`, origin).toString() }
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new AdminFailure("invalid_definition", error.message, { cause: error })
    }
    throw error
  }
}

export async function updateSubscription({
  id,
  patch,
}: {
  id: string
  patch: unknown
}): Promise<SubscriptionPayload> {
  try {
    const subscription = await subscriptionPublishing().update(id, patch)
    if (!subscription) throw new AdminFailure("not_found", "Subscription not found.")
    return { subscription }
  } catch (error) {
    if (error instanceof ConflictError) {
      throw new AdminFailure("conflict", error.message, { cause: error })
    }
    if (error instanceof ValidationError) {
      throw new AdminFailure("invalid_definition", error.message, { cause: error })
    }
    throw error
  }
}

export async function readSubscriptionSnapshot({
  id,
  target,
}: {
  id: string
  target: string
}): Promise<{
  snapshot: { content: string; nodeCount: number; subscriptionVersion: number } | null
}> {
  if (!TARGET_IDS.includes(target as TargetId)) {
    throw new AdminFailure("invalid_request", `Unsupported client: ${target}`)
  }
  const artifact = await subscriptionPublishing().readSnapshot(id, target as TargetId)
  if (!artifact) return { snapshot: null }
  return {
    snapshot: {
      content: artifact.content,
      nodeCount: artifact.nodeCount,
      subscriptionVersion: artifact.subscriptionVersion,
    },
  }
}

export async function removeSubscription({ id }: { id: string }): Promise<void> {
  if (!(await subscriptionPublishing().revoke(id))) {
    throw new AdminFailure("not_found", "Subscription not found.")
  }
}

export async function rotateSubscriptionToken({
  id,
  origin,
}: {
  id: string
  origin: string
}): Promise<CredentialPayload> {
  const rotated = await subscriptionPublishing().rotateToken(id)
  if (!rotated) throw new AdminFailure("not_found", "Subscription not found.")
  return {
    subscription: rotated.subscription,
    token: rotated.token,
    url: new URL(`/subscribe/${rotated.token}`, origin).toString(),
  }
}

export interface CheckCandidate {
  type: string
  name: string
  server: string
  port: number
  username?: string
  password?: string
  tls?: boolean
}

export async function prepareSubscriptionCheck({ id }: { id: string }): Promise<
  | {
      status: "ready"
      subscriptionId: string
      subscriptionVersion: number
      target: TargetId
      candidates: CheckCandidate[]
      nodesJson: string
      responseHeaders: Record<string, string>
    }
  | { status: "unavailable"; error: string }
> {
  const outcome = await subscriptionDelivery().prepareCheck(id)
  if (outcome.kind === "not-found") {
    throw new AdminFailure("not_found", "Subscription not found.")
  }
  if (outcome.kind === "unavailable") {
    return { status: "unavailable", error: outcome.error.message }
  }
  return {
    status: "ready",
    subscriptionId: outcome.subscriptionId,
    subscriptionVersion: outcome.subscriptionVersion,
    target: outcome.target,
    candidates: outcome.nodes.map((node) => ({
      type: node.type,
      name: node.name,
      server: node.server,
      port: node.port,
      username: typeof node.username === "string" ? node.username : undefined,
      password: typeof node.password === "string" ? node.password : undefined,
      tls: typeof node.tls === "boolean" ? node.tls : undefined,
    })),
    nodesJson: JSON.stringify(outcome.nodes),
    responseHeaders: outcome.responseHeaders,
  }
}

export async function checkNodeBatch({
  nodes,
  timeoutMs,
}: {
  nodes: CheckCandidate[]
  timeoutMs?: number
}): Promise<{ results: Array<{ ok: boolean; error: string }> }> {
  if (nodes.length > MAX_CHECK_BATCH) {
    throw new AdminFailure("invalid_request", `Batch size cannot exceed ${MAX_CHECK_BATCH} nodes.`)
  }
  const results = await checkProxyNodes(nodes as CanonicalNode[], { timeoutMs })
  return {
    results: results.map((result) => ({ ok: result.ok, error: result.error })),
  }
}

export async function commitSubscriptionCheck(input: {
  id: string
  subscriptionVersion: number
  target: string
  nodesJson: string
  validIndices: number[]
  totalNodeCount: number
  failedNodeCount: number
  responseHeaders: Record<string, string>
  firstError?: string
}): Promise<{
  status: "refreshed" | "stale" | "unavailable"
  nodeCount?: number
  totalNodeCount?: number
  failedNodeCount?: number
  error?: string
}> {
  if (!TARGET_IDS.includes(input.target as TargetId)) {
    throw new AdminFailure("invalid_request", `Unsupported client: ${input.target}`)
  }
  let allNodes: CanonicalNode[]
  try {
    const parsed: unknown = JSON.parse(input.nodesJson)
    if (!Array.isArray(parsed)) throw new Error("nodesJson must be an array")
    allNodes = parsed as CanonicalNode[]
  } catch (error) {
    throw new AdminFailure("invalid_request", "Invalid node payload.", { cause: error })
  }
  const validNodes = input.validIndices
    .map((index) => allNodes[index])
    .filter((node): node is CanonicalNode => Boolean(node))
  const outcome = await subscriptionDelivery().commitCheck({
    id: input.id,
    subscriptionVersion: input.subscriptionVersion,
    target: input.target as TargetId,
    validNodes,
    totalNodeCount: input.totalNodeCount,
    failedNodeCount: input.failedNodeCount,
    responseHeaders: input.responseHeaders,
    firstError: input.firstError,
  })
  if (outcome.kind === "not-found") {
    throw new AdminFailure("not_found", "Subscription not found.")
  }
  if (outcome.kind === "stale") return { status: "stale" }
  if (outcome.kind === "unavailable") {
    return { status: "unavailable", error: outcome.error.message }
  }
  return {
    status: "refreshed",
    nodeCount: outcome.artifact.nodeCount,
    totalNodeCount: outcome.artifact.totalNodeCount,
    failedNodeCount: outcome.artifact.failedNodeCount,
  }
}
