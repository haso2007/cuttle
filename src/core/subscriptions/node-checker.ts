import type { CanonicalNode } from "@/core/nodes"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const DEFAULT_CHECK_TIMEOUT_MS = 10_000
export const DEFAULT_CHECK_CONCURRENCY = 4
export const MAX_CHECK_BATCH = 8
const MIN_PROBE_REMAIN_MS = 1500
const MAX_HTTP_HEADER_BYTES = 16_384
const MAX_HTTP_BODY_BYTES = 4096

interface ProbeTarget {
  host: string
  port: number
  path: string
  connectOnly: boolean
  requireIp: boolean
}

const PROBES: readonly ProbeTarget[] = [
  { host: "example.com", port: 443, path: "/", connectOnly: true, requireIp: false },
  { host: "api.ipify.org", port: 80, path: "/?format=json", connectOnly: false, requireIp: true },
  { host: "icanhazip.com", port: 80, path: "/", connectOnly: false, requireIp: true },
]

const SOCKS_REP: Record<number, string> = {
  0x01: "一般失败",
  0x02: "规则不允许",
  0x03: "网络不可达",
  0x04: "主机不可达",
  0x05: "连接被拒绝",
  0x06: "TTL 超时",
  0x07: "命令不支持",
  0x08: "地址类型不支持",
}

const UDP_ONLY_PROTOCOLS = new Set(["wireguard", "hysteria", "hysteria2", "tuic"])
const PROXY_HANDSHAKE_PROTOCOLS = new Set(["socks5", "http"])

export interface TcpSocket {
  readonly readable: ReadableStream<Uint8Array>
  readonly writable: WritableStream<Uint8Array>
  readonly opened: Promise<unknown>
  close(): Promise<void> | void
}

export type SocketConnector = (
  address: { hostname: string; port: number },
  options?: { secureTransport?: "on" | "off" | "starttls" },
) => TcpSocket

export interface NodeCheckResult {
  ok: boolean
  node: CanonicalNode
  protocol: string
  ip: string
  ms: number
  error: string
}

export interface CheckNodesOptions {
  timeoutMs?: number
  concurrency?: number
}

export type CheckNodesFn = (
  nodes: CanonicalNode[],
  options?: CheckNodesOptions,
) => Promise<NodeCheckResult[]>

interface ProxyTarget {
  host: string
  port: number
  user: string
  pass: string
  tls: boolean
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message
  const text = String(error || "")
  return text || fallback
}

async function raceTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  if (ms <= 0) throw new Error(message)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array) {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

function indexOfHeaderEnd(buf: Uint8Array) {
  for (let i = 0; i + 3 < buf.length; i += 1) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i
  }
  return -1
}

function basicAuth(user: string, pass: string) {
  const bytes = encoder.encode(`${user}:${pass}`)
  let bin = ""
  for (const byte of bytes) bin += String.fromCharCode(byte)
  return btoa(bin)
}

function ensureHeaderSafe(value: string) {
  if (/[\r\n\0]/.test(value)) throw new Error("HTTP 头包含非法字符")
}

function httpStatusCode(statusLine: string) {
  const match = statusLine.match(/^HTTP\/1\.[01]\s+(\d{3})\b/)
  return match ? Number(match[1]) : 0
}

function extractIp(text: string) {
  const match = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)
  return match ? match[0] : ""
}

class SocketConn {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>
  private buf = new Uint8Array(0)

  constructor(private readonly socket: TcpSocket) {
    this.reader = socket.readable.getReader()
    this.writer = socket.writable.getWriter()
  }

  async write(data: string | Uint8Array) {
    await this.writer.write(typeof data === "string" ? encoder.encode(data) : data)
  }

  private async fill(minBytes: number, deadline: number) {
    while (this.buf.length < minBytes) {
      const remain = deadline - Date.now()
      // oxlint-disable-next-line no-await-in-loop -- Streaming bytes until the protocol frame is complete.
      const result = await raceTimeout(this.reader.read(), remain, "读取超时")
      if (result.done) throw new Error("连接已关闭")
      this.buf = concatBytes(this.buf, result.value)
    }
  }

  async readExact(n: number, deadline: number) {
    await this.fill(n, deadline)
    const out = this.buf.slice(0, n)
    this.buf = this.buf.slice(n)
    return out
  }

  async readUntilHttpHeaders(deadline: number) {
    for (;;) {
      const idx = indexOfHeaderEnd(this.buf)
      if (idx >= 0) {
        const headerBytes = this.buf.slice(0, idx)
        this.buf = this.buf.slice(idx + 4)
        return decoder.decode(headerBytes)
      }
      if (this.buf.length > MAX_HTTP_HEADER_BYTES) throw new Error("HTTP 头过长")
      // oxlint-disable-next-line no-await-in-loop -- Reading incrementally until CRLFCRLF terminator.
      await this.fill(this.buf.length + 1, deadline)
    }
  }

  async close() {
    try {
      this.reader.releaseLock()
    } catch {
      // Ignore cleanup errors on already-closed streams.
    }
    try {
      this.writer.releaseLock()
    } catch {
      // Ignore cleanup errors on already-closed streams.
    }
    try {
      await this.socket.close()
    } catch {
      // Ignore socket close errors.
    }
  }
}

async function openConn(
  connector: SocketConnector,
  host: string,
  port: number,
  tls: boolean,
  deadline: number,
) {
  const remain = deadline - Date.now()
  if (remain <= 0) throw new Error("连接代理超时")
  const address = { hostname: host, port }
  const socket = tls ? connector(address, { secureTransport: "on" }) : connector(address)
  try {
    await raceTimeout(socket.opened, remain, "连接代理超时")
  } catch (error) {
    try {
      await socket.close()
    } catch {
      // Ignore close error on failed open.
    }
    throw new Error(errorMessage(error, `无法连接代理 ${host}:${port}`), { cause: error })
  }
  return new SocketConn(socket)
}

async function withConn<T>(
  connector: SocketConnector,
  host: string,
  port: number,
  tls: boolean,
  deadline: number,
  fn: (conn: SocketConn) => Promise<T>,
) {
  const conn = await openConn(connector, host, port, tls, deadline)
  try {
    return await fn(conn)
  } finally {
    await conn.close()
  }
}

async function socks5Handshake(
  conn: SocketConn,
  proxy: ProxyTarget,
  destHost: string,
  destPort: number,
  deadline: number,
) {
  const user = encoder.encode(proxy.user)
  const pass = encoder.encode(proxy.pass)
  const hasAuth = user.length > 0 || pass.length > 0
  if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5 用户名或密码过长")
  if (hasAuth && user.length === 0) throw new Error("SOCKS5 需要有效的用户名和密码")

  await conn.write(
    hasAuth ? new Uint8Array([0x05, 0x02, 0x02, 0x00]) : new Uint8Array([0x05, 0x01, 0x00]),
  )

  const sel = await conn.readExact(2, deadline)
  if (sel[0] !== 0x05 || sel[1] === 0xff) throw new Error("SOCKS5 不接受认证方式")
  if (sel[1] === 0x02) {
    if (user.length === 0) throw new Error("SOCKS5 需要有效的用户名和密码")
    const auth = new Uint8Array(3 + user.length + pass.length)
    auth[0] = 0x01
    auth[1] = user.length
    auth.set(user, 2)
    auth[2 + user.length] = pass.length
    auth.set(pass, 3 + user.length)
    await conn.write(auth)
    const ar = await conn.readExact(2, deadline)
    if (ar[0] !== 0x01 || ar[1] !== 0x00) throw new Error("SOCKS5 用户名或密码错误")
  } else if (sel[1] !== 0x00) {
    throw new Error(`SOCKS5 认证方式 ${sel[1]} 未实现`)
  }

  const hostBytes = encoder.encode(destHost)
  if (hostBytes.length === 0 || hostBytes.length > 255) throw new Error("探测域名无效")
  const req = new Uint8Array(7 + hostBytes.length)
  req[0] = 0x05
  req[1] = 0x01
  req[2] = 0x00
  req[3] = 0x03
  req[4] = hostBytes.length
  req.set(hostBytes, 5)
  const off = 5 + hostBytes.length
  req[off] = (destPort >> 8) & 0xff
  req[off + 1] = destPort & 0xff
  await conn.write(req)

  const head = await conn.readExact(4, deadline)
  if (head[0] !== 0x05) throw new Error("SOCKS5 响应异常")
  if (head[1] !== 0x00) {
    throw new Error(`SOCKS5 CONNECT 失败: ${SOCKS_REP[head[1]] ?? `代码 ${head[1]}`}`)
  }
  const atyp = head[3]
  if (atyp === 0x01) await conn.readExact(6, deadline)
  else if (atyp === 0x04) await conn.readExact(18, deadline)
  else if (atyp === 0x03) {
    const lenBuf = await conn.readExact(1, deadline)
    await conn.readExact(lenBuf[0] + 2, deadline)
  } else {
    throw new Error(`SOCKS5 ATYP ${atyp}`)
  }
}

async function readHttpMessage(conn: SocketConn, deadline: number) {
  const headers = await conn.readUntilHttpHeaders(deadline)
  const status = (headers.split("\r\n")[0] ?? "").trim()
  const code = httpStatusCode(status)
  if (!code) throw new Error("HTTP 响应异常")
  const cl = headers.match(/content-length:\s*(\d+)/i)
  const length = cl ? Number(cl[1]) : 0
  const body =
    length > 0
      ? decoder.decode(await conn.readExact(Math.min(length, MAX_HTTP_BODY_BYTES), deadline))
      : ""
  return { code, status, body }
}

async function readIpResponse(conn: SocketConn, probe: ProbeTarget, deadline: number) {
  const message = await readHttpMessage(conn, deadline)
  if (message.code < 200 || message.code >= 300) {
    throw new Error(`探测失败 ${message.status || "无状态码"}`)
  }
  const ip = extractIp(message.body)
  if (probe.requireIp && !ip) throw new Error("未解析到出口 IP")
  return ip
}

async function httpConnect(
  conn: SocketConn,
  proxy: ProxyTarget,
  destHost: string,
  destPort: number,
  deadline: number,
) {
  ensureHeaderSafe(proxy.user)
  ensureHeaderSafe(proxy.pass)
  ensureHeaderSafe(destHost)
  const authority = `${destHost.includes(":") ? `[${destHost}]` : destHost}:${destPort}`
  const authHeader =
    proxy.user || proxy.pass
      ? `Proxy-Authorization: Basic ${basicAuth(proxy.user, proxy.pass)}\r\n`
      : ""
  const req = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    ...(authHeader ? [authHeader.trimEnd()] : []),
    "Proxy-Connection: Keep-Alive",
    "",
    "",
  ].join("\r\n")
  await conn.write(req)
  const message = await readHttpMessage(conn, deadline)
  if (message.code === 407) throw new Error("HTTP 代理认证失败")
  if (message.code < 200 || message.code >= 300) {
    throw new Error(`HTTP CONNECT 失败: ${(message.status || "无响应").slice(0, 100)}`)
  }
}

async function tunneledGetIp(conn: SocketConn, probe: ProbeTarget, deadline: number) {
  const path = probe.path || "/"
  const req = [
    `GET ${path} HTTP/1.1`,
    `Host: ${probe.host}`,
    "User-Agent: cuttle-node-check/1.0",
    "Accept: */*",
    "Connection: close",
    "",
    "",
  ].join("\r\n")
  await conn.write(req)
  return readIpResponse(conn, probe, deadline)
}

async function httpAbsoluteGet(
  conn: SocketConn,
  proxy: ProxyTarget,
  probe: ProbeTarget,
  deadline: number,
) {
  ensureHeaderSafe(proxy.user)
  ensureHeaderSafe(proxy.pass)
  ensureHeaderSafe(probe.host)
  const path = probe.path || "/"
  const authority = `${probe.host.includes(":") ? `[${probe.host}]` : probe.host}:${probe.port}`
  const absolute = `http://${authority}${path.startsWith("/") ? path : `/${path}`}`
  const authHeader =
    proxy.user || proxy.pass
      ? `Proxy-Authorization: Basic ${basicAuth(proxy.user, proxy.pass)}\r\n`
      : ""
  const req = [
    `GET ${absolute} HTTP/1.1`,
    `Host: ${probe.host}`,
    ...(authHeader ? [authHeader.trimEnd()] : []),
    "User-Agent: cuttle-node-check/1.0",
    "Accept: */*",
    "Connection: close",
    "",
    "",
  ].join("\r\n")
  await conn.write(req)
  return readIpResponse(conn, probe, deadline)
}

async function tryScheme(
  connector: SocketConnector,
  proxy: ProxyTarget,
  scheme: "socks5" | "http" | "https",
  probe: ProbeTarget,
  deadline: number,
) {
  if (scheme === "socks5") {
    return withConn(connector, proxy.host, proxy.port, false, deadline, async (conn) => {
      await socks5Handshake(conn, proxy, probe.host, probe.port, deadline)
      if (probe.connectOnly) return ""
      return tunneledGetIp(conn, probe, deadline)
    })
  }
  const useTls = scheme === "https"
  try {
    return await withConn(connector, proxy.host, proxy.port, useTls, deadline, async (conn) => {
      await httpConnect(conn, proxy, probe.host, probe.port, deadline)
      if (probe.connectOnly) return ""
      return tunneledGetIp(conn, probe, deadline)
    })
  } catch (error) {
    if (error instanceof Error && error.message === "HTTP 代理认证失败") throw error
    if (probe.connectOnly) throw error
    return withConn(connector, proxy.host, proxy.port, useTls, deadline, (conn) =>
      httpAbsoluteGet(conn, proxy, probe, deadline),
    )
  }
}

async function checkProxyNode(
  connector: SocketConnector,
  node: CanonicalNode,
  timeoutMs: number,
): Promise<NodeCheckResult> {
  const started = Date.now()
  const deadline = started + timeoutMs
  const proxy: ProxyTarget = {
    host: node.server,
    port: node.port,
    user: typeof node.username === "string" ? node.username : "",
    pass: typeof node.password === "string" ? node.password : "",
    tls: Boolean(node.tls),
  }

  let lastErr = ""
  for (const probe of PROBES) {
    const remain = deadline - Date.now()
    if (remain < MIN_PROBE_REMAIN_MS) {
      lastErr = lastErr || "超时"
      break
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- Probes run sequentially and stop on first success.
      const ip = await tryScheme(connector, proxy, "socks5", probe, deadline)
      return { ok: true, node, protocol: "socks5", ip, ms: Date.now() - started, error: "" }
    } catch (error) {
      lastErr = errorMessage(error, "SOCKS5 检测失败")
    }

    const httpRemain = deadline - Date.now()
    if (httpRemain < MIN_PROBE_REMAIN_MS) continue
    const httpScheme = proxy.tls ? "https" : "http"
    try {
      // oxlint-disable-next-line no-await-in-loop -- HTTP fallback only runs after SOCKS5 fails.
      const ip = await tryScheme(connector, proxy, httpScheme, probe, deadline)
      return { ok: true, node, protocol: httpScheme, ip, ms: Date.now() - started, error: "" }
    } catch (error) {
      lastErr = errorMessage(error, `${httpScheme.toUpperCase()} 检测失败`)
    }
  }

  return {
    ok: false,
    node,
    protocol: node.type,
    ip: "",
    ms: Date.now() - started,
    error: lastErr || "检测失败",
  }
}

async function checkTcpNode(
  connector: SocketConnector,
  node: CanonicalNode,
  timeoutMs: number,
): Promise<NodeCheckResult> {
  const started = Date.now()
  const deadline = started + timeoutMs
  try {
    await withConn(connector, node.server, node.port, false, deadline, () => Promise.resolve())
    return { ok: true, node, protocol: node.type, ip: "", ms: Date.now() - started, error: "" }
  } catch (error) {
    return {
      ok: false,
      node,
      protocol: node.type,
      ip: "",
      ms: Date.now() - started,
      error: errorMessage(error, `无法连接 ${node.server}:${node.port}`),
    }
  }
}

async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = Array.from<R>({ length: items.length })
  let next = 0
  async function worker() {
    while (next < items.length) {
      const idx = next
      next += 1
      // oxlint-disable-next-line no-await-in-loop -- Worker pulls the next item after finishing the current one.
      out[idx] = await fn(items[idx], idx)
    }
  }
  const count = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: count }, () => worker()))
  return out
}

export function createNodeChecker(connector: SocketConnector): CheckNodesFn {
  return (nodes, options = {}) => {
    if (nodes.length === 0) return Promise.resolve([])
    const timeoutMs = Math.min(
      25_000,
      Math.max(3000, options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS),
    )
    const concurrency = Math.min(8, Math.max(1, options.concurrency ?? DEFAULT_CHECK_CONCURRENCY))
    return mapPool(nodes, concurrency, (node) => {
      if (PROXY_HANDSHAKE_PROTOCOLS.has(node.type)) {
        return checkProxyNode(connector, node, timeoutMs)
      }
      if (UDP_ONLY_PROTOCOLS.has(node.type)) {
        return Promise.resolve({
          ok: true,
          node,
          protocol: node.type,
          ip: "",
          ms: 0,
          error: "",
        })
      }
      return checkTcpNode(connector, node, timeoutMs)
    })
  }
}
