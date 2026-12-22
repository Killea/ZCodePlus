import { z } from "zod";
import type {
  WebRemoteControlContext,
  WebRemoteControlMobileDeviceInfo,
} from "../web-remote-control.js";

/** LAN 配对 token 与 relay token 同形：16 随机字节 Base64URL 无填充 22 字符。 */
export const LAN_REMOTE_CONTROL_TOKEN_REGEX = /^[A-Za-z0-9_-]{21}[AQgw]$/;
export const LAN_REMOTE_CONTROL_WS_PATH = "/api/v1/remote/ws2";
export const LAN_REMOTE_CONTROL_PAGE_PATH = "/remote/v4";
/** 认证失败即关闭连接；同一远端地址连续失败达到上限后临时拒绝升级。 */
export const LAN_REMOTE_CONTROL_AUTH_FAILURE_LIMIT = 5;
export const LAN_REMOTE_CONTROL_AUTH_FAILURE_BAN_MS = 60_000;
export const LAN_REMOTE_CONTROL_AUTH_INIT_TIMEOUT_MS = 15_000;

export interface LanRemoteControlSession {
  sid: string;
  token: string;
}

export interface LanRemoteControlQrParams {
  deviceSid: string;
  token: string;
  deviceMid?: string;
  deviceName?: string;
  appVersion?: string;
}

export interface BuildLanRemoteControlQrUrlOptions extends LanRemoteControlQrParams {
  baseUrl: string;
}

/**
 * LAN 二维码独立于 relay 的 buildWebRemoteControlExternalQrUrl：
 * lan=1 是 admission 分支标记，lt 是配对 token（扫码即连、会话期内有效的决策见
 * docs/web-remote-control/lan-remote-control.md §1）。
 */
export function buildLanRemoteControlQrUrl({
  baseUrl,
  deviceSid,
  token,
  deviceMid,
  deviceName,
  appVersion,
}: BuildLanRemoteControlQrUrlOptions): string {
  const url = new URL(baseUrl);
  url.searchParams.set("lan", "1");
  url.searchParams.set("sid", deviceSid);
  url.searchParams.set("lt", token);
  // 旧 V1 凭据绝不允许从 base URL 混入新二维码。
  url.searchParams.delete("hash");
  url.searchParams.delete("t");
  if (deviceMid?.trim()) url.searchParams.set("mid", deviceMid);
  if (deviceName?.trim()) url.searchParams.set("name", deviceName);
  if (appVersion?.trim()) url.searchParams.set("app_version", appVersion);
  return url.toString();
}

function readNonEmptyParam(params: URLSearchParams, name: string): string | undefined {
  const value = params.get(name)?.trim();
  return value ? value : undefined;
}

/** 严格校验 LAN QR 参数；任一不符合即 null，调用方渲染 invalid-mobile-connection。 */
export function parseLanRemoteControlQrParams(
  params: URLSearchParams,
): LanRemoteControlQrParams | null {
  if (params.get("lan") !== "1") return null;
  // V1 遗留参数出现时不兼容，与 relay 入口同一规则。
  if (params.has("hash") || params.has("t")) return null;
  const deviceSid = readNonEmptyParam(params, "sid");
  const token = readNonEmptyParam(params, "lt");
  if (!deviceSid || new TextEncoder().encode(deviceSid).length > 128) return null;
  if (!token || !LAN_REMOTE_CONTROL_TOKEN_REGEX.test(token)) return null;
  return {
    deviceSid,
    token,
    deviceMid: readNonEmptyParam(params, "mid"),
    deviceName: readNonEmptyParam(params, "name"),
    appVersion: readNonEmptyParam(params, "app_version"),
  };
}

export interface LanRemoteControlAddress {
  address: string;
  interfaceName: string;
  primary: boolean;
}

export type LanRemoteControlStatusKind =
  | "idle"
  | "starting"
  | "running"
  | "active"
  | "error"
  | "unavailable";

export type LanRemoteControlFailureReason =
  | "relay-unavailable"
  | "no-lan-address"
  | "unexpected-error";

export interface LanRemoteControlFailure {
  reason: LanRemoteControlFailureReason;
  message?: string;
}

export interface LanRemoteControlStatus {
  status: LanRemoteControlStatusKind;
  qrUrl?: string;
  connectUrl?: string;
  addresses?: LanRemoteControlAddress[];
  port?: number;
  mobileConnected?: boolean;
  mobileDeviceInfo?: WebRemoteControlMobileDeviceInfo;
  workspacePath?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  initialTaskId?: string;
  error?: string;
  failure?: LanRemoteControlFailure;
}

export interface LanRemoteControlStartResult {
  status: Extract<LanRemoteControlStatusKind, "running" | "active">;
  qrUrl: string;
  connectUrl: string;
  addresses: LanRemoteControlAddress[];
  port: number;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  initialTaskId?: string;
}

/** IPC 入参复用 relay 的 workspace 上下文类型；LAN 不扩展字段，避免两条路径语义漂移。 */
export type LanRemoteControlContext = WebRemoteControlContext;

export const lanRemoteControlStatusSchema = z
  .object({
    status: z.enum(["idle", "starting", "running", "active", "error", "unavailable"]),
  })
  .loose();
