import { describe, expect, test } from "vitest"
import type { CanonicalNode } from "@/core/nodes"
import { createNodeChecker } from "@/core/subscriptions"
import type { SocketConnector, TcpSocket } from "@/core/subscriptions"

const encoder = new TextEncoder()

interface ScriptedConnection {
  address: { hostname: string; port: number }
  options?: { secureTransport?: "on" | "off" | "starttls" }
  written: Uint8Array[]
  closed: boolean
}

function scriptedSocket(
  onWrite: (
    chunk: Uint8Array,
    writeIndex: number,
    push: (data: Uint8Array | string) => void,
    end: () => void,
  ) => void,
  options?: { openError?: Error },
): { socket: TcpSocket; written: Uint8Array[]; isClosed: () => boolean } {
  const written: Uint8Array[] = []
  let closed = false
  let controller!: ReadableStreamDefaultController<Uint8Array>

  const push = (data: Uint8Array | string) => {
    if (closed) return
    controller.enqueue(typeof data === "string" ? encoder.encode(data) : data)
  }
  const end = () => {
    if (closed) return
    closed = true
    try {
      controller.close()
    } catch {
      // Already closed.
    }
  }

  const readable = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl
    },
  })

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      const idx = written.length
      written.push(new Uint8Array(chunk))
      onWrite(chunk, idx, push, end)
    },
  })

  const opened = options?.openError ? Promise.reject(options.openError) : Promise.resolve()
  // Prevent unhandled rejection when caller rejects before awaiting opened.
  opened.catch(() => undefined)

  return {
    written,
    isClosed: () => closed,
    socket: {
      readable,
      writable,
      opened,
      close() {
        end()
      },
    },
  }
}

const tcpStatusConnector: SocketConnector = ({ hostname }) =>
  scriptedSocket(() => undefined, {
    openError: hostname === "dead.example.com" ? new Error("connection refused") : undefined,
  }).socket

describe("proxy node connectivity checker", () => {
  test("authenticates SOCKS5 and accepts CONNECT tunnel to example.com:443", async () => {
    const connections: ScriptedConnection[] = []
    const connector: SocketConnector = (address, options) => {
      const { socket, written } = scriptedSocket((_chunk, idx, push) => {
        if (idx === 0) push(new Uint8Array([0x05, 0x02]))
        else if (idx === 1) push(new Uint8Array([0x01, 0x00]))
        else if (idx === 2) {
          push(new Uint8Array([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x01, 0xbb]))
        }
      })
      connections.push({ address, options, written, closed: false })
      return socket
    }

    const checker = createNodeChecker(connector)
    const node: CanonicalNode = {
      type: "socks5",
      name: "Socks Node",
      server: "proxy.example.com",
      port: 1080,
      username: "alice",
      password: "secret",
    }

    const [result] = await checker([node])
    expect(result).toMatchObject({ ok: true, protocol: "socks5", error: "" })
    expect(connections).toHaveLength(1)
    expect(connections[0].written[0]).toStrictEqual(new Uint8Array([0x05, 0x02, 0x02, 0x00]))
    expect(connections[0].written[1][0]).toBe(0x01)
  })

  test("falls back to HTTP CONNECT on a new connection when SOCKS5 fails", async () => {
    let attempt = 0
    const connector: SocketConnector = () => {
      attempt += 1
      if (attempt === 1) {
        return scriptedSocket((_chunk, _idx, push) => {
          push(new Uint8Array([0x05, 0xff]))
        }).socket
      }
      return scriptedSocket((_chunk, _idx, push) => {
        push("HTTP/1.1 200 Connection Established\r\n\r\n")
      }).socket
    }

    const checker = createNodeChecker(connector)
    const node: CanonicalNode = {
      type: "http",
      name: "HTTP Proxy",
      server: "proxy.example.com",
      port: 8080,
      username: "bob",
      password: "pw",
    }

    const [result] = await checker([node])
    expect(result).toMatchObject({ ok: true, protocol: "http", error: "" })
    expect(attempt).toBe(2)
  })

  test("does not downgrade HTTP 407 auth failure to absolute GET", async () => {
    const requests: string[] = []
    const decoder = new TextDecoder()
    const connector: SocketConnector = () =>
      scriptedSocket((chunk, _idx, push) => {
        if (chunk[0] === 0x05) {
          push(new Uint8Array([0x05, 0xff]))
          return
        }
        requests.push(decoder.decode(chunk))
        push("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")
      }).socket

    const checker = createNodeChecker(connector)
    const node: CanonicalNode = {
      type: "http",
      name: "Bad Auth",
      server: "proxy.example.com",
      port: 8080,
      username: "wrong",
      password: "wrong",
    }

    const [result] = await checker([node])
    expect(result.ok).toBe(false)
    expect(result.error).toContain("HTTP 代理认证失败")
    expect(requests.every((req) => req.startsWith("CONNECT "))).toBe(true)
  })

  test("extracts egress IPv4 on plaintext probe when 443 connect fails", async () => {
    const decoder = new TextDecoder()
    const connector: SocketConnector = () =>
      scriptedSocket((chunk, _idx, push) => {
        if (chunk[0] === 0x05) {
          push(new Uint8Array([0x05, 0xff]))
          return
        }
        const text = decoder.decode(chunk)
        if (text.includes("example.com:443")) {
          push("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
        } else if (text.startsWith("CONNECT api.ipify.org:80")) {
          push("HTTP/1.1 200 Connection Established\r\n\r\n")
        } else if (text.startsWith("GET /?format=json")) {
          const body = '{"ip":"203.0.113.42"}'
          push(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
        }
      }).socket

    const checker = createNodeChecker(connector)
    const node: CanonicalNode = {
      type: "http",
      name: "Plaintext Probe",
      server: "proxy.example.com",
      port: 8080,
    }

    const [result] = await checker([node])
    expect(result).toMatchObject({ ok: true, protocol: "http", ip: "203.0.113.42" })
  })

  test("checks TCP connectivity for non-SOCKS/HTTP nodes and skips UDP-only protocols", async () => {
    const checker = createNodeChecker(tcpStatusConnector)
    const nodes: CanonicalNode[] = [
      { type: "trojan", name: "Alive", server: "alive.example.com", port: 443 },
      { type: "trojan", name: "Dead", server: "dead.example.com", port: 443 },
      { type: "hysteria2", name: "UDP", server: "udp.example.com", port: 443 },
    ]

    const results = await checker(nodes)
    expect(results.map((r) => r.ok)).toStrictEqual([true, false, true])
    expect(results[1].error).toContain("connection refused")
  })
})
