import { Socket } from "node:net";

const port = Number(process.env.CHUNGUS_SMOKE_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Pi smoke requires a loopback port");

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const target = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (target?.host !== "127.0.0.1" || Number(target.port) !== port) {
    throw new Error("Pi smoke may connect only to its local fixture");
  }
  return connect.apply(this, args);
};

export default function registerLocalProvider(pi) {
  pi.registerProvider("chungus-smoke", {
    name: "Chungus smoke fixture",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "chungus-local-test",
    api: "openai-completions",
    models: [{
      id: "test-model",
      name: "Smoke test model",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16_384,
      maxTokens: 1_024,
    }],
  });
}
