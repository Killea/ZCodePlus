import type {
  IntegratedTerminalShellOption,
  IntranetProbeRequest,
  IntranetProbeResult,
  SystemInfo,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

export type GpuHandoffAction = "enable" | "disable" | "retry";
export interface GpuHandoffSnapshot {
  phase: "available" | "other" | "idle" | "releasing" | "running" | "restoring" | "failed";
  revision: string;
  startedAt?: number;
}

export interface ISystemService {
  gpuHandoff(request: {
    sessionId: string;
    change?: { action: GpuHandoffAction; revision: string };
  }): Promise<GpuHandoffSnapshot | null>;
  info(): Promise<SystemInfo>;
  listIntegratedTerminalShells(): Promise<IntegratedTerminalShellOption[]>;
  probeIntranet(request: IntranetProbeRequest): Promise<IntranetProbeResult>;
}

export const ISystemService = createServiceDescriptor<ISystemService>(ServiceChannels.System);
