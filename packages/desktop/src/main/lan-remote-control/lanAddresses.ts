import { networkInterfaces } from "node:os";
import type { LanRemoteControlAddress } from "@zcode/shared";

/** 仅 RFC1918 / CGNAT / 链路本地 IPv4 可作为 LAN 服务地址。 */
export function isPrivateLanIPv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((part) => Number(part));
  if (nums.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) return false;
  const a = nums[0]!;
  const b = nums[1]!;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

const PHYSICAL_PREFIX = /^(en|eth|wl|wlan|wi-fi|wifi|lan)/i;
const VIRTUAL_PREFIX = /^(utun|tun|tap|ppp|docker|vbox|vmnet|veth|br-|virtr|lo)/i;

function rankInterface(name: string): number {
  if (PHYSICAL_PREFIX.test(name)) return 0;
  if (VIRTUAL_PREFIX.test(name)) return 2;
  return 1;
}

/** 地址类型权重：RFC1918 最常见于真实 LAN；CGNAT(100.64/10) 多为 Tailscale 等 overlay；
 * 链路本地(169.254/16) 几乎不可用于跨设备访问，排最后。 */
function rankAddressType(address: string): number {
  const parts = address.split(".").map((part) => Number(part));
  const a = parts[0]!;
  const b = parts[1]!;
  if (a === 169 && b === 254) return 2;
  if (a === 100 && b >= 64 && b <= 127) return 1;
  return 0;
}

type NetworkInterfaceRows = ReturnType<typeof networkInterfaces>;

/** 枚举可投放 LAN 二维码的地址；物理网卡优先，VPN/虚拟网卡降权，无缓存。 */
export function listLanAddresses(
  interfaces: NetworkInterfaceRows = networkInterfaces(),
): LanRemoteControlAddress[] {
  const candidates: { address: string; interfaceName: string; rank: number; addrRank: number }[] =
    [];
  for (const [interfaceName, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (!isPrivateLanIPv4(entry.address)) continue;
      candidates.push({
        address: entry.address,
        interfaceName,
        rank: rankInterface(interfaceName),
        addrRank: rankAddressType(entry.address),
      });
    }
  }
  candidates.sort(
    (left, right) =>
      left.rank - right.rank ||
      left.addrRank - right.addrRank ||
      left.interfaceName.localeCompare(right.interfaceName) ||
      left.address.localeCompare(right.address),
  );
  return candidates.map((candidate, index) => ({
    address: candidate.address,
    interfaceName: candidate.interfaceName,
    primary: index === 0,
  }));
}

/** 私网远端地址过滤：非私网来源直接拒绝（spec §8.2）。 */
export function isPrivateRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  // node 在 IPv6 socket 上常给 IPv4-mapped 形式。
  const normalized = remoteAddress.replace(/^::ffff:/i, "");
  if (isPrivateLanIPv4(normalized)) return true;
  if (normalized === "::1" || normalized === "127.0.0.1") return true;
  const lower = normalized.toLowerCase();
  // IPv6 ULA fc00::/7 与链路本地 fe80::/10。
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(lower)) return true;
  return false;
}
