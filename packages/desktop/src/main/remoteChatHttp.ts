import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeMessageWithParts } from "@zcode/shared";

/**
 * 远程链接对话 HTTP 层（docs/conversation-product-protocol.md「远程链接对话」）。
 * 只做会话→Host 解析与转发：Main 不承载任务/队列/快照等业务状态，enabled 与每会话
 * token 的唯一权威在 CLI runtime（经 dispatch 的 pingRemoteChat 结果裁决）。
 */
export type RemoteChatDispatchRequest =
  | {
      action: "command";
      sessionId: string;
      command: string;
      commandId: string;
      payload?: Record<string, unknown>;
      /** presented token（Host ping 闸校验；缺席则只做 enabled 探测）。 */
      token?: string;
    }
  | { action: "context"; sessionId: string; limit: number; token?: string }
  | { action: "list" };

export interface RemoteChatSessionInfo {
  sessionId: string;
  title: string;
  workspacePath: string;
}

export interface RemoteChatDispatchResult {
  ok: boolean;
  ack?: CommandAck;
  messages?: ZCodeMessageWithParts[];
  sessions?: RemoteChatSessionInfo[];
  error?: string;
}

export interface RemoteChatHttpOptions {
  /** 默认 3031；ZCODE_REMOTE_CHAT_PORT 可覆盖。0 = 系统分配。 */
  port?: number;
  dispatch: (request: RemoteChatDispatchRequest) => Promise<RemoteChatDispatchResult>;
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(data);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error("body_too_large");
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("invalid_body");
  }
  return parsed as Record<string, unknown>;
}

export function projectRemoteChatMessage(message: ZCodeMessageWithParts): {
  id: string;
  role: string;
  text: string;
  time: number;
} {
  const text = message.parts
    .filter((part) => part.type === "text")
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("");
  return {
    id: message.info.messageId,
    role: message.info.role,
    text,
    time: message.info.time.created,
  };
}

/** 数据路由的 token：缺失返回 undefined（调用方回 401），Host ping 闸再裁决匹配。 */
function presentedToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization ?? "";
  return auth.startsWith("Bearer ") && auth.slice(7).trim() ? auth.slice(7).trim() : undefined;
}

/** Host ping 闸的 error → HTTP 状态：未启用 403、token 不匹配 401、未知会话 404。 */
function pingGateStatus(error: string | undefined): number | undefined {
  if (error === "remoteChatDisabled") return 403;
  if (error === "remoteChatTokenMismatch") return 401;
  if (error === "session_not_found") return 404;
  return undefined;
}

export function createRemoteChatHttpServer(options: RemoteChatHttpOptions) {
  const logger = options.logger;
  const server: Server = createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (error) {
      logger?.warn("[remote-chat] unhandled", error);
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      else res.end();
    }
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const listMatch = path === "/api/remote-chat/sessions";
    const contextMatch = /^\/api\/remote-chat\/([^/]+)\/context$/.exec(path);
    const messagesMatch = /^\/api\/remote-chat\/([^/]+)\/messages$/.exec(path);
    const steerMatch = /^\/api\/remote-chat\/([^/]+)\/queue\/([^/]+)\/steer$/.exec(path);
    if (!listMatch && !contextMatch && !messagesMatch && !steerMatch) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    if (listMatch && req.method === "GET") {
      const result = await options.dispatch({ action: "list" });
      if (!result.ok) {
        sendJson(res, 502, { error: result.error ?? "dispatch_failed" });
        return;
      }
      sendJson(res, 200, { sessions: result.sessions ?? [] });
      return;
    }

    // 数据路由：token 必带（缺失直接 401），匹配与启用由 Host ping 闸裁决。
    const token = presentedToken(req);
    if (!token) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const sessionId = decodeURIComponent((contextMatch ?? messagesMatch ?? steerMatch)![1]!);

    if (contextMatch && req.method === "GET") {
      const rawLimit = Number(url.searchParams.get("limit"));
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
          : DEFAULT_LIMIT;
      const result = await options.dispatch({ action: "context", sessionId, limit, token });
      if (!result.ok) {
        const status = pingGateStatus(result.error);
        if (status !== undefined) {
          sendJson(res, status, {
            error:
              result.error === "remoteChatDisabled"
                ? "remote_chat_disabled"
                : result.error === "remoteChatTokenMismatch"
                  ? "unauthorized"
                  : result.error,
          });
          return;
        }
        sendJson(res, 502, { error: result.error ?? "dispatch_failed" });
        return;
      }
      const messages = (result.messages ?? [])
        .map(projectRemoteChatMessage)
        .filter((m) => m.text.length > 0);
      sendJson(res, 200, { sessionId, messages });
      return;
    }

    if (messagesMatch && req.method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { error: "invalid_body" });
        return;
      }
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const clientRequestId =
        typeof body.clientRequestId === "string" && body.clientRequestId.trim()
          ? body.clientRequestId.trim()
          : randomUUID();
      if (!text) {
        sendJson(res, 400, { error: "text_required" });
        return;
      }
      const delivery =
        body.delivery === "guide" || body.delivery === "startNow" || body.delivery === "queue"
          ? body.delivery
          : undefined;
      const result = await options.dispatch({
        action: "command",
        sessionId,
        command: "sendText",
        commandId: `remote-chat:${clientRequestId}`,
        token,
        payload: {
          text,
          source: { kind: "remote-api" },
          ...(delivery ? { requestedDelivery: delivery } : {}),
        },
      });
      if (!result.ok) {
        const status = pingGateStatus(result.error);
        if (status !== undefined) {
          sendJson(res, status, {
            error:
              result.error === "remoteChatDisabled"
                ? "remote_chat_disabled"
                : result.error === "remoteChatTokenMismatch"
                  ? "unauthorized"
                  : result.error,
          });
          return;
        }
        sendJson(res, 502, { error: result.error ?? "dispatch_failed" });
        return;
      }
      const ack = result.ack;
      if (ack?.status === "accepted" || ack?.status === "duplicate" || ack?.status === "noop") {
        sendJson(res, 200, { accepted: true, status: ack.status, commandId: ack.commandId });
        return;
      }
      if (ack?.reasonCode === "remoteChatDisabled") {
        sendJson(res, 403, { error: "remote_chat_disabled" });
        return;
      }
      if (ack?.reasonCode === "remoteChatCompactPaused") {
        sendJson(res, 409, { error: "compact_paused" });
        return;
      }
      sendJson(res, 400, { error: ack?.reasonCode ?? "rejected", message: ack?.message });
      return;
    }

    if (steerMatch && req.method === "POST") {
      const queueItemId = decodeURIComponent(steerMatch[2]!);
      const result = await options.dispatch({
        action: "command",
        sessionId,
        command: "steerQueuedItem",
        commandId: `remote-chat-steer:${randomUUID()}`,
        token,
        payload: { queueItemId },
      });
      if (!result.ok) {
        const status = pingGateStatus(result.error);
        if (status !== undefined) {
          sendJson(res, status, {
            error:
              result.error === "remoteChatDisabled"
                ? "remote_chat_disabled"
                : result.error === "remoteChatTokenMismatch"
                  ? "unauthorized"
                  : result.error,
          });
          return;
        }
        sendJson(res, 502, { error: result.error ?? "dispatch_failed" });
        return;
      }
      const ack = result.ack;
      if (ack?.status === "accepted" || ack?.status === "duplicate" || ack?.status === "noop") {
        sendJson(res, 200, { accepted: true, status: ack.status, commandId: ack.commandId });
        return;
      }
      if (ack?.reasonCode === "guard.remoteChatNotRemoteItem") {
        sendJson(res, 422, { error: "not_remote_item" });
        return;
      }
      if (ack?.reasonCode === "guard.remoteChatSteerNotAdmitted") {
        sendJson(res, 409, { error: "steer_not_admitted" });
        return;
      }
      sendJson(res, 400, { error: ack?.reasonCode ?? "rejected", message: ack?.message });
      return;
    }

    sendJson(res, 405, { error: "method_not_allowed" });
  }

  return {
    async start(): Promise<number> {
      const port = options.port ?? (Number(process.env["ZCODE_REMOTE_CHAT_PORT"]) || 3031);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "0.0.0.0", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const address = server.address();
      const bound = typeof address === "object" && address ? address.port : port;
      logger?.info(`[remote-chat] listening on 0.0.0.0:${bound}`);
      return bound;
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}
