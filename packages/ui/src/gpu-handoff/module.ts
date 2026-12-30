export const gpuHandoffPanelModule = {
  id: "gpu-handoff-panel",
  requires: ["ui", "services"],
  provides: ["gpu-handoff-panel"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
