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
 * 信任原则：只看系统是否真的处于被驱动的交接中，不看 API 返回什么——交接真的做了卸载。恢复
 * 失败（failed）不算交接中，沿用默认重试，由面板提示用户介入。阶段在 holding 集但记录的
 * guardian 已死（主机重启 / 异常退出留下遗留记录）时同样不算交接中——核对 guardian 存活，
 * 避免在无人推进恢复的记录上无限等待。
 *
 * 路径与助手同源（`homedir()`），刻意不接 `ZCODE_DATA_BASE_DIR`：两处读的必须是同一个文件。
 * 读取不加锁：助手用 tmp+rename 原子替换，不会读到半截 JSON；任何读不到、解析不了、非 Linux
 * 的情况都按「没有交接」处理，让默认重试语义原样生效。
 */
const HOLDING_PHASES: ReadonlySet<string> = new Set(["releasing", "running", "restoring"]);

/** control.json 的 guardian 字段形状：guardian 进程自写的身份（与助手 identity() 同形）。 */
interface GuardianRef {
  pid?: unknown;
  start?: unknown;
  boot?: unknown;
}

/**
 * 驱动交接的 guardian 是否存活：/proc/<pid>/stat 的 starttime（field 20）+ boot_id，防 pid 复用——
 * 与助手 model.mjs 的 identity/alive 及桌面端 gpuGuardianAlive 同语义。进程已退、僵尸、starttime
 * 不符、boot_id 不符或读不到都按死亡处理。
 */
async function guardianAlive(ref: GuardianRef | undefined | null): Promise<boolean> {
  if (typeof ref?.pid !== "number" || !Number.isSafeInteger(ref.pid) || ref.pid < 1) return false;
  if (typeof ref.start !== "string" || typeof ref.boot !== "string") return false;
  try {
    const stat = await readFile(`/proc/${ref.pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (
      fields[0] !== "Z" &&
      fields[19] === ref.start &&
      (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() === ref.boot
    );
  } catch {
    return false;
  }
}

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
  let control: { phase?: unknown; guardian?: GuardianRef };
  try {
    control = JSON.parse(text) as { phase?: unknown; guardian?: GuardianRef };
  } catch {
    return false;
  }
  if (typeof control?.phase !== "string" || !HOLDING_PHASES.has(control.phase)) return false;
  // 阶段在交接中但记录的 guardian 已死（主机重启 / 异常退出留下遗留记录）：无人推进恢复，
  // 按「没有交接」处理让默认重试/失败语义生效，避免所有会话无限等待
  // （docs/chat/gpu-handoff.md「卸载期间其他会话保活」）。
  if (control.guardian && !(await guardianAlive(control.guardian))) return false;
  return true;
}
