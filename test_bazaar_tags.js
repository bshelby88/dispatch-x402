// [BAZAAR-TAGS 2027-01-01] CDP Bazaar search weights a resource's `tags`.
// Verifies the live 402 challenge (payment-required header AND body) and the
// /.well-known/x402.json manifest carry the per-route buyer-intent tags.
// No payment, no network spend.
"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const http = require("node:http");
const net = require("node:net");
const test = require("node:test");

const root = __dirname;
const EXPECTED = {
  "/dispatch": ["x402 dispatch", "agent dispatch", "task routing", "service discovery", "x402"],
};

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function request(port, method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: pathname, headers: { "content-type": "application/json", ...headers } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test("POST /dispatch 402 challenge + manifest carry Bazaar tags", async (t) => {
  const port = await reservePort();
  const child = spawn(process.execPath, ["index.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      X402_PAY_TO: "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f",
      CDP_API_KEY_ID: "",
      CDP_API_KEY_SECRET: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (c) => (output += c));
  child.stderr.on("data", (c) => (output += c));
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });

  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early code=${child.exitCode}\n${output}`);
    try {
      const r = await request(port, "GET", "/health");
      if (r.status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  for (let i = 0; i < 60 && !/facilitator ready|will init lazily/.test(output); i++) {
    await new Promise((r) => setTimeout(r, 500));
  }

  for (const [route, tags] of Object.entries(EXPECTED)) {
    const res = await request(port, "POST", route, { intent: "score this cold email for me", params: {} });
    assert.equal(res.status, 402, `expected 402, got ${res.status}: ${output.slice(0, 400)}`);
    const hdr = res.headers["payment-required"];
    assert.ok(hdr, "payment-required header present");
    assert.ok(Buffer.byteLength(hdr) < 4096, "challenge header fits 4 KB proxy buffer");
    const dec = JSON.parse(Buffer.from(hdr, "base64").toString("utf8"));
    assert.deepEqual(dec.resource.tags, tags, "header resource.tags");
    const body = JSON.parse(res.body);
    assert.deepEqual(body.resource.tags, tags, "body resource.tags");
    assert.ok(body.payment_instructions, "body keeps payment_instructions");
  }

  const man = await request(port, "GET", "/.well-known/x402.json");
  assert.equal(man.status, 200);
  const doc = JSON.parse(man.body);
  for (const [route, tags] of Object.entries(EXPECTED)) {
    assert.deepEqual(doc.endpoints[route].tags, tags, "manifest tags");
  }
});
