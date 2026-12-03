import { connect } from "cloudflare:sockets"
import { createNodeChecker } from "@/core/subscriptions"

export const checkProxyNodes = createNodeChecker((address, options) =>
  options ? connect(address, { ...options, allowHalfOpen: false }) : connect(address),
)
