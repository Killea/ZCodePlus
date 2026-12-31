export const gpuHandoffPanelModule = {
  id: "gpu-handoff-panel",
  requires: ["ui", "services", "project-sidebar"],
  provides: ["gpu-handoff-panel"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
