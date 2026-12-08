# Exekielx Gateway

Small local Node gateway for the ZCode-derived UI.

It embeds `@earendil-works/pi-coding-agent` directly (no Python, no RPC subprocess) and reuses pi's own JSONL session store. The browser receives normalized session snapshots and raw pi stream events over SSE.

Run:

```bash
node gateway/server.mjs
```

Default endpoint: `http://127.0.0.1:30144`.

Endpoints:

- `GET /api/health`
- `GET /api/bootstrap`
- `GET /api/sessions`
- `POST /api/sessions`
- `GET /api/sessions/{id}`
- `GET /api/sessions/{id}/events`
- `POST /api/sessions/{id}/prompt`
- `POST /api/sessions/{id}/stop`
- `POST /api/sessions/{id}/model`
- `POST /api/sessions/{id}/ui-response`
- `POST /api/sessions/{id}/rename`
