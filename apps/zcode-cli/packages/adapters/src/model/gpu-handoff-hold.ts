import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * 本机 GPU 交接是否正在卸载/恢复模型（docs/chat/gpu-handoff.md「卸载期间其他会话保活」）。
 *
 * 唯一判定源是助手原子写的 `~/.config/zcode-gpu-handoff/state/control.json`：阶段为
 * releasing、running 或 restoring 即模型不在位。助手在停模型**之前**发布 releasing、在重载
 * **之前**发布 restoring、恢复完成**之后**才回 idle，所以这份状态覆盖整个卸载窗口，没有空档。
 *
 * 信任原则：只看系统是否处于交接中，不看 API 返回什么——交接真的做了卸载。恢复失败（failed）
 * 不算交接中，沿用默认重试，由面板提示用户介入。
 *
 * 路径与助手同源（`homedir()`），刻意不接 `ZCODE_DATA_BASE_DIR`：两处读的必须是同一个文件。
 * 读取不加锁：助手用 tmp+rename 原子替换，不会读到半截 JSON；任何读不到、解析不了、非 Linux
 * 的情况都按「没有交接」处理，让默认重试语义原样生效。
 */
const HOLDING_PHASES: ReadonlySet<string> = new Set(["releasing", "running", "restoring"]);

export interface GpuHandoffHoldOptions {
  /** 测试注入用；默认 `os.homedir()`。 */
  homedir?: () => string;
}

export function gpuHandoffControlPath(homedirFn: () => string = homedir): string {
  return join(homedirFn(), ".config", "zcode-gpu-handoff", "state", "control.json");
}

export async function isGpuHandoffHolding(options: GpuHandoffHoldOptions = {}): Promise<boolean> {
  if (process.platform !== "linux") return false;
  let text: string;
  try {
    text = await readFile(gpuHandoffControlPath(options.homedir), "utf8");
  } catch {
    return false;
  }
  try {
    const control = JSON.parse(text) as { phase?: unknown };
    return typeof control?.phase === "string" && HOLDING_PHASES.has(control.phase);
  } catch {
    return false;
  }
}
