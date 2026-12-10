const { test } = require("node:test");
const assert = require("node:assert");
const http = require("http");
const { WebSocket } = require("ws");
const { setupWebSocketServer } = require("../src/wsHandler");

const UUID = "4b1b6efa1f0d49aeb66f2ef036c26138";
const HEARTBEAT = 100;

async function startServer() {
  const server = http.createServer();
  const wss = setupWebSocketServer(server, UUID, { heartbeatInterval: HEARTBEAT });
  await new Promise((resolve) => server.listen(0, resolve));
  const close = () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
  };
  return { url: `ws://127.0.0.1:${server.address().port}`, close };
}

test("不响应 pong 的连接被心跳清理", { timeout: 2000 }, async () => {
  const { url, close } = await startServer();
  // autoPong: false 模拟已断网、不再回应 ping 的客户端
  const ws = new WebSocket(url, { autoPong: false });
  const start = Date.now();
  await new Promise((resolve) => ws.once("close", resolve));
  close();
  assert.ok(Date.now() - start < HEARTBEAT * 5);
});

test("正常响应 pong 的连接保持存活", async () => {
  const { url, close } = await startServer();
  const ws = new WebSocket(url);
  let closed = false;
  ws.once("close", () => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, HEARTBEAT * 5));
  assert.strictEqual(closed, false);
  ws.terminate();
  close();
});

const net = require("net");
const LINGER = 100;

async function startTunnelServer() {
  const server = http.createServer();
  const wss = setupWebSocketServer(server, UUID, { heartbeatInterval: 10000, lingerTimeout: LINGER });
  await new Promise((resolve) => server.listen(0, resolve));
  const close = () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
  };
  return { url: `ws://127.0.0.1:${server.address().port}`, close };
}

async function startTarget(onConnection, options) {
  const target = net.createServer(options, onConnection);
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  return target;
}

// VLESS 请求头：版本 0 + UUID + 附加信息长度 0 + 命令 TCP + 端口 + IPv4 127.0.0.1
function vlessHeader(port) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  return Buffer.concat([
    Buffer.from([0]),
    Buffer.from(UUID, "hex"),
    Buffer.from([0, 1]),
    portBuf,
    Buffer.from([1, 127, 0, 0, 1]),
  ]);
}

test("客户端断开后，不回 FIN 也不发数据的目标连接仍会被清理", { timeout: 3000 }, async () => {
  let targetSocketClosed;
  const closedPromise = new Promise((resolve) => (targetSocketClosed = resolve));
  // allowHalfOpen 模拟收到 FIN 后既不关闭也不发数据的目标。等过了收尾时间再写两次做探测：
  // 隧道端已释放连接则第一次写入换来 RST，第二次写入报 EPIPE/ECONNRESET 使目标连接关闭；
  // 若隧道端连接仍挂着，写入都会被正常接收
  const target = await startTarget(
    (sock) => {
      sock.on("error", () => {});
      sock.once("close", targetSocketClosed);
      sock.once("end", () =>
        setTimeout(() => {
          sock.write("probe");
          setTimeout(() => sock.write("probe"), 50);
        }, LINGER * 3),
      );
    },
    { allowHalfOpen: true },
  );
  const { url, close } = await startTunnelServer();

  const ws = new WebSocket(url);
  await new Promise((resolve) => ws.once("open", resolve));
  ws.send(vlessHeader(target.address().port));
  await new Promise((resolve) => ws.once("message", resolve)); // 成功响应
  await new Promise((resolve) => setTimeout(resolve, 50));
  ws.terminate();

  await closedPromise;
  close();
  target.close();
});

test("目标发完数据后关闭，隧道正常关闭且客户端收全数据", { timeout: 10000 }, async () => {
  const SIZE = 4 * 1024 * 1024;
  const target = await startTarget((sock) => sock.end(Buffer.alloc(SIZE, 7)));
  const { url, close } = await startTunnelServer();

  const ws = new WebSocket(url);
  await new Promise((resolve) => ws.once("open", resolve));
  let received = -2; // 扣除 2 字节成功响应
  ws.on("message", (data) => (received += data.length));
  ws.send(vlessHeader(target.address().port));

  // 强制 terminate 会丢弃服务端尚未发出的尾部数据，客户端看到的关闭码是 1006（异常关闭）
  const code = await new Promise((resolve) => ws.once("close", resolve));
  close();
  target.close();
  assert.notStrictEqual(code, 1006);
  assert.strictEqual(received, SIZE);
});
