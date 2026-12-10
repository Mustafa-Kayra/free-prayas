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
| `GET /v1/models` | OpenAI model list (`default` = the playground's Gemma 4 endpoint, plus any endpoint ids discovered from the session or `PRAYAS_MODELS`) |
| `POST /v1/chat/completions` | Chat completions, `stream: true` (SSE) and `stream: false` |
| `GET /healthz` | Liveness + whether upstream credentials are configured |

Model selection: `"default"` uses the playground's default endpoint. Any other
model string is forwarded as the upstream `endpointId`.

## Known limitations

- Multimodal OpenAI content arrays are flattened to text; image upload is not
  proxied (`image` field of the upstream protocol is unused).
- Non-OpenAI roles (`tool`, `function`) are rejected; the upstream protocol
  only supports system/user/assistant.
- One account = one session pool; heavy parallel use may hit the playground's
  per-account token quota (upstream returns `TEMP_TOKEN_LIMIT_BLOCKED`, which
  surfaces as a 403-style upstream error).
- `/v1/models` can only enumerate endpoints the chat-session response
  advertises; anything else must be listed in `PRAYAS_MODELS`.
