// Minimal typings for the parts of `ws` (8.x) this service uses (@types/ws is not in the offline store).
declare module 'ws' {
  import type { EventEmitter } from 'node:events'
  import type { IncomingMessage } from 'node:http'
  import type { Duplex } from 'node:stream'
  export type RawData = Buffer | ArrayBuffer | Buffer[]
  export class WebSocket extends EventEmitter {
    static readonly CONNECTING: 0
    static readonly OPEN: 1
    static readonly CLOSING: 2
    static readonly CLOSED: 3
    constructor(address: string, options?: { headers?: Record<string, string>; maxPayload?: number; handshakeTimeout?: number })
    readonly readyState: 0 | 1 | 2 | 3
    send(data: string, cb?: (err?: Error) => void): void
    ping(): void
    close(code?: number, reason?: string): void
    terminate(): void
    on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this
    on(event: 'open' | 'pong', listener: () => void): this
    on(event: 'close', listener: (code: number, reason: Buffer) => void): this
    on(event: 'error', listener: (err: Error) => void): this
    once(event: 'open', listener: () => void): this
    once(event: 'close', listener: (code: number, reason: Buffer) => void): this
  }
  export class WebSocketServer extends EventEmitter {
    constructor(options: { noServer?: boolean; port?: number; host?: string; maxPayload?: number; perMessageDeflate?: boolean })
    readonly clients: Set<WebSocket>
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cb: (ws: WebSocket, req: IncomingMessage) => void): void
    address(): { port: number } | string
    on(event: 'connection', listener: (ws: WebSocket, req: IncomingMessage) => void): this
    on(event: 'listening' | 'close', listener: () => void): this
    close(cb?: (err?: Error) => void): void
  }
  export default WebSocket
}
