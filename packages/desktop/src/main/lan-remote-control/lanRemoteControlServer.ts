import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket as NetSocket } from "node:net";
import { resolve } from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  LAN_REMOTE_CONTROL_AUTH_FAILURE_BAN_MS,
  LAN_REMOTE_CONTROL_AUTH_FAILURE_LIMIT,
  LAN_REMOTE_CONTROL_AUTH_INIT_TIMEOUT_MS,
  LAN_REMOTE_CONTROL_WS_PATH,
  WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS,
  type LanRemoteControlSession,
} from "@zcode/shared";
import { parseWebRemoteControlRelayV2OutgoingMessage } from "@zcode/shared/web-remote-relay";
import { isPrivateRemoteAddress } from "./lanAddresses.js";
import { serveLanStaticFile } from "./lanStaticFiles.js";

export interface LanTerminalInfo {
  terminalSid: string;
  name?: string;
  platform?: string;
  version?: string;
}

export interface LanRemoteControlServerLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface LanRemoteControlServerOptions {
  staticRoot: string;
  session: LanRemoteControlSession;
  deviceMid: string;
  logger: LanRemoteControlServerLogger;
  onTerminalPaired(info: LanTerminalInfo): void;
  onTerminalUnpaired(): void;
  onPayload(payload: unknown): void;
}

function secureCompare(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function rawBytes(raw: RawData): Buffer {
  return Array.isArray(raw)
    ? Buffer.concat(raw)
    : Buffer.from(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw);
}

/**
 * LAN 本地虚拟 relay：对手机端实现 Relay V2 terminal-facing 子集。
 * 只做鉴权、配对、心跳应答、data 透传与静态文件服务，不持有任何业务状态。
 */
export class LanRemoteControlServer {
  private server?: Server;
  private wss?: WebSocketServer;
  private session: LanRemoteControlSession;
  private terminal?: WebSocket;
  private terminalSid?: string;
  private readonly authFailures = new Map<string, { count: number; bannedUntil: number }>();
  private disposed = false;

  constructor(private readonly options: LanRemoteControlServerOptions) {
    this.session = options.session;
  }

  getSession(): LanRemoteControlSession {
    return this.session;
  }

  hasPairedTerminal(): boolean {
    return this.terminal?.readyState === WebSocket.OPEN;
  }

  async start(port = 0): Promise<{ port: number }> {
    if (this.server) throw new Error("LAN remote control server already started");
    const staticRoot = resolve(this.options.staticRoot);
    this.server = createServer((request, response) => {
      void serveLanStaticFile(request, response, staticRoot).catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes,
    });
    this.server.on("upgrade", (request, socket, head) => {
      const remoteAddress = (socket as NetSocket).remoteAddress;
      if (!this.authorizeUpgrade(request, remoteAddress)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss?.handleUpgrade(request, socket, head, (ws) => {
        void this.handleConnection(ws, request, remoteAddress);
      });
    });
    await new Promise<void>((resolvePromise, reject) => {
      const onError = (error: Error) => reject(error);
      this.server!.once("error", onError);
      this.server!.listen(port, "0.0.0.0", () => {
        this.server!.off("error", onError);
        resolvePromise();
      });
    });
    const address = this.server.address();
    const listenPort = typeof address === "object" && address ? address.port : port;
    this.options.logger.info("[lan-remote-control] server listening", { port: listenPort });
    return { port: listenPort };
  }

  sendData(payload: unknown): boolean {
    if (!this.hasPairedTerminal()) return false;
    this.terminal!.send(
      JSON.stringify({ type: "data", payload, server_ts: Math.floor(Date.now() / 1000) }),
    );
    return true;
  }

  sendError(code: "AUTH_FAILED" | "KICKED" | "DEVICE_OFFLINE", message?: string): void {
    if (this.terminal?.readyState === WebSocket.OPEN) {
      this.terminal.send(
        JSON.stringify({ type: "error", code, message, server_ts: Math.floor(Date.now() / 1000) }),
      );
    }
  }

  /** 刷新二维码：旧 token 立即失效，当前终端断开且无法用旧链接重连。 */
  refreshSession(session: LanRemoteControlSession): void {
    this.session = session;
    this.closeTerminal();
  }

  async stop(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.sendError("DEVICE_OFFLINE", "LAN remote control stopped");
    this.closeTerminal();
    this.wss?.close();
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      });
    }
    this.options.logger.info("[lan-remote-control] server stopped");
  }

  private closeTerminal(): void {
    const terminal = this.terminal;
    this.terminal = undefined;
    this.terminalSid = undefined;
    if (terminal) {
      if (terminal.readyState === WebSocket.OPEN) terminal.close();
      else terminal.terminate();
      this.options.onTerminalUnpaired();
    }
  }

  private noteAuthFailure(remoteAddress: string | undefined): void {
    if (!remoteAddress) return;
    const now = Date.now();
    const record = this.authFailures.get(remoteAddress) ?? { count: 0, bannedUntil: 0 };
    record.count += 1;
    if (record.count >= LAN_REMOTE_CONTROL_AUTH_FAILURE_LIMIT) {
      record.bannedUntil = now + LAN_REMOTE_CONTROL_AUTH_FAILURE_BAN_MS;
      record.count = 0;
    }
    this.authFailures.set(remoteAddress, record);
  }

  private isBanned(remoteAddress: string | undefined): boolean {
    if (!remoteAddress) return false;
    const record = this.authFailures.get(remoteAddress);
    if (!record) return false;
    if (record.bannedUntil > Date.now()) return true;
    if (record.bannedUntil !== 0) this.authFailures.delete(remoteAddress);
    return false;
  }

  private authorizeUpgrade(request: IncomingMessage, remoteAddress: string | undefined): boolean {
    const url = new URL(request.url ?? "/", "http://lan.invalid");
    if (url.pathname !== LAN_REMOTE_CONTROL_WS_PATH) return false;
    if (!isPrivateRemoteAddress(remoteAddress)) return false;
    if (this.isBanned(remoteAddress)) return false;
    const token = url.searchParams.get("token") ?? "";
    const mid = url.searchParams.get("mid");
    const valid =
      secureCompare(token, this.session.token) &&
      (mid === null || mid === "" || mid === this.options.deviceMid);
    if (!valid) this.noteAuthFailure(remoteAddress);
    return valid;
  }

  private async handleConnection(
    ws: WebSocket,
    request: IncomingMessage,
    remoteAddress: string | undefined,
  ): Promise<void> {
    // 同源私网校验已在 upgrade 完成；这里处理 auth_init 握手。
    let authed = false;
    const authTimer = setTimeout(() => {
      if (!authed) ws.close();
    }, LAN_REMOTE_CONTROL_AUTH_INIT_TIMEOUT_MS);

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const byteLength = Array.isArray(raw)
        ? raw.reduce((sum, part) => sum + part.byteLength, 0)
        : raw.byteLength;
      if (byteLength > WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes) return;
      let value: unknown;
      try {
        value = JSON.parse(rawBytes(raw).toString("utf8"));
      } catch {
        return;
      }
      const message = parseWebRemoteControlRelayV2OutgoingMessage(value);
      if (!message) return;

      if (message.type === "auth_init") {
        if (authed) return;
        clearTimeout(authTimer);
        if (message.device_sid !== this.session.sid) {
          ws.send(
            JSON.stringify({
              type: "error",
              code: "AUTH_FAILED",
              server_ts: Math.floor(Date.now() / 1000),
            }),
          );
          ws.close();
          this.noteAuthFailure(remoteAddress);
          return;
        }
        authed = true;
        // 最新连接获胜：旧终端按 relay KICKED 语义替换。
        if (this.terminal && this.terminal !== ws && this.terminal.readyState === WebSocket.OPEN) {
          this.terminal.send(
            JSON.stringify({
              type: "error",
              code: "KICKED",
              server_ts: Math.floor(Date.now() / 1000),
            }),
          );
          this.terminal.close();
        }
        this.terminal = ws;
        this.terminalSid = randomUUID();
        ws.send(
          JSON.stringify({
            type: "auth_ack",
            device_sid: this.session.sid,
            terminal_sid: this.terminalSid,
            pair_status: "matched",
            server_ts: Math.floor(Date.now() / 1000),
          }),
        );
        const meta = message.meta ?? {};
        this.options.onTerminalPaired({
          terminalSid: this.terminalSid,
          name: meta.name,
          platform: meta.platform,
          version: meta.version,
        });
        return;
      }

      if (!authed || ws !== this.terminal) return;
      if (message.type === "pair_status_query") {
        ws.send(
          JSON.stringify({
            type: "pair_status_ack",
            terminal_sid: this.terminalSid,
            pair_status: "matched",
            server_ts: Math.floor(Date.now() / 1000),
          }),
        );
        return;
      }
      if (message.type === "data") {
        this.options.onPayload(message.payload);
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (ws === this.terminal) {
        this.terminal = undefined;
        this.terminalSid = undefined;
        this.options.onTerminalUnpaired();
      }
    });
    ws.on("error", () => {
      // WS 错误不携带业务信息；close 事件统一收尾。
    });
  }
}
