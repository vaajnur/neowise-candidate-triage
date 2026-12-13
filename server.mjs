import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

const MAX_BODY_BYTES = 64 * 1024;
const MODEL_TIMEOUT_MS = 300;
const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);

function json(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function parseRequest(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  return isNonEmptyString(payload.text) ? payload.text : null;
}

async function callModel(text) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
  try {
    // The mock honours `signal`, but the race also caps providers that ignore it.
    return await Promise.race([
      classify(text, { signal: controller.signal }),
      new Promise((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(new DOMException("model timed out", "AbortError")),
          { once: true },
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function parseModelOutput(raw) {
  if (typeof raw !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  if (!ALLOWED_TOPICS.has(parsed.topic)) return null;
  if (!isNonEmptyString(parsed.draft)) return null;
  return { topic: parsed.topic, draft: parsed.draft };
}

async function handleTriage(request, response) {
  let text;
  try {
    text = parseRequest(await readBody(request));
  } catch {
    text = null;
  }
  if (text === null) {
    return json(response, 400, { status: "invalid_input" });
  }

  let result = null;
  try {
    result = parseModelOutput(await callModel(text));
  } catch {
    // Timeout, provider error or an aborted request: a human must take over.
    result = null;
  }

  if (result === null) {
    return json(response, 200, {
      status: "manual_review",
      topic: null,
      draft: null,
    });
  }
  return json(response, 200, { status: "ready", ...result });
}

export function createTriageServer() {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response);
    } catch {
      if (!response.headersSent) {
        json(response, 500, { status: "server_error" });
      } else {
        response.end();
      }
    }
  });
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const server = createTriageServer();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, "127.0.0.1", () => {
    console.log(`Triage UI: http://127.0.0.1:${port}`);
  });
}
