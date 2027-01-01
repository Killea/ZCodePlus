import type {
  IntegratedTerminalShellOption,
  IntranetProbeRequest,
  IntranetProbeResult,
  SystemInfo,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

export type GpuHandoffAction = "enable" | "disable" | "retry" | "release-orphan";
export interface GpuHandoffChange {
  action: GpuHandoffAction;
  revision: string;
  /** release-orphan 必填：UI 解析不到的持有者会话，Host 核对后以它的名义解除。 */
  ownerSessionId?: string;
}
export interface GpuHandoffSnapshot {
  phase: "available" | "other" | "idle" | "releasing" | "running" | "restoring" | "failed";
  revision: string;
  startedAt?: number;
  /** 仅 other 阶段：持有授权的会话 ID，供本机目录树解析标题和跳转。 */
  ownerSessionId?: string;
  /** 仅 other 阶段且交接进行中（releasing/running/restoring）：其他会话据此显示橙色等待状态。 */
  handoffActive?: boolean;
}

export interface ISystemService {
  gpuHandoff(request: {
    sessionId: string;
    change?: GpuHandoffChange;
  }): Promise<GpuHandoffSnapshot | null>;
  info(): Promise<SystemInfo>;
  listIntegratedTerminalShells(): Promise<IntegratedTerminalShellOption[]>;
  probeIntranet(request: IntranetProbeRequest): Promise<IntranetProbeResult>;
}

export const ISystemService = createServiceDescriptor<ISystemService>(ServiceChannels.System);
