import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDynamicMcpConfigSource } from "../src/mcp/config-source.js";

const { watchers } = vi.hoisted(() => ({ watchers: [] as EventEmitter[] }));
vi.mock("chokidar", () => ({
  watch: () => {
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn(async () => {}) });
    watchers.push(watcher);
    queueMicrotask(() => watcher.emit("ready"));
    return watcher;
  },
}));

it.each([null, undefined, 0])(
  "reloads the watched anchor on raw events with filename %s",
  async (filename) => {
    const root = await mkdtemp(join(tmpdir(), "mcp-raw-event-"));
    const config = join(root, "config.json");
    await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
    const source = await createDynamicMcpConfigSource({
      configPaths: [config],
      userConfigPath: config,
      pluginStorageRoot: join(root, "plugins"),
      pluginRoots: [],
      workingDirectory: root,
    });
    try {
      const changed = Promise.withResolvers<void>();
      source.subscribe(() => {
        if (source.getSnapshot().servers.fresh) changed.resolve();
      });
      await writeFile(config, JSON.stringify({ mcp: { servers: { fresh: { command: "node" } } } }));
      expect(() => {
        for (const watcher of watchers)
          watcher.emit("raw", "change", filename, { watchedPath: root });
      }).not.toThrow();
      await changed.promise;
      expect(source.getSnapshot().servers.fresh).toMatchObject({ command: "node" });
    } finally {
      source.close();
      await rm(root, { recursive: true, force: true });
      watchers.length = 0;
    }
  },
);

it("flush re-reads changed files immediately and stays quiet when content is unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-flush-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: {} } }));
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    workingDirectory: root,
  });
  let notifications = 0;
  source.subscribe(() => {
    notifications += 1;
  });
  try {
    expect(source.flush).toBeTypeOf("function");
    // 内容未变：flush 全量重读采纳，但 view 按内容哈希去重，会话侧不收到通知。
    await source.flush?.();
    expect(notifications).toBe(0);

    await writeFile(config, JSON.stringify({ mcp: { servers: { fresh: { command: "node" } } } }));
    // 不发出任何 watcher 事件也能采纳：这是 `/mcp reload` 手动入口的唯一路径。
    await source.flush?.();
    expect(source.getSnapshot().servers.fresh).toMatchObject({ command: "node" });
    expect(notifications).toBe(1);
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});

it("treats an emptied explicit override as absent and re-derives from files on flush", async () => {
  const root = await mkdtemp(join(tmpdir(), "mcp-explicit-drop-"));
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify({ mcp: { servers: { fromFiles: { command: "node" } } } }));
  // desktop 注入链路：explicit 覆盖在创建时捕获同一对象引用，`/mcp reload` 就地清空。
  const explicit: Record<string, { command: string }> = { injected: { command: "injected" } };
  const source = await createDynamicMcpConfigSource({
    configPaths: [config],
    userConfigPath: config,
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    explicitServers: explicit,
    workingDirectory: root,
  });
  try {
    expect(source.getSnapshot().servers.injected).toMatchObject({ command: "injected" });
    for (const key of Object.keys(explicit)) delete explicit[key];
    await source.flush?.();
    // 清空后的 explicit 等同未提供：快照回到文件解析，注入项消失、文件项出现。
    expect(source.getSnapshot().servers.injected).toBeUndefined();
    expect(source.getSnapshot().servers.fromFiles).toMatchObject({ command: "node" });
  } finally {
    source.close();
    await rm(root, { recursive: true, force: true });
    watchers.length = 0;
  }
});
