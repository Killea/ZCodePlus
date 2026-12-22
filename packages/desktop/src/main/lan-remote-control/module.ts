// 依赖与 architecture-policy.yaml 同步；新增文件必须属于此 managed 边界。
export const desktopLanRemoteControlModule = {
  id: "desktop-lan-remote-control",
  requires: ["client", "desktop", "desktop-web-remote-relay", "shared", "web-remote-relay"],
  provides: ["desktop-lan-remote-control"],
  publicEntrypoints: ["index.ts"],
} as const;
