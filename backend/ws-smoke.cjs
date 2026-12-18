// One-off smoke for the /ws realtime feed: boot startServer with a stub worker, connect a
// real WebSocket client, post a chat message through the worker hook and emit a fake pull,
// assert both frames arrive. Run AFTER `npm test` (dist/ is built). Not part of the suite.
const { startServer } = require("./dist/server.js");
const WebSocket = require("ws");

const openings = [];
const worker = {
  chatListeners: new Set(),
  recentOpenings: async () => openings,
  start: async () => {},
  stop: () => {},
  // routes the smoke never hits can be absent — the handler only touches them per-path
};

(async () => {
  const { stop } = await startServer({ worker, port: 8123, fromBlock: 0, log: () => {} });
  const ws = new WebSocket("ws://127.0.0.1:8123/ws");
  const got = [];
  ws.on("message", (d) => got.push(JSON.parse(d.toString())));
  await new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); });

  // chat frame: fire the worker hook exactly as chatPost does
  for (const fn of worker.chatListeners) fn({ wallet: "0xabc", text: "gm from smoke", at: Date.now() });

  // pull frame: make a "new" opening appear; the 5s watcher should broadcast it
  openings.unshift({ name: "Smoke Card PSA 10", valueUsd: 99, at: Date.now() + 1 });

  await new Promise((r) => setTimeout(r, 6500)); // > one pull-watch tick
  ws.close();
  await stop();

  const chat = got.find((g) => g.type === "chat");
  const pull = got.find((g) => g.type === "pull");
  console.log("chat frame:", JSON.stringify(chat));
  console.log("pull frame:", JSON.stringify(pull));
  if (chat?.msg?.text === "gm from smoke" && pull?.pull?.name === "Smoke Card PSA 10") {
    console.log("WS SMOKE: PASS");
    process.exit(0);
  }
  console.log("WS SMOKE: FAIL");
  process.exit(1);
})().catch((e) => {
  console.error("WS SMOKE ERROR:", e);
  process.exit(1);
});
