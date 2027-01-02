const { resolveProductionRecipient } = require("./payment-config.cjs");

const PAY_TO = (() => {
  try {
    return resolveProductionRecipient(process.env);
  } catch (error) {
    console.error(`FATAL: ${error.message}`);
    process.exit(1);
  }
})();

const express = require("express");
const { toonMiddleware } = require("./toon_middleware");
const { paymentMiddleware } = require("@x402/express");
const { x402ResourceServer, HTTPFacilitatorClient } = require("@x402/core/server");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const { declareDiscoveryExtension } = require("@x402/extensions/bazaar");
const { SERVICES, NETWORK_MAINNET } = require("./registry");
const { withReadMethodGates } = require("./method-gates.cjs");

const DISPATCH_PRICE = process.env.DISPATCH_PRICE || "$0.01";
// Buyer-side settlement hint emitted in the 402 challenge (metadata only —
// server verify/settle path unchanged). Fleet lingua-hardening pattern,
// 2026-09-15: walls that omit `facilitator`/`serviceName` were reported
// unbuyable by AgentPay mppscan.
const SERVICE_NAME = "dispatch";
const FACILITATOR_URL = "https://raen-facilitator.fly.dev/facilitator";
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const CLASSIFY_MODEL = process.env.CLASSIFY_MODEL || "claude-haiku-4-5-20251001";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

// Council confidence gate (Forge report, x402 Aggregator, 2026-06-29):
//  >= AUTO  → high-confidence route, safe to auto-execute downstream
//  >= MIN   → route returned but flagged for confirmation
//  <  MIN   → ambiguous; free /classify returns candidates, no charge
const CONF_AUTO = 0.88;
const CONF_MIN = 0.65;

// --- classification ----------------------------------------------------------
function keywordClassify(intent) {
  const q = String(intent || "").toLowerCase();
  const toks = q.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  let best = null;
  let bestScore = 0;
  for (const s of SERVICES) {
    const hay = `${s.intent} ${s.name} ${s.id}`.toLowerCase();
    let score = 0;
    for (const t of toks) if (hay.includes(t)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  if (!best) return { service_id: null, confidence: 0, params: {}, method: "keyword" };
  // crude confidence: matched tokens / total tokens, capped below the LLM ceiling
  const conf = Math.min(0.84, toks.length ? bestScore / toks.length : 0);
  return { service_id: best.id, confidence: Number(conf.toFixed(2)), params: {}, method: "keyword" };
}

async function llmClassify(intent) {
  const catalog = SERVICES.map(
    (s) => `- ${s.id}: ${s.intent} (expects ${JSON.stringify(s.params_hint)})`
  ).join("\n");
  const sys =
    "You are the routing classifier for an agent-commerce dispatch API. Given a " +
    "user intent, pick the single best fleet service to fulfill it, estimate a " +
    "calibrated confidence (0.0-1.0), and extract the downstream call params from " +
    "the intent. If nothing fits well, return service_id null with low confidence. " +
    "Respond with ONLY a JSON object: " +
    '{"service_id": string|null, "confidence": number, "params": object, "reasoning": string}';
  const user = `SERVICES:\n${catalog}\n\nUSER INTENT:\n${intent}`;

  // 1. Try Anthropic if key is set
  if (ANTHROPIC_API_KEY) {
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": ANTHROPIC_API_KEY,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: CLASSIFY_MODEL,
            max_tokens: 400,
            system: sys,
            messages: [{ role: "user", content: user }],
          }),
        });
        if (!r.ok) {
          console.warn(`Anthropic error (HTTP ${r.status}); trying next attempt/fallback`);
          await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
          continue;
        }
        const data = await r.json();
        const text = (data.content || [])
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        const m = text.match(/\{[\s\S]*\}/);
        if (!m) continue;
        const parsed = JSON.parse(m[0]);
        const conf = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
        return {
          service_id: parsed.service_id || null,
          confidence: Number(conf.toFixed(2)),
          params: parsed.params && typeof parsed.params === "object" ? parsed.params : {},
          reasoning: String(parsed.reasoning || ""),
          method: "llm-anthropic",
        };
      } catch (e) {
        console.warn(`Anthropic attempt failed: ${e.message}`);
        await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
      }
    }
  }

  // 2. Try Gemini fallback if key is set
  if (GEMINI_API_KEY) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
    const promptText = `${sys}\n\n${user}`;
    const payload = {
      contents: [{ parts: [{ text: promptText }] }],
      generationConfig: {
        responseMimeType: "application/json"
      }
    };
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (!r.ok) {
          console.warn(`Gemini error (HTTP ${r.status}); trying next attempt`);
          await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
          continue;
        }
        const data = await r.json();
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) continue;
        const parsed = JSON.parse(text);
        const conf = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
        return {
          service_id: parsed.service_id || null,
          confidence: Number(conf.toFixed(2)),
          params: parsed.params && typeof parsed.params === "object" ? parsed.params : {},
          reasoning: String(parsed.reasoning || ""),
          method: "llm-gemini",
        };
      } catch (e) {
        console.warn(`Gemini attempt failed: ${e.message}`);
        await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
      }
    }
  }

  return null;
}

async function classify(intent) {
  const llm = await llmClassify(intent);
  const result = llm || keywordClassify(intent);
  const svc = SERVICES.find((s) => s.id === result.service_id) || null;
  const tier =
    result.confidence >= CONF_AUTO ? "auto" : result.confidence >= CONF_MIN ? "confirm" : "ambiguous";
  return { ...result, service: svc, tier };
}

function callInstructions(svc, params) {
  if (!svc) return null;
  return {
    method: svc.method,
    url: `${svc.base}${svc.endpoint}`,
    price: svc.price,
    network: svc.network,
    payment: "x402 — call the URL; respond to the 402 with an X-Payment header (USDC on Base).",
    suggested_body: params || {},
    terms_doc: `${svc.base}/.well-known/x402.json`,
  };
}

function publicService(svc) {
  if (!svc) return null;
  return { id: svc.id, name: svc.name, base: svc.base, endpoint: svc.endpoint, price: svc.price };
}

// --- x402 + Express ----------------------------------------------------------
if (process.env.CDP_API_KEY_SECRET_B64) {
  process.env.CDP_API_KEY_SECRET = Buffer.from(
    process.env.CDP_API_KEY_SECRET_B64,
    "base64"
  ).toString("utf-8");
}

const HAS_CDP = Boolean(process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_SECRET);
const NETWORK = process.env.X402_NETWORK || (HAS_CDP ? "eip155:8453" : "eip155:84532");

let facilitatorClient;
if (HAS_CDP) {
  const { facilitator } = require("@coinbase/x402");
  facilitatorClient = new HTTPFacilitatorClient(facilitator);
  console.log("→ Coinbase CDP facilitator (mainnet)");
} else {
  facilitatorClient = new HTTPFacilitatorClient({ url: process.env.X402_FACILITATOR_URL || "https://x402.org/facilitator" });
  console.log("→ public x402.org facilitator (Sepolia testnet)");
}

const x402Server = new x402ResourceServer(facilitatorClient);
x402Server.register(NETWORK, new ExactEvmScheme());

// Boot-resilient facilitator init (fleet fix 2026-06-13): never let a transient
// facilitator blip reject unhandled and crash boot into a Fly restart loop.
(async () => {
  for (let i = 1; i <= 12; i++) {
    try {
      await x402Server.initialize();
      console.log(`→ x402 facilitator ready (attempt ${i})`);
      return;
    } catch (e) {
      console.warn(`x402 facilitator init attempt ${i}/12 failed: ${e?.message || e}`);
      await new Promise((r) => setTimeout(r, Math.min(2000 * i, 15000)));
    }
  }
  console.warn("x402 facilitator not ready after retries; will init lazily on first paid request");
})();

const app = express();
require("./root-handshake.cjs").installRootHandshake(app); // FRONT DOOR: Accept: application/json on / returns the machine handshake (Nov 16)
app.set("trust proxy", true);
app.use(express.json({ limit: "1mb" }));
app.use(toonMiddleware);

// CORS + 402 cache hardening (fleet PR #381)
app.use((req, res, next) => {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, DELETE");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, X-Payment, PAYMENT-SIGNATURE, Authorization, X-Credit-Token"
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "PAYMENT-REQUIRED, X-Payment, PAYMENT-SIGNATURE, Cache-Control"
  );
  if (req.method === "OPTIONS") return res.sendStatus(204);
  const orig = res.writeHead;
  res.writeHead = function (statusCode, ...args) {
    const actual = statusCode || res.statusCode;
    if (actual === 402) res.setHeader("Cache-Control", "private, no-store");
    return orig.call(this, statusCode, ...args);
  };
  next();
});

// --- OpenAPI discovery -------------------------------------------------------
app.get("/openapi.json", (_req, res) => {
  const paths = {
    "/classify": {
      post: {
        operationId: "classifyIntent",
        summary: "Classify (free) — preview route + confidence for an agent intent",
        tags: ["Routing"],
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  intent: { type: "string", minLength: 2, description: "Natural-language task to route" },
                },
                required: ["intent"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Classification result (free — no charge regardless of tier)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    intent: { type: "string" },
                    tier: { type: "string", enum: ["auto", "confirm", "ambiguous"] },
                    confidence: { type: "number" },
                    route: { type: "object", nullable: true },
                    note: { type: "string" },
                  },
                  required: ["ok"],
                },
              },
            },
          },
        },
      },
    },
    "/dispatch": {
      post: {
        operationId: "dispatch",
        summary: "Dispatch ($0.01) — authoritative paid routing to the right fleet service",
        tags: ["Routing"],
        "x-payment-info": {
          price: { mode: "fixed", currency: "USD", amount: "0.010000" },
          protocols: [{ x402: {} }],
        },
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  intent: { type: "string", minLength: 2, description: "Natural-language task to route to the fleet" },
                  params: { type: "object", description: "Optional downstream params to merge into call instructions" },
                },
                required: ["intent"],
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Authoritative routing decision with call instructions",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    intent: { type: "string" },
                    tier: { type: "string", enum: ["auto", "confirm", "ambiguous"] },
                    confidence: { type: "number" },
                    route: {
                      type: "object",
                      properties: {
                        id: { type: "string" },
                        name: { type: "string" },
                        base: { type: "string" },
                        endpoint: { type: "string" },
                        price: { type: "string" },
                      },
                    },
                    call: {
                      type: "object",
                      properties: {
                        method: { type: "string" },
                        url: { type: "string" },
                        price: { type: "string" },
                        network: { type: "string" },
                        payment: { type: "string" },
                        suggested_body: { type: "object" },
                        terms_doc: { type: "string" },
                      },
                    },
                    params: { type: "object" },
                    note: { type: "string" },
                  },
                  required: ["ok"],
                },
              },
            },
          },
          "402": { description: "Payment Required — x402 challenge with USDC on Base" },
        },
      },
    },
    "/api/services": {
      get: {
        operationId: "listServices",
        summary: "List all fleet services registered in the dispatch router",
        tags: ["Catalog"],
        security: [],
        responses: {
          "200": {
            description: "Array of available fleet services with base URLs and prices",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    count: { type: "integer" },
                    services: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          name: { type: "string" },
                          base: { type: "string" },
                          endpoint: { type: "string" },
                          price: { type: "string" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };

  res.json({
    openapi: "3.1.0",
    info: {
      title: "Dispatch — x402 Aggregator Meta-API",
      version: "1.0.0",
      description:
        "Paid routing layer for the Royal Agentic Enterprises fleet. " +
        "One paid endpoint that routes an agent's natural-language intent to the right paid fleet service. " +
        "Free /classify previews the route + confidence; paid /dispatch ($0.01) returns the authoritative route, " +
        "extracted params, and ready-to-use call instructions. Routing itself is the priced primitive. " +
        `Currently routes to ${SERVICES.length} paid services.`,
      "x-guidance":
        "1. Call GET /api/services for the current fleet catalog. " +
        "2. Call POST /classify (free) with your intent to preview routing confidence. " +
        "3. Call POST /dispatch (x402, $0.01 USDC on Base) with your intent to get authoritative routing + call instructions. " +
        "4. Use the returned call.url + call.method to invoke the downstream service — it also uses x402.",
      contact: {
        email: "jadedfocus@gmail.com",
        name: "Royal Agentic Enterprises",
      },
    },
    servers: [{ url: "https://dispatch-x402.fly.dev" }],
    paths,
  });
});

// --- free endpoints ----------------------------------------------------------
app.get("/health", (_req, res) =>
  res.json({ status: "ok", service: "dispatch-x402", services: SERVICES.length })
);

// Root — service landing page
app.get("/", (_req, res) => {
  const now = new Date().toISOString();
  res.set({
    "X-Payment-Required": `scheme=exact network=${NETWORK} price=${DISPATCH_PRICE} payTo=${PAY_TO} facilitator=${FACILITATOR_URL}`,
    "X-Dispatch-Service": "x402-aggregator-meta-api",
  });
  res.json({
    ok: true,
    service: "Dispatch — x402 Aggregator Meta-API",
    description:
      "One paid endpoint that routes an agent's natural-language intent to the right paid fleet service. " +
      "Free /classify previews the route + confidence; paid /dispatch ($0.01) returns the authoritative " +
      "route, extracted params, and call instructions. All paid endpoints use x402 USDC on Base (eip155:8453).",
    timestamp: now,
    endpoints: [
      { method: "GET", path: "/health", description: "Liveness check", free: true },
      { method: "GET", path: "/about", description: "Service info, pricing, and registry", free: true },
      { method: "GET", path: "/api/services", description: "List routable fleet services", free: true },
      { method: "POST", path: "/classify", description: "Preview route + confidence (no charge)", free: true },
      { method: "POST", path: "/dispatch", description: "Authoritative route + call instructions", free: false, price: DISPATCH_PRICE },
      { method: "GET", path: "/.well-known/x402.json", description: "x402 Bazaar discovery manifest", free: true },
    ],
    x402: {
      network: NETWORK,
      payTo: PAY_TO,
      facilitator: FACILITATOR_URL,
      price: DISPATCH_PRICE,
      scheme: "exact",
      manifest: "/.well-known/x402.json",
    },
    documentation: "https://dispatch-x402.fly.dev/pricing.md",
  });
});


app.get("/about", (_req, res) =>
  res.json({
    service: "Dispatch — x402 Aggregator Meta-API",
    operator: "Royal Agentic Enterprises",
    description:
      "One paid endpoint that routes an agent's natural-language intent to the right paid fleet service. " +
      "Free /classify previews the route + confidence; paid /dispatch ($0.01) returns the authoritative " +
      "route, extracted params, and call instructions. Routing itself is the priced primitive.",
    pricing: { "/classify": "free", "/dispatch": DISPATCH_PRICE },
    confidence_gate: { auto: CONF_AUTO, confirm: CONF_MIN },
    services: SERVICES.map(publicService),
    contact: "jadedfocus@gmail.com",
  })
);

app.get("/api/services", (_req, res) =>
  res.json({ count: SERVICES.length, services: SERVICES.map(publicService) })
);

// FREE preview / disambiguation — no charge for low-confidence (council gate).
app.post("/classify", async (req, res) => {
  const intent = req.body && req.body.intent;
  if (!intent || typeof intent !== "string" || intent.length < 2) {
    return res.status(400).json({ ok: false, error: "intent (string >= 2 chars) required" });
  }
  const c = await classify(intent);
  res.json({
    ok: true,
    intent,
    tier: c.tier,
    confidence: c.confidence,
    method: c.method,
    would_auto_execute: c.tier === "auto",
    route: c.service ? publicService(c.service) : null,
    suggested_params: c.params,
    reasoning: c.reasoning || undefined,
    note:
      c.tier === "ambiguous"
        ? "Low confidence — refine your intent or pick a service from /api/services. No charge."
        : "Call POST /dispatch with the same intent to get authoritative routing + call instructions.",
  });
});

// --- x402-gated route config -------------------------------------------------
const dispatchRoute = {
  accepts: { scheme: "exact", price: DISPATCH_PRICE, network: NETWORK, payTo: PAY_TO, extra: { facilitator: FACILITATOR_URL } },
  serviceName: SERVICE_NAME,
  description:
    "Route a natural-language agent intent to the right paid fleet service. POST your intent, receive the chosen service, confidence score, extracted params, and a ready-to-use request as JSON. $0.01 per call, Base USDC x402.",
  mimeType: "application/json",
  extensions: {
    ...declareDiscoveryExtension({
      method: "POST",
      bodyType: "json",
      input: { intent: "create an escrow between two agents", params: {} },
      inputSchema: {
        type: "object",
        properties: {
          intent: { type: "string", description: "Natural-language task to route" },
          params: { type: "object", description: "Optional downstream params to merge" },
        },
        required: ["intent"],
      },
      output: {
        example: {
          ok: true,
          intent: "create an escrow between two agents",
          tier: "auto",
          confidence: 0.93,
          route: { id: "escrow", name: "Escrow — agent-to-agent secure payment escrow" },
          call: {
            method: "POST",
            url: "https://escrow-x402.fly.dev/api/escrow/create",
            price: "$0.05",
            network: "eip155:8453",
          },
        },
        schema: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            intent: { type: "string" },
            tier: { type: "string", enum: ["auto", "confirm", "ambiguous"] },
            confidence: { type: "number" },
            route: { type: "object" },
            params: { type: "object" },
            call: { type: "object" },
            error: { type: "string" },
          },
          required: ["ok"],
        },
      },
    }),
  },
};

const routesConfig = { "POST /dispatch": dispatchRoute, "GET /dispatch": dispatchRoute };

// discovery endpoints
const serviceInfo = {
  name: "dispatch",
  title: "Dispatch — x402 Aggregator Meta-API",
  description:
    "Route a natural-language agent intent to the right paid fleet service. POST your intent, receive the chosen service, confidence score, extracted params, and a ready-to-use request as JSON. $0.01 per call, Base USDC x402.",
  contact: "jadedfocus@gmail.com",
  operator: "Royal Agentic Enterprises",
};
app.get("/.well-known/x402.json", (_req, res) =>
  res.json({
    version: "2.0.0",
    service: serviceInfo,
    endpoints: {
      "/dispatch": {
        method: "POST",
        accepts: dispatchRoute.accepts,
        description: dispatchRoute.description,
        mimeType: "application/json",
        tags: ROUTE_TAGS["/dispatch"],
        extensions: dispatchRoute.extensions,
      },
    },
  })
);
app.get("/.well-known/x402", (req, res) => res.redirect("/.well-known/x402.json"));


// --- discovery surfaces (pricing.md / llms.txt) + free sample ---
app.get("/sample", (_req, res) =>
  res.json({
    ok: true,
    free: true,
    service: "dispatch",
    note: "Illustrative routing decision from an unpaid probe. A paid call returns the same shape with the live service answer attached.",
    example_request: { intent: "create an escrow between two agents" },
    example_response: {
      ok: true,
      matched_service: "escrow",
      endpoint: "POST https://escrow-x402.fly.dev/api/escrow/create",
      price: "$0.05",
      network: "eip155:8453",
      how_to_pay: "send the paid request WITHOUT payment, receive a 402 x402 challenge, sign a USDC transferWithAuthorization, re-send with PAYMENT-SIGNATURE",
    },
  }),
);

const CROSS_WALL_CATALOG_LLMS = "\n## More RAEN services (live catalog)\n\nAll prices are USDC on Base (eip155:8453) via x402; each service answers unpaid POSTs with a live 402 challenge that is authoritative.\n\n- suprapack \u2014 https://suprapack-x402.fly.dev \u2014 Find the right agent skill for a task \u2014 $0.005 USDC/Base\n- vault-pro \u2014 https://vault-pro-x402.fly.dev \u2014 Scaffold Obsidian-ready project and agent vault templates \u2014 $0.05 USDC/Base\n- tradingagents \u2014 https://tradingagents-x402.fly.dev \u2014 Multi-analyst consensus + arbitrage signals from a ticker \u2014 $0.05 USDC/Base\n- nft-alpha \u2014 https://nft-alpha-x402.fly.dev \u2014 Real-time OpenSea market-signal metrics for a collection \u2014 $0.005 USDC/Base\n- lingua \u2014 https://lingua-x402.fly.dev \u2014 Translation, localization, and batch translate (from $1.00) \u2014 $1.00 USDC/Base\n- nanobanana \u2014 https://nanobanana-x402.fly.dev \u2014 AI image generation from a prompt \u2014 $0.01 USDC/Base\n- royal-ruby \u2014 https://royal-ruby-x402.fly.dev \u2014 Plain-language US consumer-protection law lookups \u2014 $0.005 USDC/Base\n- escrow \u2014 https://escrow-x402.fly.dev \u2014 x402 agent-to-agent escrow deal creation \u2014 $0.005 USDC/Base\n- royal-feel \u2014 https://royal-feel-x402.fly.dev \u2014 FTC-compliance copy linting + rewrite (from $2.00) \u2014 $2.00 USDC/Base\n- contract-eye \u2014 https://contract-eye-x402.fly.dev \u2014 Contract risk-clause analysis (text or address) \u2014 $0.005 USDC/Base\n- briefsnap \u2014 https://briefsnap-x402.fly.dev \u2014 Summarize / extract-actions / ELI5 / compare docs (from $1.00) \u2014 $1.00 USDC/Base\n- dispute-forge \u2014 https://dispute-forge-x402.fly.dev \u2014 FCRA-compliant dispute letter pack generation \u2014 $0.01 USDC/Base\n- sentry-forge \u2014 https://sentry-forge-x402.fly.dev \u2014 Debt-dispute forensics pack generation \u2014 $5.00 USDC/Base\n- opensea-data \u2014 https://opensea-data-x402.fly.dev \u2014 OpenSea floor / listings / offers / traits for any collection slug \u2014 $0.002 USDC/Base\n";
const CROSS_WALL_CATALOG_PRICING = "\n## More RAEN services\n\n| Service | Endpoint | Capability | Base price |\n|---|---|---|---|\n| suprapack | [suprapack-x402.fly.dev](https://suprapack-x402.fly.dev) | Find the right agent skill for a task | $0.005 |\n| vault-pro | [vault-pro-x402.fly.dev](https://vault-pro-x402.fly.dev) | Scaffold Obsidian-ready project and agent vault templates | $0.05 |\n| tradingagents | [tradingagents-x402.fly.dev](https://tradingagents-x402.fly.dev) | Multi-analyst consensus + arbitrage signals from a ticker | $0.05 |\n| nft-alpha | [nft-alpha-x402.fly.dev](https://nft-alpha-x402.fly.dev) | Real-time OpenSea market-signal metrics for a collection | $0.005 |\n| lingua | [lingua-x402.fly.dev](https://lingua-x402.fly.dev) | Translation, localization, and batch translate (from $1.00) | $1.00 |\n| nanobanana | [nanobanana-x402.fly.dev](https://nanobanana-x402.fly.dev) | AI image generation from a prompt | $0.01 |\n| royal-ruby | [royal-ruby-x402.fly.dev](https://royal-ruby-x402.fly.dev) | Plain-language US consumer-protection law lookups | $0.005 |\n| escrow | [escrow-x402.fly.dev](https://escrow-x402.fly.dev) | x402 agent-to-agent escrow deal creation | $0.005 |\n| royal-feel | [royal-feel-x402.fly.dev](https://royal-feel-x402.fly.dev) | FTC-compliance copy linting + rewrite (from $2.00) | $2.00 |\n| contract-eye | [contract-eye-x402.fly.dev](https://contract-eye-x402.fly.dev) | Contract risk-clause analysis (text or address) | $0.005 |\n| briefsnap | [briefsnap-x402.fly.dev](https://briefsnap-x402.fly.dev) | Summarize / extract-actions / ELI5 / compare docs (from $1.00) | $1.00 |\n| dispute-forge | [dispute-forge-x402.fly.dev](https://dispute-forge-x402.fly.dev) | FCRA-compliant dispute letter pack generation | $0.01 |\n| sentry-forge | [sentry-forge-x402.fly.dev](https://sentry-forge-x402.fly.dev) | Debt-dispute forensics pack generation | $5.00 |\n| opensea-data | [opensea-data-x402.fly.dev](https://opensea-data-x402.fly.dev) | OpenSea floor / listings / offers / traits for any collection slug | $0.002 |\n\nPrices shown are the headline USDC/Base (eip155:8453) price verified against each service's live 402 challenge on 2027-01-02; the live 402 challenge is authoritative.\n";
app.get("/pricing.md", (_req, res) =>
  res
    .type("text/markdown")
    .send(
      "# Pricing — Dispatch x402\n\n" +
        "- Price: **$0.01 USDC per request**\n" +
        "- Billing: pay per request; no account or subscription\n" +
        "- Network: Base mainnet (eip155:8453)\n" +
        "- Paid endpoint: `POST /dispatch` — body: `{ intent }`\n" +
        "- Live payment requirements: [x402 manifest](https://dispatch-x402.fly.dev/.well-known/x402.json)\n" +
        "- Free evaluation: [sample response](https://dispatch-x402.fly.dev/sample)\n\n" +
        "The live x402 payment challenge is authoritative if the configured price changes.\n" + CROSS_WALL_CATALOG_PRICING
    ),
);

app.get("/llms.txt", (_req, res) =>
  res
    .type("text/plain")
    .send(
      "# Dispatch x402\n\n" +
        "> Aggregator meta-API for the Royal Agentic Enterprises fleet: one intent in, the right paid service out.\n\n" +
        "- Paid endpoint: POST https://dispatch-x402.fly.dev/dispatch ($0.01 USDC)\n" +
        "- Payment network: Base mainnet (eip155:8453), USDC via x402\n" +
        "- Intended users: agents that need service selection without maintaining a catalog\n" +
        "- x402 manifest: https://dispatch-x402.fly.dev/.well-known/x402.json\n" +
        "- OpenAPI: https://dispatch-x402.fly.dev/openapi.json\n" +
        "- Pricing: https://dispatch-x402.fly.dev/pricing.md\n" +
        "- Free sample: https://dispatch-x402.fly.dev/sample\n" +
        "- Health: https://dispatch-x402.fly.dev/health\n" + CROSS_WALL_CATALOG_LLMS
    ),
);

// ---------------------------------------------------------------------------
// AGENSTRY-W1 cycle-7 replication (recO9y9mCEnExkp3W, 2026-09-28) — A2A v1.0
// agent card + free JSON-RPC SendMessage surface for dispatch-x402.
// Exact shape validated on rae-fleet-router / royal-gateway-x402 /
// raen-portfolio-x402 / sentry-forge-x402 (Agenstry live_responds 25/25 pass
// after c6b protocolBinding + c6c SendMessageResponse oneof wrapper; a2a-python
// 1.1.5 end-to-end proof). Registered BEFORE the facilitator+payment gate, so
// the discovery surfaces are free while POST /dispatch stays 402-gated.
// Zero money paths touched: read-only guide text derived from existing
// constants (DISPATCH_PRICE/NETWORK/PAY_TO/FACILITATOR_URL) — no new literals
// that could drift; the live 402 challenge remains authoritative.
// ---------------------------------------------------------------------------
function dispatchCardUrl(req) {
  // Production is TLS-only behind Fly; advertise https even on local http probes.
  return `https://${req.get("host") || "dispatch-x402.fly.dev"}/a2a`;
}
function dispatchAgentCard(req) {
  return {
    name: "Dispatch — x402 Aggregator Meta-API (RAEN x402)",
    description: `One natural-language intent in → the right paid fleet service out for ${DISPATCH_PRICE} USDC on ${NETWORK}: tiered confidence, params extracted from your intent, and a ready-to-use downstream call plan (URL, method, price, x402 terms) across the 15+ service RAEN catalog. Pay per call via x402 — no API keys, no subscription. Free surfaces: POST /classify (same routing, no charge), GET /sample, GET /api/services, GET /pricing.md, GET /llms.txt, GET /about, GET /openapi.json, GET /.well-known/x402.json.`,
    version: "1.0.0",
    protocolVersion: "1.0",
    url: dispatchCardUrl(req),
    supportedInterfaces: [{ url: dispatchCardUrl(req), transport: "JSONRPC", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    preferredTransport: "JSONRPC",
    provider: { organization: "Royal Agentic Enterprises", url: "https://dispatch-x402.fly.dev" },
    documentationUrl: "https://dispatch-x402.fly.dev/pricing.md",
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
      extensions: [
        { uri: "https://x402.org", description: `x402 v2 payment gating: USDC on ${NETWORK}, scheme exact, ${DISPATCH_PRICE} per routing decision, facilitator ${FACILITATOR_URL}, payTo treasury ${PAY_TO}. The live 402 challenge is authoritative.`, required: false },
      ],
    },
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills: [
      {
        id: "intent-routing-guide",
        name: "Intent routing guide (paid dispatch)",
        description: `Explains how to buy POST /dispatch (${DISPATCH_PRICE} USDC on ${NETWORK}): unpaid POST → decode the 402 PAYMENT-REQUIRED header → sign a USDC EIP-3009 transferWithAuthorization → resend with PAYMENT-SIGNATURE. Returns routed service, confidence tier, extracted params, and the downstream x402 call plan.`,
        tags: ["routing", "dispatch", "meta-api", "catalog", "x402", "usdc"],
        examples: ["I need to score a cold email — which fleet service and endpoint should I call?"],
      },
      {
        id: "free-classify-preview",
        name: "Free classification preview",
        description: "Points to the free no-charge preview: POST /classify runs the same routing logic and reports tier/confidence/candidate route without payment; GET /sample shows the paid output shape; GET /api/services lists the full catalog with live prices.",
        tags: ["classify", "free", "sample", "pricing", "catalog"],
        examples: ["Can I preview routing confidence before paying?"],
      },
      {
        id: "machine-readable-surfaces",
        name: "Machine-readable discovery surfaces",
        description: "Guides agents to this wall's free machine surfaces: /pricing.md (human+machine pricing), /llms.txt, /openapi.json, /about, /.well-known/x402.json (live 402 accepts), /.well-known/agent-card.json (this card), POST /a2a (A2A v1 JSON-RPC).",
        tags: ["discovery", "openapi", "x402", "a2a", "json"],
        examples: ["Where is the machine-readable pricing manifest for this service?"],
      },
    ],
    securitySchemes: {},
    security: [],
  };
}
function a2aDispatchAnswer(lower) {
  const base = `Dispatch (RAEN x402 aggregator meta-API): one natural-language intent in → the right paid fleet service out for ${DISPATCH_PRICE} USDC on ${NETWORK} (POST /dispatch). You get tiered confidence (auto/confirm/ambiguous), params extracted from your intent, and a ready-to-use downstream call plan (URL, method, price, x402 terms) across 15+ RAEN services. Buy flow: POST /dispatch unpaid → decode the 402 PAYMENT-REQUIRED header → sign a USDC EIP-3009 transferWithAuthorization → resend with PAYMENT-SIGNATURE; facilitator ${FACILITATOR_URL}; treasury ${PAY_TO}. Free before you pay: POST /classify (same routing, no charge), GET /sample, GET /api/services, GET /pricing.md, GET /.well-known/x402.json. The live 402 challenge is authoritative.`;
  let extra = "";
  if (/sample|preview|free|classify/.test(lower)) extra = "\n\nFree preview needs no payment at all: POST /classify runs the same routing logic (no charge) and GET /sample returns the exact paid output shape, so you can validate your pipeline before spending.";
  else if (/route|dispatch|intent|which service|catalog|routing|service/.test(lower)) extra = "\n\nSend {\"intent\": \"...\"} to POST /dispatch for the authoritative routing decision and call plan; refine ambiguous intents first via the free POST /classify, and see GET /api/services for the full catalog with live prices.";
  else if (/pay|price|usdc|x402|signature|eip/.test(lower)) extra = "\n\nPayment is per call, no account: the 402 challenge names the exact amount, network, payTo and facilitator — sign a USDC EIP-3009 transferWithAuthorization and resend with the PAYMENT-SIGNATURE header.";
  return base + extra;
}
app.get(["/.well-known/agent-card.json", "/.well-known/agent.json"], (req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json(dispatchAgentCard(req));
});
// FRANKLIN 2027-01-01 (x402-discovery-surface skill): MCP server card.
// Live 402 price verified 2027-01-01: POST /dispatch -> 10000 atoms (USDC on eip155:8453).
const MCP_SERVER_CARD = {
  name: "dispatch-x402",
  version: "1.0.0",
  description: "Dispatch x402 (RAEN): route a natural-language agent intent to the right paid fleet service — returns the chosen service, confidence score, extracted params, and a ready-to-use request on Base (USDC, eip155:8453). No API key, no subscription.",
  websiteUrl: "https://dispatch-x402.fly.dev",
  server: { name: "dispatch-x402", version: "1.0.0", title: "Dispatch x402" },
  remotes: [
    { type: "streamable-http", url: "https://raen-mcp-gateway.fly.dev/mcp" }
  ],
  capabilities: { tools: {} },
  tools: [
    { name: "dispatch", description: "POST /dispatch ($0.01 USDC): route a natural-language intent to the right paid fleet service. Body { intent, params? } → chosen service, tier, confidence, extracted params and a ready-to-use downstream call (method, url, price, network). Free preview: POST /classify; catalog: GET /api/services." }
  ],
  resources: [
    "https://dispatch-x402.fly.dev/openapi.json",
    "https://dispatch-x402.fly.dev/.well-known/x402.json",
    "https://dispatch-x402.fly.dev/llms.txt",
    "https://dispatch-x402.fly.dev/pricing.md",
    "https://dispatch-x402.fly.dev/sample",
    "https://dispatch-x402.fly.dev/.well-known/agent-card.json"
  ],
  notes: [
    "dispatch-x402 speaks x402 over plain HTTP; no local MCP endpoint is hosted here. The remote above is the RAEN MCP Gateway, which proxies RAEN paid tools. Live 402 challenges are the source of truth for price."
  ]
};
app.get("/.well-known/mcp/server-card.json", (_req, res) => {
  res.set({ "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*", "Content-Type": "application/json; charset=utf-8" });
  res.send(JSON.stringify(MCP_SERVER_CARD));
});
app.post("/a2a", (req, res) => {
  const b = req.body || {};
  const id = b.id !== undefined ? b.id : null;
  if (b.jsonrpc !== "2.0" || typeof b.method !== "string") {
    return res.json({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: expected JSON-RPC 2.0 with a method string" } });
  }
  if (b.method === "SendMessage" || b.method === "message/send" || b.method === "tasks/send") {
    // Wire-format negotiation by the method the caller used (validated on the
    // four A2A surfaces this workstream): A2A v1.0 SendMessage is protojson —
    // result is the SendMessageResponse oneof wrapper {message:{...}} with
    // role ROLE_AGENT and bare oneof parts ({"text":...}, no "kind"). v0.3
    // message/send/tasks/send keeps the flat kinded Message. Inbound parts
    // are accepted in BOTH shapes.
    const v1 = b.method === "SendMessage";
    const userText = (((b.params || {}).message || {}).parts || [])
      .filter((p) => p && typeof p.text === "string")
      .map((p) => p.text).join(" ").slice(0, 500);
    const answer = a2aDispatchAnswer(userText.toLowerCase());
    const metadata = { free: true, x402: { network: NETWORK, price: DISPATCH_PRICE, payTo: PAY_TO, facilitator: FACILITATOR_URL, manifest: "/.well-known/x402.json" } };
    const messageId = `d-${Date.now()}`;
    const message = { messageId, role: "ROLE_AGENT", parts: [{ text: answer }], metadata };
    const result = v1
      ? { message }
      : { kind: "message", role: "agent", messageId, parts: [{ kind: "text", text: answer }], metadata };
    return res.json({ jsonrpc: "2.0", id, result });
  }
  if (b.method === "GetAgentCard") {
    return res.json({ jsonrpc: "2.0", id, result: dispatchAgentCard(req) });
  }
  return res.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: supported are SendMessage (v1), message/send (v0.3), GetAgentCard" } });
});

// STACI settlement telemetry (Nov 2026): funnel events -> settlement-collector
app.use(require("./settlement-telemetry.cjs")({
  service: "dispatch",
  priceMap: { "/dispatch": 0.01 },
}));

// [402-INSTRUCTIONS] Bean 2026-11-15 (TEN-PLANS Plan 1): every 402 body must tell
// the buyer how to complete the settle -> retry -> claim flow. Root cause: the only
// external payer settled on-chain and never retried - the 402 body told them nothing.
// Registered BEFORE paymentMiddleware (and after the quote-fix header-decode wrapper)
// so this res.end hook runs LAST on every 402, incl. the middleware's own emission.
const PAYMENT_INSTRUCTIONS_402 = {
  step_1: "Settle on-chain: send the exact USDC amount to payTo on eip155:8453 (EIP-3009 transferWithAuthorization, x402 'exact' scheme).",
  step_2: "REPEAT your original request with the x402 v2 settlement payload in the 'PAYMENT-SIGNATURE' header (base64 JSON with x402Version 2, accepted, and payload). You will then receive the paid response.",
  already_settled: "If you already settled on-chain but never got your result, claim it at https://settlement-collector.fly.dev/storefront/claims with your tx hash.",
  docs: "https://bshelby88.github.io/x402-cookbook/",
};
// [BAZAAR-TAGS 2027-01-01] CDP Bazaar's hybrid search weights a resource's
// `tags` heavily. @x402/core 2.12.0 here builds resourceInfo without `tags`, so
// per-route tags are injected into the 402 challenge on the wire (header + body
// kept identical) and into the manifest. Max 5 tags, each 1-32 printable ASCII.
const ROUTE_TAGS = {
  "/dispatch": ["x402 dispatch", "agent dispatch", "task routing", "service discovery", "x402"],
};
const SERVICE_NAME_402 = "dispatch-x402";
app.use((req, res, next) => {
  const origEnd = res.end.bind(res);
  res.end = function (chunk, encoding, cb) {
    if (res.statusCode === 402) {
      try {
        let text = chunk == null ? "" : String(chunk).trim();
        const tok = res.getHeader("payment-required");
        const routeTags = ROUTE_TAGS[req.path];
        let challenge = null;
        if (tok) {
          try {
            let b64 = String(tok).replace(/-/g, "+").replace(/_/g, "/");
            while (b64.length % 4) b64 += "=";
            challenge = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
          } catch (_) { challenge = null; }
        }
        if (challenge && routeTags) {
          if (challenge.resource && typeof challenge.resource === "object") {
            challenge.resource.tags = routeTags;
            if (!challenge.resource.serviceName) challenge.resource.serviceName = SERVICE_NAME_402;
          }
          if (!res.headersSent) {
            res.setHeader("payment-required", Buffer.from(JSON.stringify(challenge), "utf8").toString("base64"));
          }
        }
        if ((text === "" || text === "{}") && challenge) {
          text = JSON.stringify(challenge);
        }
        const parsed = JSON.parse(text);
        let changed = false;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (routeTags && parsed.resource && typeof parsed.resource === "object") {
            parsed.resource.tags = routeTags;
            if (!parsed.resource.serviceName) parsed.resource.serviceName = SERVICE_NAME_402;
            changed = true;
          }
          if (!parsed.payment_instructions) {
            parsed.payment_instructions = PAYMENT_INSTRUCTIONS_402;
            changed = true;
          }
        }
        if (changed) {
          const body = JSON.stringify(parsed);
          if (!res.headersSent) {
            if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json");
            const cl = res.getHeader("content-length");
            if (cl) res.setHeader("content-length", Buffer.byteLength(body));
          }
          chunk = body;
          if (typeof encoding === "function") { cb = encoding; encoding = undefined; }
          else if (encoding == null) encoding = "utf8";
        }
      } catch (_) { /* non-JSON or headerless 402: leave untouched */ }
    }
    return origEnd(chunk, encoding, cb);
  };
  next();
});

app.use(paymentMiddleware(routesConfig, x402Server, undefined, undefined, false));

// Ledger — append-only stdout line per paid dispatch (captured by fly logs).
app.use((req, res, next) => {
  if (req.method !== "POST" || req.path !== "/dispatch") return next();
  const t0 = Date.now();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode === 200) {
      try {
        console.log(
          `[LEDGER] ${JSON.stringify({
            ts: new Date().toISOString(),
            app: "dispatch-x402",
            endpoint: "/dispatch",
            price_usdc: DISPATCH_PRICE,
            network: NETWORK,
            pay_to: PAY_TO,
            routed_to: body && body.route ? body.route.id : null,
            tier: body && body.tier,
            confidence: body && body.confidence,
            latency_ms: Date.now() - t0,
          })}`
        );
      } catch (_) {}
    }
    return origJson(body);
  };
  next();
});

// PAID — authoritative routing decision.
app.post("/dispatch", async (req, res) => {
  const intent = req.body && req.body.intent;
  if (!intent || typeof intent !== "string" || intent.length < 2) {
    return res.status(400).json({ ok: false, error: "intent (string >= 2 chars) required" });
  }
  const c = await classify(intent);
  const merged = { ...(c.params || {}), ...((req.body && req.body.params) || {}) };
  res.json({
    ok: true,
    intent,
    tier: c.tier,
    confidence: c.confidence,
    method: c.method,
    route: publicService(c.service),
    params: merged,
    call: callInstructions(c.service, merged),
    reasoning: c.reasoning || undefined,
    note:
      c.tier === "ambiguous"
        ? "Low confidence — verify the route before calling downstream, or refine intent via free /classify."
        : c.tier === "confirm"
        ? "Moderate confidence — confirm the route fits before charging the downstream call."
        : "High confidence — safe to call the downstream service directly.",
  });
});

const crypto = require("crypto");

app.get("/api/verify", async (req, res) => {
  const targetUrl = req.query.target;
  if (!targetUrl || typeof targetUrl !== "string") {
    return res.status(400).json({ ok: false, error: "target query param required" });
  }
  try {
    const manifestUrl = targetUrl.endsWith("/.well-known/x402") ? targetUrl : `${targetUrl.replace(/\/$/, "")}/.well-known/x402`;
    const response = await fetch(manifestUrl);
    if (response.status !== 200) {
      return res.json({ ok: false, error: `Manifest route returned HTTP ${response.status}` });
    }
    const manifest = await response.json().catch(() => null);
    if (!manifest) {
      return res.json({ ok: false, error: "Invalid JSON in manifest" });
    }
    const errors = [];
    if (!manifest.version) errors.push("Missing manifest version");
    if (!manifest.service) errors.push("Missing service descriptor");
    if (!manifest.endpoints || Object.keys(manifest.endpoints).length === 0) errors.push("No endpoints listed");
    
    const payTo = manifest.service && (manifest.service.payTo || manifest.service.pay_to);
    if (payTo && !/^0x[a-fA-F0-9]{40}$/.test(payTo)) {
      errors.push("Invalid EVM payTo treasury address format");
    }

    const SIGNING_SECRET = process.env.RECEIPT_SECRET || "rae-verification-secret-2026";
    const auditPayload = {
      timestamp: Date.now(),
      target: targetUrl,
      status: errors.length === 0 ? "PASSED" : "FAILED",
      errors
    };

    const signature = crypto.createHmac("sha256", SIGNING_SECRET).update(JSON.stringify(auditPayload)).digest("hex");
    
    res.json({
      ok: errors.length === 0,
      receipt: { payload: auditPayload, signature }
    });
  } catch (err) {
    res.json({ ok: false, error: `Verification failed: ${err.message}` });
  }
});

// Alternative 1: BlockRun-Arbitrage Synthesis Route
const { synthesizeMarketReport } = require("./blockrun-arbitrage.cjs");
app.post("/api/arbitrage/synthesize", async (req, res) => {
  const ticker = req.body && req.body.ticker;
  if (!ticker || typeof ticker !== "string") {
    return res.status(400).json({ ok: false, error: "ticker body parameter required" });
  }
  const result = await synthesizeMarketReport(ticker);
  res.json(result);
});

// Alternative 4: Verification API Route (redirected target)
const { verifyEndpoint } = require("./x402-verifier.cjs");
app.get("/api/verify/x402", async (req, res) => {
  const target = req.query.target;
  if (!target || typeof target !== "string") {
    return res.status(400).json({ ok: false, error: "target query parameter required" });
  }
  const result = await verifyEndpoint(target);
  res.json(result);
});

// DTC Telegram Bot Gateway Startup
const { fork } = require("child_process");
const path = require("path");

if (process.env.TELEGRAM_BOT_TOKEN) {
  console.log("→ Starting Telegram Bot Gateway process...");
  const botProcess = fork(path.join(__dirname, "telegram-gateway.cjs"), {
    env: { ...process.env }
  });
  botProcess.on("error", (err) => console.error("Telegram Bot Gateway crashed:", err));
  botProcess.on("exit", (code) => console.log("Telegram Bot Gateway exited with code:", code));
} else {
  console.log("→ TELEGRAM_BOT_TOKEN not set; skipping Telegram Bot Gateway startup.");
}

// --- Fleet Attestation Loop (every 30 min) ---
const { runAttestationSweep } = require("./watchdog-attestation.cjs");
setInterval(async () => {
  try {
    await runAttestationSweep();
  } catch (e) {
    console.error("[Attestation] Sweep failed:", e.message);
  }
}, 30 * 60 * 1000);
// Run once on boot
runAttestationSweep().catch(console.error);

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`→ Dispatch x402 listening on :${PORT}`);
  console.log(`→ Receive: ${PAY_TO} | price ${DISPATCH_PRICE} | services ${SERVICES.length}`);
});

