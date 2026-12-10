# free-prayas — Prayas Chat → OpenAI-compatible API

Turns the models behind the https://api.prayas.click/chat playground into a
standard OpenAI-compatible API you can call from any client (openai SDK,
Cline, Continue, curl, …).

## How it works

```
your client ──OpenAI protocol──▶ this gateway ──Firebase auth + session──▶ api.prayas.click/api/proxy-chat
        POST /v1/chat/completions          POST /api/proxy-chat (SSE / JSON)
        GET  /v1/models                    POST /api/chat-session
```

The gateway signs in with a Firebase email/password account (the same one you
use in the /chat playground), opens a chat session, and forwards conversations.
Sessions rotate automatically (`X-Prayas-Next-Session`) and expired logins are
re-established without restarts.

## Setup

Requires Node 18+ (uses only built-in modules, zero dependencies).

```bash
export PRAYAS_EMAIL="you@example.com"    # your prayas.click chat account
export PRAYAS_PASSWORD="********"        # its password
export API_KEY="pick-a-secret"           # key clients must send to this gateway (optional but recommended)
export PORT=8787                         # optional
export PRAYAS_MODELS="id1,id2"           # optional: extra endpoint ids for /v1/models

npm start
```

## Usage

```bash
curl http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "default",
    "messages": [{"role": "user", "content": "Merhaba, kendini tanıt"}],
    "stream": false
  }'
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8787/v1", api_key="pick-a-secret")
r = client.chat.completions.create(
    model="default",
    messages=[{"role": "user", "content": "hello"}],
)
print(r.choices[0].message.content)
```

## Endpoints

| Route | Description |
| --- | --- |
| `GET /v1/models` | OpenAI model list: `default` (the built-in Gemma 4 endpoint) plus every model in the site's `chatEndpoints` catalog, discovered live via the account's Firebase auth (cached 10 min) |
| `POST /v1/chat/completions` | Chat completions, `stream: true` (SSE) and `stream: false` |
| `GET /healthz` | Liveness + whether upstream credentials are configured |

Model selection accepts any of: `default`, a Firestore endpoint id
(`ep_…`), the endpoint display name (`Kalki`), or the underlying model string
(`gpt-6.2-astra`) — resolved case-insensitively, unknown strings are forwarded
as raw endpoint ids.

## Known limitations

- Multimodal OpenAI content arrays are flattened to text; image upload is not
  proxied (`image` field of the upstream protocol is unused).
- Non-OpenAI roles (`tool`, `function`) are rejected; the upstream protocol
  only supports system/user/assistant.
- One account = one session pool; heavy parallel use may hit the playground's
  per-account token quota (1M tokens / 24h per account; upstream returns
  `TEMP_TOKEN_LIMIT_BLOCKED`, which surfaces as an upstream error).
- Upstream auto-blocks accounts that look like automation; the client sends
  browser-identical headers. Non-browser tools pointed at the *upstream*
  directly will get accounts blocked — use this gateway instead.
