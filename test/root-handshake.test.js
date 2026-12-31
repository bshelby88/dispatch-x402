"use strict";

// Root handshake contract (ROOT-METHOD FIX, 2026-12-31): POST / probes must get
// the machine handshake JSON (200), not Express's HTML 404, while browser GET /
// keeps the landing page and Accept: application/json GET / keeps the handshake.
const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const { installRootHandshake } = require("../root-handshake.cjs");

function startApp() {
  const app = express();
  installRootHandshake(app);
  app.get("/", (req, res) => res.type("html").send("<html>landing</html>"));
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("POST / returns the machine handshake JSON with 200 and Allow header", async () => {
  const server = await startApp();
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${origin}/`, { method: "POST", headers: { "Content-Type": "application/json" } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /application\/json/);
    assert.equal(res.headers.get("allow"), "GET, HEAD, OPTIONS");
    const body = await res.json();
    assert.equal(body.service, "dispatch");
    assert.ok(Array.isArray(body.endpoints) && body.endpoints.length >= 1);
    assert.match(body.note, /root is an index only/);
  } finally {
    server.close();
  }
});

test("GET / with Accept: application/json returns the handshake; browser GET / keeps HTML", async () => {
  const server = await startApp();
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const json = await fetch(`${origin}/`, { headers: { Accept: "application/json" } });
    assert.equal(json.status, 200);
    const body = await json.json();
    assert.equal(body.service, "dispatch");
    assert.equal(body.note, undefined);

    const html = await fetch(`${origin}/`, { headers: { Accept: "text/html,application/xhtml+xml" } });
    assert.equal(html.status, 200);
    assert.match(await html.text(), /<html>landing<\/html>/);
  } finally {
    server.close();
  }
});

test("non-root paths are untouched by the root handshake", async () => {
  const server = await startApp();
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${origin}/not-a-route`, { method: "POST" });
    assert.equal(res.status, 404);
  } finally {
    server.close();
  }
});
