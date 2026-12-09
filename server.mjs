// Máy chủ cho Xưởng Agent khi chạy ngoài claude.ai (ví dụ trên Render).
// - Phục vụ Index.html, chèn thêm /shim.js để trang dùng được claude.use("sample").
// - POST /api/sample: gọi Claude API (stream) và trả về từng dòng NDJSON.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 10000;

// Mức mô hình trong trang -> model. Có thể đổi bằng biến môi trường.
const MODELS = {
  quick: process.env.MODEL_QUICK || "claude-haiku-5-5",
  default: process.env.MODEL_DEFAULT || "claude-sonnet-5-5",
  complex: process.env.MODEL_COMPLEX || "claude-opus-5-5",
};
// Model có hỗ trợ fallback phía server khi bị từ chối vì chính sách an toàn.
const FALLBACK_OK = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5", "claude-fable-5-2", "claude-fable-5-1"]);

// Giới hạn đơn giản để tránh bị lạm dụng API key.
const MAX_BODY = 200 * 1024;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = Number(process.env.RATE_MAX) || 40;
const hits = new Map();

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

const html = fs.readFileSync(path.join(here, "Index.html"), "utf8")
  .replace("<script>\n(function(){", '<script src="/shim.js"></script>\n<script>\n(function(){');
const shim = fs.readFileSync(path.join(here, "shim.js"), "utf8");

function limited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_MAX;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("too_large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function validMessages(m) {
  return Array.isArray(m) && m.length > 0 && m.length <= 100 &&
    m.every((x) => x && (x.role === "user" || x.role === "assistant") && typeof x.content === "string" && x.content.length > 0) &&
    m[m.length - 1].role === "user";
}

async function handleSample(req, res) {
  const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (!client) return send(503, { code: "not_configured", message: "Máy chủ chưa có ANTHROPIC_API_KEY." });
  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress;
  if (limited(ip)) return send(429, { code: "rate_limited", message: "Quá nhiều yêu cầu, hãy đợi một lát." });

  let body;
  try { body = JSON.parse(await readBody(req)); } catch (e) { return send(e.status || 400, { code: "bad_request", message: "Yêu cầu không hợp lệ." }); }
  if (!validMessages(body.messages)) return send(400, { code: "bad_request", message: "Danh sách tin nhắn không hợp lệ." });

  const model = MODELS[body.modelTier] || MODELS.default;
  const params = {
    model,
    max_tokens: 16000,
    messages: body.messages,
    output_config: { effort: body.modelTier === "complex" ? "high" : "low" },
  };
  if (FALLBACK_OK.has(model)) {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }

  res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
  const ctl = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
  try {
    const stream = client.beta.messages.stream(params, { signal: ctl.signal });
    for await (const ev of stream) {
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
        res.write(JSON.stringify({ d: ev.delta.text }) + "\n");
      }
    }
    const msg = await stream.finalMessage();
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    if (msg.stop_reason === "refusal") {
      res.write(JSON.stringify({ error: { code: "refused", message: "Claude từ chối yêu cầu này." } }) + "\n");
    } else {
      res.write(JSON.stringify({ done: true, text, truncated: msg.stop_reason === "max_tokens" }) + "\n");
    }
  } catch (e) {
    if (!ctl.signal.aborted) {
      console.error("sample error:", e?.status, e?.message);
      const code = e instanceof Anthropic.RateLimitError ? "rate_limited"
        : e instanceof Anthropic.AuthenticationError ? "not_configured"
        : "api_error";
      res.write(JSON.stringify({ error: { code, message: code === "rate_limited" ? "Claude API đang quá tải, thử lại sau." : "Lỗi khi gọi Claude API." } }) + "\n");
    }
  }
  res.end();
}

// Mật khẩu vào trang (HTTP Basic Auth). Đặt APP_PASSWORD trên Render; tên đăng nhập nhập gì cũng được.
const APP_PASSWORD = process.env.APP_PASSWORD || "";
if (!APP_PASSWORD) console.warn("Cảnh báo: chưa đặt APP_PASSWORD, ai có link cũng vào được trang.");

function authorized(req) {
  if (!APP_PASSWORD) return true;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!m) return false;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const pass = decoded.slice(decoded.indexOf(":") + 1);
  const a = crypto.createHash("sha256").update(pass).digest();
  const b = crypto.createHash("sha256").update(APP_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/healthz" && !authorized(req)) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="Xuong Agent", charset="UTF-8"', "content-type": "text/plain; charset=utf-8" });
    return res.end("Cần mật khẩu để vào trang.");
  }
  try {
    if (req.method === "POST" && url.pathname === "/api/sample") return await handleSample(req, res);
    if (req.method === "GET" && url.pathname === "/shim.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      return res.end(shim);
    }
    if (req.method === "GET" && url.pathname === "/healthz") { res.writeHead(200); return res.end("ok"); }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    res.writeHead(404); res.end("Not found");
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(PORT, () => console.log(`Xưởng Agent chạy ở cổng ${PORT}`));
