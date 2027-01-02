import { randomBytes } from "node:crypto";
import { readFile, writeFile, chmod, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * 远程链接对话的机器级共享 token（docs/conversation-product-protocol.md）。
 * 首次读取时生成并持久化到 ~/.zcode/remote-chat-token（0600），内存缓存；
 * 不随会话开关变化——关闭某会话不作废，UI 经 IPlatformService.getRemoteChatToken 读取展示。
 */
const TOKEN_FILE_NAME = "remote-chat-token";
let cachedToken: string | null = null;
let loading: Promise<string> | null = null;

function tokenFilePath(): string {
  return join(homedir(), ".zcode", TOKEN_FILE_NAME);
}

export async function getRemoteChatToken(): Promise<string> {
  if (cachedToken) return cachedToken;
  if (!loading) {
    loading = (async () => {
      const path = tokenFilePath();
      try {
        const existing = (await readFile(path, "utf8")).trim();
        if (/^[0-9a-f]{64}$/.test(existing)) {
          cachedToken = existing;
          return existing;
        }
      } catch {
        // 文件不存在或损坏：重新生成。
      }
      const generated = randomBytes(32).toString("hex");
      await mkdir(join(homedir(), ".zcode"), { recursive: true });
      await writeFile(path, generated + "\n", { mode: 0o600 });
      await chmod(path, 0o600).catch(() => undefined);
      cachedToken = generated;
      return generated;
    })().finally(() => {
      loading = null;
    });
  }
  return loading;
}

/** 仅测试用：重置内存缓存。 */
export function resetRemoteChatTokenCacheForTest(): void {
  cachedToken = null;
  loading = null;
}
