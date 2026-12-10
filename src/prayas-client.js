// Headless client for the api.prayas.click/web-chat backend.
//
// Protocol (reverse-engineered from the official web bundle):
//   1. Firebase Auth (email/password) -> ID token (identitytoolkit REST).
//   2. POST /api/chat-session  (Bearer ID token)      -> { token: <session> }
//   3. POST /api/proxy-chat    (X-Prayas-Session)     -> SSE or JSON reply
//   - Session rotates via the X-Prayas-Next-Session response header.
//   - 401 code RELOGIN_REQUIRED    -> Firebase re-login needed.
//   - 401 code CHAT_SESSION_EXPIRED-> new chat-session needed.

const BASE_URL = process.env.PRAYAS_BASE_URL || "https://api.prayas.click";
const FIREBASE_PROJECT_ID =
  process.env.FIREBASE_PROJECT_ID || "studio-5430581561-8677c";
const FIRESTORE_DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID ||
  "ai-studio-prayascode-af04c9e7-2f8d-4dd8-ac81-4d45fdbb7b27";
// Browser-identical headers: the upstream auto-blocks accounts whose
// requests look like automation (it fingerprints User-Agent and friends).
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const WEB_CLIENT_HEADERS = {
  "X-Prayas-Client": "web-chat-v1",
  "X-Requested-With": "PrayasChat",
  "User-Agent": BROWSER_UA,
  Accept: "*/*",
  "Accept-Language": "en-US,en;q=0.9",
  Origin: BASE_URL,
  Referer: `${BASE_URL}/chat`,
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
};

let firebaseKeyCache = process.env.FIREBASE_API_KEY || null;

/** Extract the public Firebase web API key from the site's own JS bundle. */
async function getFirebaseKey() {
  if (firebaseKeyCache) return firebaseKeyCache;
  const html = await fetch(`${BASE_URL}/chat`).then((r) => r.text());
  const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  if (!asset) throw new PrayasError("Could not locate site JS bundle", { code: "config" });
  const js = await fetch(`${BASE_URL}${asset}`).then((r) => r.text());
  const key = js.match(/"(AIza[A-Za-z0-9_-]{30,})"/)?.[1];
  if (!key) {
    throw new PrayasError(
      "Could not read the public Firebase web key from the bundle; set FIREBASE_API_KEY",
      { code: "config" }
    );
  }
  firebaseKeyCache = key;
  return key;
}

class PrayasError extends Error {
  constructor(message, { status = 0, code = "prayas_error", upstream = null } = {}) {
    super(message);
    this.name = "PrayasError";
    this.status = status;
    this.code = code;
    this.upstream = upstream;
  }
}
export { PrayasError };

async function fetchJson(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    if (!res.ok && !json) {
      throw new PrayasError(`HTTP ${res.status} from ${url}`, { status: res.status });
    }
    return { res, json, text };
  } catch (err) {
    if (err instanceof PrayasError) throw err;
    if (err.name === "AbortError") {
      throw new PrayasError(`Upstream request timed out after ${timeoutMs}ms`, { code: "timeout" });
    }
    throw new PrayasError(`Upstream request failed: ${err.message}`, { code: "network_error" });
  } finally {
    clearTimeout(timer);
  }
}

/** Firebase account auth. Holds ID + refresh tokens, auto-renews. */
export class FirebaseAuth {
  constructor({ email, password, storePath = null }) {
    if (!email !== !password) {
      throw new PrayasError("Set both PRAYAS_EMAIL and PRAYAS_PASSWORD", { code: "config" });
    }
    this.email = email || null;
    this.password = password || null;
    this.storePath = storePath;
    this.idToken = null;
    this.refreshToken = null;
    this.expiresAt = 0;
  }

  async loadStoredRefreshToken() {
    if (!this.storePath || this.refreshToken) return;
    try {
      const { readFileSync } = await import("node:fs");
      const stored = JSON.parse(readFileSync(this.storePath, "utf8"));
      if (stored.refreshToken) {
        this.refreshToken = stored.refreshToken;
        await this.exchangeRefreshToken();
      }
    } catch {
      /* no stored token or it expired; fall through to password sign-in */
    }
  }

  persistRefreshToken() {
    if (!this.storePath || !this.refreshToken) return;
    (async () => {
      try {
        const fs = await import("node:fs");
        const path = await import("node:path");
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
        fs.writeFileSync(this.storePath, JSON.stringify({ refreshToken: this.refreshToken }), {
          mode: 0o600,
        });
      } catch {
        /* best-effort cache */
      }
    })();
  }

  async ensureIdToken() {
    if (this.idToken && Date.now() < this.expiresAt - 60_000) return this.idToken;
    await this.loadStoredRefreshToken();
    if (this.idToken && Date.now() < this.expiresAt - 60_000) return this.idToken;
    return this.signInWithPassword();
  }

  async signInWithPassword() {
    const key = await getFirebaseKey();
    const { json } = await fetchJson(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${key}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: this.email,
          password: this.password,
          returnSecureToken: true,
        }),
      }
    );
    if (!json || json.error) {
      const msg = json?.error?.message || "Firebase sign-in failed";
      throw new PrayasError(`Firebase sign-in failed: ${msg}`, { code: "auth_failed" });
    }
    this.applyTokens(json);
    return this.idToken;
  }

  async exchangeRefreshToken() {
    const key = await getFirebaseKey();
    const { json } = await fetchJson(
      `https://securetoken.googleapis.com/v1/token?key=${key}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: this.refreshToken,
        }),
      }
    );
    if (!json || json.error) {
      this.refreshToken = null;
      return this.signInWithPassword();
    }
    this.applyTokens({
      idToken: json.id_token,
      refreshToken: json.refresh_token,
      expiresIn: json.expires_in,
    });
    return this.idToken;
  }

  applyTokens({ idToken, refreshToken, expiresIn }) {
    this.idToken = idToken;
    if (refreshToken) this.refreshToken = refreshToken;
    const secs = Number(expiresIn) || 3600;
    this.expiresAt = Date.now() + secs * 1000;
    this.persistRefreshToken();
  }
}

/** Chat session + conversation client. */
export class PrayasChat {
  constructor(auth, { sessionStorePath = null } = {}) {
    this.auth = auth;
    this.sessionToken = null;
    this.sessionStorePath = sessionStorePath;
    this.endpointsCache = null;
    this.endpointsCacheUntil = 0;
    this.uid = null;
  }

  async newSession() {
    const idToken = await this.auth.ensureIdToken();
    const { res, json } = await fetchJson(`${BASE_URL}/api/chat-session`, {
      method: "POST",
      headers: {
        ...WEB_CLIENT_HEADERS,
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
    });
    const token = json.sessionToken || json.token;
    if (!res.ok || !json || !token) {
      const msg = json?.error || `HTTP ${res.status}`;
      throw new PrayasError(`chat-session failed: ${msg}`, {
        status: res.status,
        code: json?.code || "session_failed",
        upstream: json,
      });
    }
    this.sessionToken = token;
    this.lastSessionMeta = json;
    return json;
  }

  async ensureSession() {
    if (!this.sessionToken) await this.newSession();
    return this.sessionToken;
  }

  /**
   * List the chat playground's models: the site stores them in the Firestore
   * `chatEndpoints` collection (internal ones + the account's own). Cached
   * for 10 minutes.
   */
  async listEndpoints(force = false) {
    if (!force && this.endpointsCache && Date.now() < this.endpointsCacheUntil) {
      return this.endpointsCache;
    }
    const idToken = await this.auth.ensureIdToken();
    const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/${FIRESTORE_DATABASE_ID}/documents:runQuery`;
    const uid = await this.getUid(idToken);
    const runQuery = (fieldFilter) =>
      fetchJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: "chatEndpoints" }],
            where: { fieldFilter },
            limit: 100,
          },
        }),
      });
    const [, internal, own] = await Promise.all([
      null,
      runQuery({
        field: { fieldPath: "isInternal" },
        op: "EQUAL",
        value: { booleanValue: true },
      }).catch(() => null),
      uid
        ? runQuery({
            field: { fieldPath: "userId" },
            op: "EQUAL",
            value: { stringValue: uid },
          }).catch(() => null)
        : Promise.resolve(null),
    ]);
    const endpoints = new Map();
    for (const result of [...(internal?.json || []), ...(own?.json || [])]) {
      const doc = result?.document;
      if (!doc) continue;
      const f = doc.fields || {};
      const id = doc.name?.split("/").pop();
      if (!id) continue;
      const val = (v) => v?.stringValue ?? v?.booleanValue ?? "";
      endpoints.set(id, {
        id,
        name: val(f.name) || id,
        model: val(f.model),
        modelLabel: val(f.modelLabel),
        webSearch: Boolean(f.webSearchEnabled?.booleanValue),
      });
    }
    this.endpointsCache = [...endpoints.values()];
    this.endpointsCacheUntil = Date.now() + 10 * 60 * 1000;
    return this.endpointsCache;
  }

  /** Resolve the Firebase auth UID from the current ID token. */
  async getUid(idToken) {
    if (this.uid) return this.uid;
    try {
      const payload = JSON.parse(
        Buffer.from(idToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString()
      );
      this.uid = payload.user_id || payload.sub || null;
    } catch {
      this.uid = null;
    }
    return this.uid;
  }

  /** Map an OpenAI model string to an upstream endpointId (null = default). */
  async resolveEndpointId(model) {
    if (!model || model === "default") return null;
    const key = String(model).toLowerCase();
    try {
      const endpoints = await this.listEndpoints();
      const hit = endpoints.find(
        (e) =>
          e.id.toLowerCase() === key ||
          e.name.toLowerCase() === key ||
          e.model.toLowerCase() === key ||
          e.modelLabel.toLowerCase() === key
      );
      if (hit) return hit.id;
    } catch {
      /* fall through: treat the string as a raw endpoint id */
    }
    return model;
  }

  /**
   * Send a conversation. Returns an async iterator of normalized events:
   *   {type:"delta", content?, reasoning?}
   *   {type:"done", data}   (final upstream JSON / done event)
   *   {type:"error", message}
   */
  async *chat({ endpointId = null, messages, stream = true }, { timeoutMs = 120000 } = {}) {
    const session = await this.ensureSession();
    const idToken = await this.auth.ensureIdToken();
    const body = {
      endpointId: endpointId || null,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      stream: Boolean(stream),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(`${BASE_URL}/api/proxy-chat`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          ...WEB_CLIENT_HEADERS,
          "Content-Type": "application/json",
          "X-Prayas-Session": session,
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      clearTimeout(timer);
      throw new PrayasError(`proxy-chat request failed: ${err.message}`, { code: "network_error" });
    }

    // Honor session rotation.
    const nextSession = res.headers.get("x-prayas-next-session");
    if (nextSession) this.sessionToken = nextSession;

    if (!res.ok) {
      clearTimeout(timer);
      const text = await res.text().catch(() => "");
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {}
      const code = json?.code;
      if (res.status === 401 && code === "CHAT_SESSION_EXPIRED") {
        await this.newSession();
        yield* this.chat({ endpointId, messages, stream }, { timeoutMs });
        return;
      }
      if (res.status === 401 && code === "RELOGIN_REQUIRED") {
        await this.auth.signInWithPassword();
        await this.newSession();
        yield* this.chat({ endpointId, messages, stream }, { timeoutMs });
        return;
      }
      throw new PrayasError(json?.error || `proxy-chat HTTP ${res.status}`, {
        status: res.status,
        code: code || "upstream_error",
        upstream: json,
      });
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();

    if (stream && contentType.includes("text/event-stream") && res.body) {
      try {
        for await (const event of parseSse(res.body)) {
          if (event === "[DONE]") {
            yield { type: "done", data: null };
            continue;
          }
          let parsed;
          try {
            parsed = JSON.parse(event);
          } catch {
            continue;
          }
          if (parsed.type === "delta") {
            yield {
              type: "delta",
              content: typeof parsed.content === "string" ? parsed.content : "",
              reasoning:
                typeof parsed.reasoning_content === "string" ? parsed.reasoning_content : "",
            };
          } else if (parsed.type === "done") {
            yield { type: "done", data: parsed };
          } else if (parsed.type === "error") {
            yield { type: "error", message: parsed.error || "Upstream streaming error." };
            return;
          }
          // "reset" and unknown event types are ignored.
        }
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    clearTimeout(timer);
    const text = await res.text().catch(() => "");
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    if (json && json.error) {
      yield { type: "error", message: json.error, data: json };
      return;
    }
    yield { type: "done", data: json };
  }
}

/** Yield each `data:` payload line of an SSE body stream. */
async function* parseSse(body) {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith(":")) continue;
      if (trimmed.startsWith("data:")) yield trimmed.slice(5).trim();
    }
  }
  const rest = decoder.decode() + buffer;
  const trimmed = rest.trim();
  if (trimmed.startsWith("data:")) yield trimmed.slice(5).trim();
}
