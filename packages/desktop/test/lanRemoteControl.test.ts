import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { buildLanRemoteControlQrUrl, parseLanRemoteControlQrParams } from "@zcode/shared";
import { LanRemoteControlServer } from "../src/main/lan-remote-control/lanRemoteControlServer.js";
import {
  isPrivateLanIPv4,
  isPrivateRemoteAddress,
  listLanAddresses,
} from "../src/main/lan-remote-control/lanAddresses.js";
import { createLanRemoteControlSession } from "../src/main/lan-remote-control/lanDeviceTransport.js";

const logger = { info: () => {}, warn: () => {}, error: () => {} };

describe("lan QR build/parse", () => {
  it("roundtrips sid/token/mid/name/version", () => {
    const url = buildLanRemoteControlQrUrl({
      baseUrl: "http://192.168.1.23:51234/remote/v4",
      deviceSid: "lan-abc",
      token: "AAAAAAAAAAAAAAAAAAAAAQ",
      deviceMid: "mid-1",
      deviceName: "My PC",
      appVersion: "4.2.0",
    });
    const parsed = parseLanRemoteControlQrParams(new URL(url).searchParams);
    expect(parsed).toEqual({
      deviceSid: "lan-abc",
      token: "AAAAAAAAAAAAAAAAAAAAAQ",
      deviceMid: "mid-1",
      deviceName: "My PC",
      appVersion: "4.2.0",
    });
    expect(new URL(url).searchParams.get("lan")).toBe("1");
  });

  it("rejects missing lan flag / bad token / legacy v1 params / oversize sid", () => {
    const valid = new URLSearchParams("lan=1&sid=lan-x&lt=AAAAAAAAAAAAAAAAAAAAAQ");
    expect(parseLanRemoteControlQrParams(valid)).not.toBeNull();
    const noLan = new URLSearchParams("sid=lan-x&lt=AAAAAAAAAAAAAAAAAAAAAQ");
    expect(parseLanRemoteControlQrParams(noLan)).toBeNull();
    const badToken = new URLSearchParams("lan=1&sid=lan-x&lt=short");
    expect(parseLanRemoteControlQrParams(badToken)).toBeNull();
    const legacy = new URLSearchParams("lan=1&sid=lan-x&lt=AAAAAAAAAAAAAAAAAAAAAQ&hash=abc");
    expect(parseLanRemoteControlQrParams(legacy)).toBeNull();
    const longSid = new URLSearchParams(`lan=1&sid=${"x".repeat(200)}&lt=AAAAAAAAAAAAAAAAAAAAAQ`);
    expect(parseLanRemoteControlQrParams(longSid)).toBeNull();
  });

  it("strips legacy credentials inherited from base url", () => {
    const url = buildLanRemoteControlQrUrl({
      baseUrl: "http://192.168.1.2:1/remote/v4?hash=evil&t=legacy",
      deviceSid: "lan-abc",
      token: "AAAAAAAAAAAAAAAAAAAAAQ",
    });
    expect(url).not.toContain("hash=evil");
    expect(url).not.toContain("t=legacy");
  });
});

describe("lan session", () => {
  it("generates relay-shaped token and lan- sid", () => {
    const session = createLanRemoteControlSession();
    expect(session.sid).toMatch(/^lan-/);
    expect(session.token).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
  });
});

describe("lan addresses", () => {
  it("classifies private ipv4 ranges", () => {
    expect(isPrivateLanIPv4("192.168.1.1")).toBe(true);
    expect(isPrivateLanIPv4("10.0.0.1")).toBe(true);
    expect(isPrivateLanIPv4("172.16.0.1")).toBe(true);
    expect(isPrivateLanIPv4("172.31.255.255")).toBe(true);
    expect(isPrivateLanIPv4("172.15.0.1")).toBe(false);
    expect(isPrivateLanIPv4("100.64.0.1")).toBe(true);
    expect(isPrivateLanIPv4("8.8.8.8")).toBe(false);
    expect(isPrivateLanIPv4("bad")).toBe(false);
  });

  it("accepts ipv4-mapped and loopback remotes, rejects public", () => {
    expect(isPrivateRemoteAddress("::ffff:192.168.1.5")).toBe(true);
    expect(isPrivateRemoteAddress("127.0.0.1")).toBe(true);
    expect(isPrivateRemoteAddress("::ffff:8.8.8.8")).toBe(false);
    expect(isPrivateRemoteAddress(undefined)).toBe(false);
  });

  it("ranks physical interfaces before vpn/virtual", () => {
    const rows = listLanAddresses({
      en0: [{ address: "192.168.1.23", family: "IPv4", internal: false } as never],
      utun3: [{ address: "10.8.0.2", family: "IPv4", internal: false } as never],
      docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false } as never],
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true } as never],
    });
    expect(rows.length).toBe(3);
    expect(rows[0]!.address).toBe("192.168.1.23");
    expect(rows[0]!.primary).toBe(true);
    expect(rows[1]!.address).toBe("172.17.0.1");
    expect(rows[2]!.address).toBe("10.8.0.2");
  });

  it("deprioritizes CGNAT and link-local below RFC1918 on same interface class", () => {
    const rows = listLanAddresses({
      en0: [{ address: "100.64.1.1", family: "IPv4", internal: false } as never],
      en1: [{ address: "192.168.1.23", family: "IPv4", internal: false } as never],
      en2: [{ address: "169.254.9.9", family: "IPv4", internal: false } as never],
    });
    expect(rows.map((row) => row.address)).toEqual(["192.168.1.23", "100.64.1.1", "169.254.9.9"]);
  });
});

describe("LanRemoteControlServer", () => {
  let dir: string;
  let server: LanRemoteControlServer | undefined;
  let session: ReturnType<typeof createLanRemoteControlSession>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "lan-static-"));
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "index.html"), "<html>remote</html>");
    await writeFile(join(dir, "assets", "app.js"), "console.log(1)");
    await writeFile(join(dir, "secret.map"), "{}");
    session = createLanRemoteControlSession();
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  async function startServer(
    callbacks: Partial<ConstructorParameters<typeof LanRemoteControlServer>[0]> = {},
  ) {
    server = new LanRemoteControlServer({
      staticRoot: dir,
      session,
      deviceMid: "mid-test",
      logger,
      onTerminalPaired: () => {},
      onTerminalUnpaired: () => {},
      onPayload: () => {},
      ...callbacks,
    });
    const { port } = await server.start(0);
    return port;
  }

  function connect(port: number, token: string, mid?: string) {
    const qs = new URLSearchParams({ token });
    if (mid) qs.set("mid", mid);
    return new WebSocket(`ws://127.0.0.1:${port}/api/v1/remote/ws2?${qs.toString()}`);
  }

  function authInit(ws: WebSocket, sid: string) {
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "auth_init", device_sid: sid, meta: { platform: "ios" } }));
    });
  }

  async function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise) => {
      ws.once("message", (raw) => resolvePromise(JSON.parse(raw.toString())));
    });
  }

  it("serves index.html for SPA paths and rejects map/traversal", async () => {
    const port = await startServer();
    const page = await fetch(`http://127.0.0.1:${port}/remote/v4?lan=1`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("remote");
    const asset = await fetch(`http://127.0.0.1:${port}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    const map = await fetch(`http://127.0.0.1:${port}/secret.map`);
    expect(map.status).toBe(404);
    const traversal = await fetch(`http://127.0.0.1:${port}/../package.json`);
    expect([403, 404]).toContain(traversal.status);
  });

  it("rejects wrong token with 401 and pairs correct terminal", async () => {
    const port = await startServer();
    await expect(
      new Promise((resolvePromise, reject) => {
        const ws = connect(port, "wrong-token-wrong-token-");
        ws.on("open", () => resolvePromise(ws));
        ws.on("unexpected-response", (_req, res) => {
          expect(res.statusCode).toBe(401);
          resolvePromise(null);
        });
        ws.on("error", reject);
      }),
    ).resolves.toBeNull();

    const ws = connect(port, session.token, "mid-test");
    authInit(ws, session.sid);
    const ack = await nextMessage(ws);
    expect(ack.type).toBe("auth_ack");
    expect(ack.pair_status).toBe("matched");
    expect(ack.terminal_sid).toBeTruthy();
    ws.close();
  });

  it("answers pair_status_query and forwards data payloads both ways", async () => {
    const received: unknown[] = [];
    const port = await startServer({ onPayload: (payload) => received.push(payload) });
    const ws = connect(port, session.token);
    authInit(ws, session.sid);
    await nextMessage(ws); // auth_ack
    ws.send(JSON.stringify({ type: "pair_status_query", client_ts: 1 }));
    const statusAck = await nextMessage(ws);
    expect(statusAck.type).toBe("pair_status_ack");
    expect(statusAck.pair_status).toBe("matched");

    ws.send(JSON.stringify({ type: "data", payload: { zcode_type: "ping-x" }, client_ts: 2 }));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    expect(received).toEqual([{ zcode_type: "ping-x" }]);

    expect(server!.sendData({ zcode_type: "pong-x" })).toBe(true);
    const downlink = await nextMessage(ws);
    expect(downlink.type).toBe("data");
    expect((downlink.payload as Record<string, unknown>).zcode_type).toBe("pong-x");
    ws.close();
  });

  it("kicks previous terminal when a new one pairs", async () => {
    const port = await startServer();
    const first = connect(port, session.token);
    authInit(first, session.sid);
    await nextMessage(first);
    const kickedPromise = nextMessage(first);
    const second = connect(port, session.token);
    authInit(second, session.sid);
    const secondAck = await nextMessage(second);
    expect(secondAck.type).toBe("auth_ack");
    const kicked = await kickedPromise;
    expect(kicked.type).toBe("error");
    expect(kicked.code).toBe("KICKED");
    second.close();
  });

  it("rejects auth_init with wrong sid", async () => {
    const port = await startServer();
    const ws = connect(port, session.token);
    authInit(ws, "wrong-sid");
    const message = await nextMessage(ws);
    expect(message.type).toBe("error");
    expect(message.code).toBe("AUTH_FAILED");
  });

  it("invalidates old token after refreshSession", async () => {
    const port = await startServer();
    const oldToken = session.token;
    const next = createLanRemoteControlSession();
    server!.refreshSession(next);
    await expect(
      new Promise((resolvePromise) => {
        const ws = connect(port, oldToken);
        ws.on("open", () => resolvePromise("opened"));
        ws.on("unexpected-response", (_req, res) => resolvePromise(res.statusCode));
        ws.on("error", () => resolvePromise("error"));
      }),
    ).resolves.toBe(401);
  });
});
