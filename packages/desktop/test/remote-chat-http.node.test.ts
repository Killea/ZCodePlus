// 远程链接对话 HTTP 层（src/main/remoteChatHttp.ts）回归：每会话 token 转发、context 投影、
// messages/steer 的 ack→HTTP 映射、clientRequestId 幂等键、发现端点。纯 node:http，dispatch 可注入。
// pnpm --filter @zcode/desktop test:remote-chat-http
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createRemoteChatHttpServer,
  projectRemoteChatMessage,
  type RemoteChatDispatchRequest,
  type RemoteChatDispatchResult,
} from "../src/main/remoteChatHttp.js";
import type { ZCodeMessageWithParts } from "@zcode/shared";

const TOKEN = "session-token";

async function startServer(
  dispatch: (r: RemoteChatDispatchRequest) => Promise<RemoteChatDispatchResult>,
) {
  const server = createRemoteChatHttpServer({ port: 0, dispatch });
  const port = await server.start();
  return { server, base: `http://127.0.0.1:${port}` };
}

function sampleMessage(
  id: string,
  role: "user" | "assistant",
  text: string,
  created = 1_700_000_000_000,
): ZCodeMessageWithParts {
  return {
    info: {
      messageId: id,
      sessionId: "s1",
      role,
      time: { created },
      agent: "agent",
      ...(role === "assistant" ? { parentMessageId: "p1" } : {}),
    } as never,
    parts: [{ partId: `part-${id}`, sessionId: "s1", messageId: id, type: "text", text }] as never,
  };
}

test("context: token 转发、投影与空文本过滤", async () => {
  let seenToken: string | undefined;
  const { server, base } = await startServer(async (req) => {
    if (req.action === "context") seenToken = req.token;
    return {
      ok: true,
      messages: [
        sampleMessage("m1", "user", "hello"),
        sampleMessage("m2", "assistant", ""),
        sampleMessage("m3", "assistant", "world"),
      ],
    };
  });
  try {
    const noAuth = await fetch(`${base}/api/remote-chat/s1/context`);
    assert.equal(noAuth.status, 401);
    const res = await fetch(`${base}/api/remote-chat/s1/context?limit=5`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(res.status, 200);
    assert.equal(seenToken, TOKEN);
    const body = await res.json();
    assert.deepEqual(body.messages, [
      { id: "m1", role: "user", text: "hello", time: 1_700_000_000_000 },
      { id: "m3", role: "assistant", text: "world", time: 1_700_000_000_000 },
    ]);
  } finally {
    await server.close();
  }
});

test("context: 未启用 403、token 不匹配 401，limit 钳到 200", async () => {
  let seenLimit = 0;
  const { server, base } = await startServer(async (req) => {
    if (req.action === "context") {
      seenLimit = req.limit;
      return { ok: false, error: req.token === TOKEN ? "remoteChatDisabled" : "remoteChatTokenMismatch" };
    }
    return { ok: false, error: "unexpected" };
  });
  try {
    const res = await fetch(`${base}/api/remote-chat/s1/context?limit=999`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(res.status, 403);
    assert.equal(seenLimit, 200);
    const wrong = await fetch(`${base}/api/remote-chat/s1/context`, {
      headers: { authorization: "Bearer other-session-token" },
    });
    assert.equal(wrong.status, 401);
  } finally {
    await server.close();
  }
});

test("sessions: 发现端点无 token 返回已启用会话元数据", async () => {
  const { server, base } = await startServer(async (req) => {
    if (req.action === "list") {
      return {
        ok: true,
        sessions: [{ sessionId: "s1", title: "demo", workspacePath: "/w" }],
      };
    }
    return { ok: false, error: "unexpected" };
  });
  try {
    const res = await fetch(`${base}/api/remote-chat/sessions`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      sessions: [{ sessionId: "s1", title: "demo", workspacePath: "/w" }],
    });
  } finally {
    await server.close();
  }
});

test("messages: 幂等键与 source 转发，ack 映射 200/403/409/400", async () => {
  const seen: RemoteChatDispatchRequest[] = [];
  let nextAck: RemoteChatDispatchResult = {
    ok: true,
    ack: { commandId: "c1", status: "accepted", revisionAtDecision: 1 },
  };
  const { server, base } = await startServer(async (req) => {
    seen.push(req);
    return nextAck;
  });
  const post = (body: unknown) =>
    fetch(`${base}/api/remote-chat/s1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    const ok = await post({ text: "hi", clientRequestId: "rid-1" });
    assert.equal(ok.status, 200);
    const dispatched = seen[0]!;
    assert.equal(dispatched.action, "command");
    if (dispatched.action === "command") {
      assert.equal(dispatched.command, "sendText");
      assert.equal(dispatched.commandId, "remote-chat:rid-1");
      assert.equal(dispatched.token, TOKEN);
      assert.deepEqual(dispatched.payload?.source, { kind: "remote-api" });
    }

    // Host ping 闸拒绝：未启用 403 / token 不匹配 401（ok:false 路径）。
    nextAck = { ok: false, error: "remoteChatDisabled" };
    assert.equal((await post({ text: "hi", clientRequestId: "rid-g1" })).status, 403);
    nextAck = { ok: false, error: "remoteChatTokenMismatch" };
    assert.equal((await post({ text: "hi", clientRequestId: "rid-g2" })).status, 401);

    nextAck = {
      ok: true,
      ack: {
        commandId: "c2",
        status: "rejected",
        reasonCode: "remoteChatDisabled",
        revisionAtDecision: 1,
      },
    };
    assert.equal((await post({ text: "hi", clientRequestId: "rid-2" })).status, 403);

    nextAck = {
      ok: true,
      ack: {
        commandId: "c3",
        status: "rejected",
        reasonCode: "remoteChatCompactPaused",
        revisionAtDecision: 1,
      },
    };
    assert.equal((await post({ text: "hi", clientRequestId: "rid-3" })).status, 409);

    assert.equal((await post({ text: "  ", clientRequestId: "rid-4" })).status, 400);
  } finally {
    await server.close();
  }
});

test("steer: accepted 200，非远程项 422，未接纳 409", async () => {
  let nextAck: RemoteChatDispatchResult = {
    ok: true,
    ack: { commandId: "c1", status: "accepted", revisionAtDecision: 1 },
  };
  const { server, base } = await startServer(async () => nextAck);
  const steer = () =>
    fetch(`${base}/api/remote-chat/s1/queue/q1/steer`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
  try {
    assert.equal((await steer()).status, 200);
    nextAck = {
      ok: true,
      ack: {
        commandId: "c2",
        status: "rejected",
        reasonCode: "guard.remoteChatNotRemoteItem",
        revisionAtDecision: 1,
      },
    };
    assert.equal((await steer()).status, 422);
    nextAck = {
      ok: true,
      ack: {
        commandId: "c3",
        status: "rejected",
        reasonCode: "guard.remoteChatSteerNotAdmitted",
        revisionAtDecision: 1,
      },
    };
    assert.equal((await steer()).status, 409);
  } finally {
    await server.close();
  }
});

test("未知路径 404，错误方法 405", async () => {
  const { server, base } = await startServer(async () => ({ ok: true }));
  try {
    assert.equal(
      (await fetch(`${base}/api/other`, { headers: { authorization: `Bearer ${TOKEN}` } })).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${base}/api/remote-chat/s1/messages`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).status,
      405,
    );
  } finally {
    await server.close();
  }
});

test("projectRemoteChatMessage: 多 text 段拼接", () => {
  const projected = projectRemoteChatMessage({
    info: {
      messageId: "m9",
      sessionId: "s1",
      role: "assistant",
      time: { created: 42 },
      agent: "a",
      parentMessageId: "p",
    },
    parts: [
      { partId: "p1", sessionId: "s1", messageId: "m9", type: "text", text: "part1 " },
      { partId: "p2", sessionId: "s1", messageId: "m9", type: "tool", tool: {} },
      { partId: "p3", sessionId: "s1", messageId: "m9", type: "text", text: "part2" },
    ],
  } as never);
  assert.deepEqual(projected, { id: "m9", role: "assistant", text: "part1 part2", time: 42 });
});
