import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/**
 * LAN server 的唯一 HTTP 面：Vite 静态产物 + SPA fallback。
 * 不做目录列表/路径穿越/sourcemap；index.html no-cache，hash 资产 immutable。
 */
export async function serveLanStaticFile(
  request: IncomingMessage,
  response: ServerResponse,
  staticRoot: string,
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405).end();
    return;
  }
  const url = new URL(request.url ?? "/", "http://lan.invalid");
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    response.writeHead(400).end();
    return;
  }
  const filePath = await resolveLanStaticFile(staticRoot, pathname);
  if (!filePath) {
    response.writeHead(404).end();
    return;
  }
  const content = await readFile(filePath);
  response.writeHead(200, {
    "Content-Type": MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": filePath.endsWith("index.html")
      ? "no-cache"
      : "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
  });
  if (request.method === "HEAD") response.end();
  else response.end(content);
}

async function resolveLanStaticFile(
  staticRoot: string,
  pathname: string,
): Promise<string | undefined> {
  // SPA fallback：无扩展名路径回退 index.html；带扩展名的缺失资源 404。
  const root = resolve(staticRoot);
  const hasExtension = extname(pathname) !== "";
  const relative = pathname.replace(/^\/+/, "");
  const candidates = hasExtension ? [relative] : [relative, "index.html"];
  for (const candidate of candidates) {
    if (!candidate || candidate.includes("\0")) continue;
    const filePath = resolve(root, candidate);
    if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) continue;
    // sourcemap 不进包，也不提供服务。
    if (filePath.endsWith(".map")) continue;
    const fileStat = await stat(filePath).catch(() => undefined);
    if (fileStat?.isFile()) return filePath;
  }
  return undefined;
}
