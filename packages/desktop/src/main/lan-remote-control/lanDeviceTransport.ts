import { randomBytes } from "node:crypto";
import {
  WebRemoteControlRelayPayloadSerializer,
  type WebRemoteControlPayloadSendResult,
} from "@zcode/client";
import {
  parseWebRemoteControlAppPayload,
  WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS,
  type LanRemoteControlSession,
  type WebRemoteControlAppPayload,
} from "@zcode/shared";
import type {
  WebRemoteControlDeviceTransportOptions,
  WebRemoteControlDeviceTransportState,
} from "#src/main/web-remote-relay/contract.js";
import { LanRemoteControlServer } from "./lanRemoteControlServer.js";

/** 与 relay token 同形：16 随机字节 Base64URL 无填充。 */
export function createLanRemoteControlSession(): LanRemoteControlSession {
  return {
    sid: `lan-${crypto.randomUUID()}`,
    token: randomBytes(16).toString("base64url"),
  };
}

export interface LanDeviceTransportOptions extends Pick<
  WebRemoteControlDeviceTransportOptions,
  | "deviceMid"
  | "meta"
  | "logger"
  | "onStateChange"
  | "onPayload"
  | "onUnrecognizedPayload"
  | "onRawTransportPayload"
  | "onRawTransportFault"
  | "onError"
  | "onSendReady"
> {
  staticRoot: string;
  session: LanRemoteControlSession;
  onListening?(info: { port: number }): void;
}

/**
 * manager 侧适配器：拥有 LanRemoteControlServer，把终端配对事件映射成
 * relay device transport 的状态语义。listening 无终端=waiting_terminal，
 * 终端 paired=paired，终端断开回到 waiting_terminal；server 没有重连概念。
 */
export class LanDeviceTransport {
  private readonly server: LanRemoteControlServer;
  private readonly serializer = new WebRemoteControlRelayPayloadSerializer();
  private state: WebRemoteControlDeviceTransportState = "idle";
  private session: LanRemoteControlSession;
  private started = false;

  constructor(private readonly options: LanDeviceTransportOptions) {
    this.session = options.session;
    this.server = new LanRemoteControlServer({
      staticRoot: options.staticRoot,
      session: this.session,
      deviceMid: options.deviceMid,
      logger: options.logger,
      onTerminalPaired: () => {
        this.setState("paired");
        this.options.onSendReady?.({ kind: "reconnected-socket" });
      },
      onTerminalUnpaired: () => {
        if (this.state === "paired") this.setState("waiting_terminal");
      },
      onPayload: (payload) => this.handlePayload(payload),
    });
  }

  getSession(): LanRemoteControlSession {
    return this.session;
  }

  /** 刷新二维码：生成新 sid/token，旧链接立即失效。 */
  refreshSession(): LanRemoteControlSession {
    this.session = createLanRemoteControlSession();
    this.server.refreshSession(this.session);
    return this.session;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.server
      .start(0)
      .then(({ port }) => {
        this.options.onListening?.({ port });
        this.setState("waiting_terminal");
      })
      .catch((error: unknown) => {
        this.options.onError(error instanceof Error ? error : new Error(String(error)));
      });
  }

  measurePayloadBytes(payload: WebRemoteControlAppPayload): number {
    return this.serializer.prepare(payload, Math.floor(Date.now() / 1000)).bytes;
  }

  sendPayload(payload: WebRemoteControlAppPayload): boolean {
    return this.sendPayloadResult(payload).kind === "sent";
  }

  sendPayloadResult(payload: WebRemoteControlAppPayload): WebRemoteControlPayloadSendResult {
    const prepared = this.serializer.prepare(payload, Math.floor(Date.now() / 1000));
    if (this.serializer.isOversize(prepared)) {
      return {
        kind: "oversize",
        bytes: prepared.bytes,
        maxBytes: WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes,
      };
    }
    if (this.state !== "paired") return { kind: "unavailable" };
    // server.sendData 只包 server_ts 信封；payload 本体已由 serializer 校验尺寸。
    return this.server.sendData(payload)
      ? { kind: "sent", bytes: prepared.bytes }
      : { kind: "unavailable" };
  }

  dispose(): void {
    void this.server.stop();
    this.setState("idle");
  }

  private handlePayload(value: unknown): void {
    // 与 WebRemoteControlDeviceTransport 相同顺序：raw rpc 帧候选先行，未接纳再按 app payload 解析。
    if (
      value &&
      typeof value === "object" &&
      "zcode_type" in value &&
      (value.zcode_type === "rpc-frame" || value.zcode_type === "rpc-frame-ack") &&
      this.options.onRawTransportPayload?.(value)
    ) {
      return;
    }
    const payload = parseWebRemoteControlAppPayload(value);
    if (payload) this.options.onPayload(payload);
    else this.options.onUnrecognizedPayload?.(value);
  }

  private setState(state: WebRemoteControlDeviceTransportState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.logger.info("[lan-remote-control] transport state", { state });
    this.options.onStateChange(state);
  }
}
