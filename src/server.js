// OpenAI-compatible gateway in front of the api.prayas.click/chat models.
//
//   GET  /v1/models
//   POST /v1/chat/completions   (stream and non-stream)
//   GET  /healthz
//
// Auth to this gateway: Authorization: Bearer $API_KEY (skip check if unset).
// Auth to upstream:     PRAYAS_EMAIL / PRAYAS_PASSWORD (Firebase account used
//                       to sign in at the /chat playground).

import { createServer } from "node:http";
import { FirebaseAuth, PrayasChat, PrayasError } from "./prayas-client.js";

const PORT = Number(process.env.PORT) || 8787;
const API_KEY = process.env.API_KEY || "";
const DEFAULT_MODEL_ID = "default"; // maps to the playground's "Gemma 4"
const EXTRA_MODELS = (process.env.PRAYAS_MODELS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const auth = new FirebaseAuth({
  email: process.env.PRAYAS_EMAIL,
  password: process.env.PRAYAS_PASSWORD,
  storePath: process.env.AUTH_STORE || null,
});
const chat = new PrayasChat(auth);

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function openAiError(res, status, message, type = "invalid_request_error", code = null) {
  sendJson(res, status, { error: { message, type, code, param: null } });
}

function checkAuth(req, res) {
  if (!API_KEY) return true;
  const header = req.headers.authorization || "";
  if (header !== `Bearer ${API_KEY}`) {
    openAiError(res, 401, "Invalid or missing API key", "authentication_error");
    return false;
  }
  return true;
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new PrayasError("Request body too large", { status: 413, code: "too_large" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Flatten OpenAI-style multimodal content into the plain string upstream expects. */
function normalizeContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
  }
  return String(content ?? "");
}

/** OpenAI model list: default endpoint + every chatEndpoints entry. */
async function getModels() {
  const models = [
    {
      id: DEFAULT_MODEL_ID,
      object: "model",
      owned_by: "prayas-chat",
      name: "Default (Gemma 4)",
    },
  ];
  try {
    for (const ep of await chat.listEndpoints()) {
      models.push({
        id: ep.id,
        object: "model",
        owned_by: "prayas-chat",
        name: ep.name,
        model: ep.model,
        model_label: ep.modelLabel,
        web_search: ep.webSearch,
      });
    }
  } catch {
    /* endpoint discovery is best-effort; default stays available */
  }
  for (const id of EXTRA_MODELS) {
    if (!models.some((m) => m.id === id)) {
      models.push({ id, object: "model", owned_by: "prayas-chat" });
    }
  }
  return models;
}

function parseMessages(body) {
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages || messages.length === 0) {
    throw new PrayasError("messages must be a non-empty array", { code: "bad_request" });
  }
  return messages.map((m, i) => {
    if (!m || typeof m !== "object") {
      throw new PrayasError(`messages[${i}] must be an object`, { code: "bad_request" });
    }
    const role = m.role || "user";
    if (!["system", "user", "assistant"].includes(role)) {
      throw new PrayasError(`messages[${i}].role "${role}" is not supported`, {
        code: "bad_request",
      });
    }
    return { role, content: normalizeContent(m.content) };
  });
}

function makeChunk(id, created, model, delta, finishReason) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

async function handleChatCompletions(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req)) || "{}");
  } catch {
    return openAiError(res, 400, "Request body is not valid JSON");
  }

  let messages;
  try {
    messages = parseMessages(body);
  } catch (err) {
    return openAiError(res, 400, err.message);
  }

  const modelId = typeof body.model === "string" && body.model ? body.model : DEFAULT_MODEL_ID;
  let endpointId;
  try {
    endpointId = await chat.resolveEndpointId(modelId);
  } catch (err) {
    endpointId = modelId === DEFAULT_MODEL_ID ? null : modelId;
  }
  const wantsStream = Boolean(body.stream);
  const id = "chatcmpl-" + crypto.randomUUID();
  const created = Math.floor(Date.now() / 1000);

  if (wantsStream) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    try {
      for await (const event of chat.chat({ endpointId, messages, stream: true })) {
        if (event.type === "delta" && (event.content || event.reasoning)) {
          const delta = {};
          if (event.reasoning) delta.reasoning_content = event.reasoning;
          if (event.content) delta.content = event.content;
          res.write(`data: ${JSON.stringify(makeChunk(id, created, modelId, delta, null))}\n\n`);
        } else if (event.type === "done") {
          res.write(
            `data: ${JSON.stringify(makeChunk(id, created, modelId, {}, "stop"))}\n\n`
          );
          res.write("data: [DONE]\n\n");
        } else if (event.type === "error") {
          res.write(
            `data: ${JSON.stringify(
              makeChunk(id, created, modelId, { content: `\n\n[error] ${event.message}` }, null)
            )}\n\n`
          );
          res.write(
            `data: ${JSON.stringify(makeChunk(id, created, modelId, {}, "stop"))}\n\n`
          );
          res.write("data: [DONE]\n\n");
        }
      }
    } catch (err) {
      const message = err instanceof PrayasError ? err.message : "Upstream failure";
      if (!res.headersSent) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
      }
      res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`);
      res.write("data: [DONE]\n\n");
    }
    res.end();
    return;
  }

  // Non-streaming.
  let content = "";
  let reasoning = "";
  let doneData = null;
  let errorMessage = null;
  try {
    for await (const event of chat.chat({ endpointId, messages, stream: true })) {
      if (event.type === "delta") {
        if (event.reasoning) reasoning += event.reasoning;
        if (event.content) content += event.content;
      } else if (event.type === "done") {
        doneData = event.data;
      } else if (event.type === "error") {
        errorMessage = event.message;
      }
    }
  } catch (err) {
    if (err instanceof PrayasError) {
      const status =
        err.code === "auth_failed" || err.code === "config"
          ? 502
          : err.code === "timeout"
            ? 504
            : err.status || 502;
      return openAiError(res, status, err.message, "upstream_error", err.code);
    }
    return openAiError(res, 500, err.message, "internal_error");
  }

  if (errorMessage && !content) {
    return openAiError(res, 502, errorMessage, "upstream_error");
  }

  // Prefer the upstream done payload if it carries a complete message.
  let finalContent = content;
  let usage = undefined;
  const doneMessage = doneData?.choices?.[0]?.message;
  if (doneMessage && typeof doneMessage.content === "string") finalContent = doneMessage.content;
  const usageSrc = doneData?.usage || doneData?.tokenQuota;
  if (usageSrc && typeof usageSrc === "object") {
    usage = {
      prompt_tokens: Number(usageSrc.prompt_tokens ?? usageSrc.promptTokens ?? 0),
      completion_tokens: Number(usageSrc.completion_tokens ?? usageSrc.completionTokens ?? 0),
      total_tokens: Number(usageSrc.total_tokens ?? usageSrc.totalTokens ?? 0),
    };
  }

  const message = { role: "assistant", content: finalContent || "" };
  if (reasoning) message.reasoning_content = reasoning;

  sendJson(res, 200, {
    id,
    object: "chat.completion",
    created,
    model: modelId,
    choices: [{ index: 0, message, finish_reason: "stop" }],
    ...(usage ? { usage } : {}),
  });
}

const server = createServer(async (req, res) => {
  const path = (req.url || "/").split("?")[0];
  try {
    if (req.method === "GET" && path === "/healthz") {
      return sendJson(res, 200, {
        ok: true,
        hasCredentials: Boolean(process.env.PRAYAS_EMAIL && process.env.PRAYAS_PASSWORD),
        session: Boolean(chat.sessionToken),
      });
    }

    if (!checkAuth(req, res)) return;

    if (req.method === "GET" && path === "/v1/models") {
      try {
        const models = await getModels();
        return sendJson(res, 200, { object: "list", data: models });
      } catch (err) {
        return openAiError(res, 502, err.message, "upstream_error", err.code || null);
      }
    }

    if (req.method === "POST" && path === "/v1/chat/completions") {
      return await handleChatCompletions(req, res);
    }

    return openAiError(res, 404, `No route for ${req.method} ${path}`);
  } catch (err) {
    if (err instanceof PrayasError) {
      return openAiError(res, err.status || 502, err.message, "upstream_error", err.code);
    }
    if (!res.headersSent) {
      return openAiError(res, 500, err.message || "Internal error", "internal_error");
    }
    res.end();
  }
});

server.listen(PORT, () => {
  console.log(`prayas-api gateway listening on :${PORT}`);
  console.log(
    `upstream credentials: ${process.env.PRAYAS_EMAIL ? "configured" : "MISSING (set PRAYAS_EMAIL / PRAYAS_PASSWORD)"}`
  );
});
