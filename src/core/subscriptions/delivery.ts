import { ValidationError } from "@/core/errors"
import { compileNodeList, renderNodesForTarget } from "@/core/nodes"
import type { CanonicalNode, TargetId } from "@/core/nodes"
import { validateDocument } from "./document-validation"
import type { CheckNodesFn } from "./node-checker"
import { readSubscriptionSource, subscriptionSourceHosts } from "./source-resolver"
import type { ResolveSourceOptions } from "./source-resolver"
import { isPlausibleToken } from "./token"
import type {
  DeliveryArtifact,
  DeliveryArtifactMetadata,
  SubscriptionDeliveryRepository,
  SubscriptionMetadata,
} from "./types"
import { isCompatibleArtifact, wrapArtifact } from "./wrapper"

export const DEFAULT_FRESH_ARTIFACT_MS = 60_000
const DEFAULT_MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000
/** Maximum nodes checked inline in a single Worker invocation to stay below CF subrequest limits. */
export const MAX_INLINE_CHECK_NODES = 12

export interface DeliveryResult {
  subscription: SubscriptionMetadata
  artifact: DeliveryArtifactMetadata
  content: string | null
  stale: boolean
}

export type DeliveryOutcome =
  | { kind: "delivered"; delivery: DeliveryResult }
  | { kind: "not-found" }
  | { kind: "disabled" }
  | { kind: "unavailable"; error: Error }

export type RefreshOutcome =
  | { kind: "refreshed"; artifact: DeliveryArtifactMetadata }
  | { kind: "not-found" }
  | { kind: "unavailable"; error: Error }

export type PrepareCheckOutcome =
  | {
      kind: "ready"
      subscriptionId: string
      subscriptionVersion: number
      target: TargetId
      nodes: CanonicalNode[]
      responseHeaders: Record<string, string>
    }
  | { kind: "not-found" }
  | { kind: "unavailable"; error: Error }

export type CommitCheckOutcome =
  | { kind: "refreshed"; artifact: DeliveryArtifactMetadata }
  | { kind: "not-found" }
  | { kind: "stale" }
  | { kind: "unavailable"; error: Error }

interface SubscriptionDeliveryOptions {
  freshArtifactMs?: number
  maxStaleMs?: number
  resolveHost?: ResolveSourceOptions["resolveHost"]
  checkNodes?: CheckNodesFn
}

export class SubscriptionDelivery {
  private readonly freshArtifactMs: number
  private readonly maxStaleMs: number
  private readonly resolveHost: ResolveSourceOptions["resolveHost"]
  private readonly checkNodes: CheckNodesFn | undefined

  constructor(
    private readonly repository: SubscriptionDeliveryRepository,
    options: SubscriptionDeliveryOptions = {},
  ) {
    this.freshArtifactMs = options.freshArtifactMs ?? DEFAULT_FRESH_ARTIFACT_MS
    this.maxStaleMs = options.maxStaleMs ?? DEFAULT_MAX_STALE_MS
    this.resolveHost = options.resolveHost
    this.checkNodes = options.checkNodes
  }

  async deliver(
    token: string,
    target?: TargetId,
    knownEtag?: string | null,
  ): Promise<DeliveryOutcome> {
    if (!isPlausibleToken(token)) return { kind: "not-found" }
    // A changed definition invalidates the whole attempt, not only its cache write. Retry once
    // against the original credential so a rotated token cannot acquire the new definition.
    /* oxlint-disable no-await-in-loop -- Each retry must observe the previous attempt's invalidation. */
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const subscription = await this.repository.findMetadataByToken(token)
      if (!subscription) return { kind: "not-found" }
      if (!subscription.enabled) return { kind: "disabled" }
      const outcome = await this.deliverVersion(subscription, target, knownEtag)
      if (await this.repository.isCurrent(subscription.id, subscription.version, token))
        return outcome
    }
    /* oxlint-enable no-await-in-loop */
    return {
      kind: "unavailable",
      error: new Error("The subscription kept changing during delivery."),
    }
  }

  /**
   * Forces a fresh compile + connectivity check for a subscription's default target and persists
   * the resulting artifact or failure state. Used by the admin dashboard for live health status.
   */
  async refreshById(id: string): Promise<RefreshOutcome> {
    const subscription = await this.repository.findMetadataById(id)
    if (!subscription) return { kind: "not-found" }
    const refreshed = await this.refresh(subscription, subscription.defaultTarget)
    if (refreshed.kind === "unavailable") {
      await this.recordFailure(subscription, refreshed.error)
      return refreshed
    }
    try {
      await this.repository.saveArtifactIfCurrent(refreshed.artifact, refreshed.artifact.createdAt)
    } catch (error) {
      console.warn("Unable to save refreshed subscription artifact", {
        subscriptionId: subscription.id,
        target: subscription.defaultTarget,
        error,
      })
    }
    return { kind: "refreshed", artifact: refreshed.artifact }
  }

  /**
   * Compiles the subscription source into candidate rendered nodes without opening outbound proxy
   * sockets, so the caller can probe large node lists in small Cloudflare-safe batches.
   */
  async prepareCheck(id: string): Promise<PrepareCheckOutcome> {
    const subscription = await this.repository.findMetadataById(id)
    if (!subscription) return { kind: "not-found" }
    const source = await this.repository.findSource(subscription.id, subscription.version)
    if (!source) {
      const error = new Error("The subscription source is gone.")
      await this.recordFailure(subscription, error)
      return { kind: "unavailable", error }
    }
    try {
      const resolved = await readSubscriptionSource(source, {
        allowedHosts: subscriptionSourceHosts(source),
        resolveHost: this.resolveHost,
      })
      if (resolved.kind === "unavailable") {
        await this.recordFailure(subscription, resolved.error)
        return resolved
      }
      const compiled = compileNodeList({
        source: resolved.source.contents,
        target: subscription.defaultTarget,
        processors: subscription.processors,
      })
      validateDocument(compiled, subscription.defaultTarget)
      return {
        kind: "ready",
        subscriptionId: subscription.id,
        subscriptionVersion: subscription.version,
        target: subscription.defaultTarget,
        nodes: compiled.renderedNodes,
        responseHeaders: resolved.source.responseHeaders,
      }
    } catch (error) {
      if (error instanceof ValidationError) {
        await this.recordFailure(subscription, error)
        return { kind: "unavailable", error }
      }
      throw error
    }
  }

  /**
   * Persists the filtered valid-node artifact after client-batched connectivity checking completes.
   */
  async commitCheck(input: {
    id: string
    subscriptionVersion: number
    target: TargetId
    validNodes: CanonicalNode[]
    totalNodeCount: number
    failedNodeCount: number
    responseHeaders: Record<string, string>
    firstError?: string
  }): Promise<CommitCheckOutcome> {
    const subscription = await this.repository.findMetadataById(input.id)
    if (!subscription) return { kind: "not-found" }
    if (subscription.version !== input.subscriptionVersion) return { kind: "stale" }

    if (input.validNodes.length === 0) {
      const error = new Error(
        input.firstError
          ? `全部 ${input.totalNodeCount} 个节点检测失败：${input.firstError}`
          : `全部 ${input.totalNodeCount} 个节点检测失败`,
      )
      await this.recordFailure(subscription, error)
      return { kind: "unavailable", error }
    }

    try {
      const rendered = renderNodesForTarget(input.validNodes, input.target)
      const compiled = {
        nodes: input.validNodes,
        detectedFormat: "checked",
        diagnostics: rendered.diagnostics,
        content: rendered.content,
        contentType: rendered.contentType,
        fileExtension: rendered.fileExtension,
        renderedNodes: rendered.renderedNodes,
      }
      validateDocument(compiled, input.target)
      const artifact = await wrapArtifact({
        compiled,
        subscription,
        target: input.target,
        responseHeaders: input.responseHeaders,
        totalNodeCount: input.totalNodeCount,
        failedNodeCount: input.failedNodeCount,
      })
      await this.repository.saveArtifactIfCurrent(artifact, artifact.createdAt)
      return { kind: "refreshed", artifact }
    } catch (error) {
      if (error instanceof ValidationError) {
        await this.recordFailure(subscription, error)
        return { kind: "unavailable", error }
      }
      throw error
    }
  }

  private async deliverVersion(
    subscription: SubscriptionMetadata,
    target?: TargetId,
    knownEtag?: string | null,
  ): Promise<DeliveryOutcome> {
    const selectedTarget = target ?? subscription.defaultTarget
    const cached = await this.repository.findArtifact(
      subscription.id,
      selectedTarget,
      subscription.version,
    )
    if (this.isReusable(cached, subscription)) {
      const reused = await this.serve(subscription, cached, knownEtag, false)
      if (reused) return { kind: "delivered", delivery: reused }
    }

    const refreshed = await this.refresh(subscription, selectedTarget, cached)
    if (refreshed.kind === "unavailable") {
      await this.recordFailure(subscription, refreshed.error)
      const fallback = await this.repository.findArtifact(
        subscription.id,
        selectedTarget,
        subscription.version,
      )
      if (
        fallback?.subscriptionVersion === subscription.version &&
        isCompatibleArtifact(fallback) &&
        Date.now() - Date.parse(fallback.createdAt) < this.maxStaleMs
      ) {
        const served = await this.serve(subscription, fallback, knownEtag, true)
        if (served) {
          console.warn("Subscription refresh failed; serving stale artifact", {
            subscriptionId: subscription.id,
            target: selectedTarget,
            error: refreshed.error,
          })
          return { kind: "delivered", delivery: served }
        }
      }
      return refreshed
    }

    try {
      await this.repository.saveArtifactIfCurrent(refreshed.artifact, refreshed.artifact.createdAt)
    } catch (error) {
      console.warn("Unable to save compiled subscription artifact", {
        subscriptionId: subscription.id,
        target: selectedTarget,
        error,
      })
    }
    return {
      kind: "delivered",
      delivery: {
        subscription,
        artifact: refreshed.artifact,
        content: refreshed.artifact.etag === knownEtag ? null : refreshed.artifact.content,
        stale: false,
      },
    }
  }

  private async recordFailure(subscription: SubscriptionMetadata, error: Error) {
    try {
      await this.repository.recordDelivery(subscription.id, subscription.version, {
        error: error.message,
      })
    } catch (recordError) {
      console.warn("Unable to record subscription refresh failure", {
        subscriptionId: subscription.id,
        error: recordError,
      })
    }
  }

  private async refresh(
    subscription: SubscriptionMetadata,
    target: TargetId,
    existingArtifact: DeliveryArtifactMetadata | null = null,
  ): Promise<
    { kind: "ready"; artifact: DeliveryArtifact } | { kind: "unavailable"; error: Error }
  > {
    const source = await this.repository.findSource(subscription.id, subscription.version)
    if (!source) {
      return { kind: "unavailable", error: new Error("The subscription source is gone.") }
    }

    try {
      const resolved = await readSubscriptionSource(source, {
        allowedHosts: subscriptionSourceHosts(source),
        resolveHost: this.resolveHost,
      })
      if (resolved.kind === "unavailable") return resolved

      const compiled = compileNodeList({
        source: resolved.source.contents,
        target,
        processors: subscription.processors,
      })
      validateDocument(compiled, target)

      let finalCompiled = compiled
      const totalNodeCount = compiled.renderedNodes.length
      let failedNodeCount = 0

      if (this.checkNodes) {
        if (compiled.renderedNodes.length > MAX_INLINE_CHECK_NODES) {
          // Too many nodes to probe inside one Worker request without hitting CF subrequest limits.
          // Preserve an already-checked same-version artifact if one exists rather than overwriting it.
          if (
            existingArtifact?.subscriptionVersion === subscription.version &&
            isCompatibleArtifact(existingArtifact)
          ) {
            const stored = await this.repository.readArtifact(
              subscription.id,
              target,
              subscription.version,
            )
            if (stored && isCompatibleArtifact(stored)) {
              return { kind: "ready", artifact: stored }
            }
          }
        } else {
          const results = await this.checkNodes(compiled.renderedNodes)
          const validNodes = results.filter((result) => result.ok).map((result) => result.node)
          failedNodeCount = totalNodeCount - validNodes.length

          if (validNodes.length === 0) {
            const firstError = results.find((result) => !result.ok)?.error
            return {
              kind: "unavailable",
              error: new Error(
                firstError
                  ? `全部 ${totalNodeCount} 个节点检测失败：${firstError}`
                  : `全部 ${totalNodeCount} 个节点检测失败`,
              ),
            }
          }

          if (failedNodeCount > 0) {
            const rerendered = renderNodesForTarget(validNodes, target)
            finalCompiled = {
              ...compiled,
              content: rerendered.content,
              renderedNodes: rerendered.renderedNodes,
              diagnostics: [...compiled.diagnostics, ...rerendered.diagnostics],
            }
            validateDocument(finalCompiled, target)
          }
        }
      }

      return {
        kind: "ready",
        artifact: await wrapArtifact({
          compiled: finalCompiled,
          subscription,
          target,
          responseHeaders: resolved.source.responseHeaders,
          totalNodeCount,
          failedNodeCount,
        }),
      }
    } catch (error) {
      if (error instanceof ValidationError) return { kind: "unavailable", error }
      throw error
    }
  }

  private async serve(
    subscription: SubscriptionMetadata,
    artifact: DeliveryArtifactMetadata,
    knownEtag: string | null | undefined,
    stale: boolean,
  ): Promise<DeliveryResult | null> {
    if (artifact.etag === knownEtag) return { subscription, artifact, content: null, stale }
    const read = await this.repository.readArtifact(
      subscription.id,
      artifact.target,
      subscription.version,
    )
    return read === null || !isCompatibleArtifact(read)
      ? null
      : { subscription, artifact: read, content: read.content, stale }
  }

  private isReusable(
    artifact: DeliveryArtifactMetadata | null,
    subscription: SubscriptionMetadata,
  ): artifact is DeliveryArtifactMetadata {
    return (
      artifact?.subscriptionVersion === subscription.version &&
      isCompatibleArtifact(artifact) &&
      Date.now() - Date.parse(artifact.createdAt) < this.freshArtifactMs
    )
  }
}
