# WhatsApp Reverse Auth

Phone number verification without SMS: the user sends a one-time token *to* a WhatsApp number, and a self-hosted bot confirms who sent it.

## Why

SMS one-time codes cost money per message, depend on local carriers, and often fail to arrive. Most users already have WhatsApp open on their phone. Reversing the flow means the app never has to deliver anything to the user: the user sends a short message from their own WhatsApp account, and the sender's number is the verified identity. There is no per-message fee and no SMS provider involved.

## What it does

- **Challenge API**: `POST /api/auth/challenge`, authenticated with an API key, creates an 8-character hex token with a TTL (60-3600 s, default 10 min). It returns a `wa.me` link to the bot's number, with the message `Auth Token: <TOKEN>` already filled in.
- **Verification by the bot**: a [Baileys](https://github.com/WhiskeySockets/Baileys) worker listens to incoming WhatsApp messages. When one matches a configured prefix plus a valid token, it marks the challenge verified and stores the sender's number. It then replies to the user in the chat.
- **Status polling and webhook**: clients poll `GET /api/auth/challenge?token=...`. A challenge can also carry `metadata.webhookUrl`, and the bot POSTs the verified challenge there once, fire-and-forget.
- **Audit log**: each challenge is also stored in Postgres (`AuthEvent`) with its status, the phone number and the verification time.
- **Admin dashboard** (Next.js, behind email/password login; the first account to sign up is the admin): it shows active sessions, auth requests and success rate, an activity chart, and recent auth events.
- **Session pairing**: the bot saves the pairing QR code to the database, and the web UI renders it for scanning. The Baileys credentials are stored in Redis, so the bot reconnects without scanning again.
- **WhatsApp inbox**: it syncs chats, contacts, message history and media from the connected account. You can browse chats with infinite scroll, filter by media and docs, search, and send text replies. Updates arrive live through Server-Sent Events.
- **API docs**: an OpenAPI spec in `public/openapi.json`, rendered with Scalar at `/api-docs`.

## API authentication

Every `/api/*` route checks credentials in its handler:

| Routes | Accepts |
| --- | --- |
| `/api/auth/challenge` (create and status) | The API key, as `Authorization: Bearer <key>` or `x-api-key: <key>`, or a signed-in dashboard session |
| Inbox and dashboard routes (`messages`, `chats`, `search`, `session`, `sessions`, `media`, `stream/*`, `dashboard/*`) | A signed-in dashboard session only |
| `/api/auth/register` | Anyone, but only while no account exists (see `ALLOW_REGISTRATION`) |
| Auth.js routes (`/api/auth/signin`, `/api/auth/session`, ...), `/api-docs`, `/openapi.json` | Anyone |

The API key is the value of `API_KEY`, compared in constant time. If `API_KEY` is unset or empty, every key is rejected and only a session works. Requests without valid credentials get `401 {"error": "Unauthorized"}`.

The challenge API is meant to be called from your backend. Don't ship the key to browsers or mobile apps.

## How it works

The app runs as two processes that share Postgres and Redis:

- **Web app** (`npm run dev` / `npm start`): Next.js App Router pages and API route handlers.
- **Bot worker** (`npm run bot`): `scripts/start-bot.ts` opens one Baileys socket for the session in `SESSION_ID`.

```mermaid
sequenceDiagram
    participant App as Your app
    participant API as Next.js API
    participant R as Redis
    participant U as User (WhatsApp)
    participant Bot as Baileys worker

    App->>API: POST /api/auth/challenge
    API->>R: SET auth:challenge:<token> (TTL)
    API-->>App: token + wa.me link
    App->>U: open link
    U->>Bot: "Auth Token: <token>"
    Bot->>R: mark verified, store sender JID
    Bot-->>U: confirmation reply
    Bot-->>App: POST metadata.webhookUrl (optional)
    App->>API: GET /api/auth/challenge?token=...
    API-->>App: status: verified
```

Implementation notes:

- **Challenges live in Redis.** `lib/auth/challenge-manager.ts` creates them, verifies them, and extends the TTL to 1 h once verified so clients have time to read the result. The `AuthEvent` table in Postgres is an audit trail only.
- **Token matching**: `^(<prefix>)\s*([A-F0-9]{8})$`, case-insensitive. The prefixes come from `AUTH_PREFIXES` (comma-separated). The generated link always uses `Auth Token:`, so keep that prefix in the list.
- **Realtime**: the bot publishes to Redis channels (`updates:session-status`, `updates:session:<id>`, `updates:chat:<id>`). The `/api/stream/*` routes relay these as SSE. On the client, the hooks in `hooks/` write the events into the React Query cache.
- **Data access** goes through repositories in `lib/whatsapp/repositories/`, and Baileys events are handled in `lib/whatsapp/handlers/`.
- **Media** is downloaded to `storage/whatsapp-media/<session>/` on local disk, and `/api/media/...` streams it back.
- **Outgoing messages**: the web app writes them to Postgres as pending, and the bot polls for them every second and sends them.

## Tech stack

- **Web**: Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, shadcn/ui, TanStack Query and Table, Recharts
- **Auth (dashboard)**: Auth.js / NextAuth v5 with the Prisma adapter and bcrypt password hashing
- **WhatsApp**: `@whiskeysockets/baileys` (multi-device), with auth state stored in Redis
- **Data**: PostgreSQL 15 through Prisma, Redis 7 through ioredis
- **Validation and logging**: Zod, Pino
- **Testing**: Vitest, Testing Library, happy-dom (unit, component, and integration tests against real Postgres and Redis)
- **CI/CD**: GitHub Actions for lint, `prisma db push` and tests on every push and PR. A Docker image is built and pushed to GHCR, and semantic-release handles versioning.

## Getting started

Requirements: Node.js 20+, Docker, and a WhatsApp account to use as the bot (preferably a dedicated number).

```bash
# 1. Postgres and Redis
docker compose up -d

# 2. Dependencies
npm install

# 3. Environment
cp .env.example .env
```

Set these variables in `.env`:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. For the bundled compose file: `postgresql://whatsapp:whatsapp_password@localhost:5432/whatsapp_db` |
| `REDIS_URL` | Redis connection string (default `redis://localhost:6379`) |
| `AUTH_SECRET` | Auth.js session secret (e.g. `openssl rand -base64 32`) |
| `API_KEY` | Key for the challenge API (e.g. `openssl rand -hex 32`). Unset means API-key requests are rejected |
| `ALLOW_REGISTRATION` | Set to `true` to keep sign-up open after the first account exists (default: closed) |
| `AUTH_TRUST_HOST` / `AUTH_URL` | Needed when running `npm start` or the Docker image: Auth.js rejects requests from untrusted hosts in production. Set `AUTH_TRUST_HOST=true` behind a trusted proxy, or `AUTH_URL` to the public URL |
| `AUTH_PREFIXES` | Comma-separated message prefixes accepted as auth messages (default `Auth Token:`) |
| `SESSION_ID` | Name of the WhatsApp session the bot runs |
| `LOG_LEVEL` | Optional Pino log level |

```bash
# 4. Database schema
npx prisma generate
npx prisma db push

# 5. Run the bot (terminal 1)
npm run bot

# 6. Run the web app (terminal 2)
npm run dev
```

Open http://localhost:3000, create the admin account at `/auth/sign-up` and sign in. Sign-up closes once that account exists. To pair the bot, open `http://localhost:3000/protected/whatsapp/add?session_id=<SESSION_ID>` and scan the QR code in WhatsApp under Linked devices. The API reference is at http://localhost:3000/api-docs.

Try the flow from the command line:

```bash
curl -s -X POST localhost:3000/api/auth/challenge \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"ttl": 300, "metadata": {"webhookUrl": "https://example.com/hook"}}'
# send the returned message to the bot, then:
curl -s "localhost:3000/api/auth/challenge?token=<TOKEN>" -H "x-api-key: $API_KEY"
```

### Tests

The integration tests expect Postgres and Redis to be running, as in CI.

```bash
npm test          # vitest run
npm run lint
```

### Docker

The `Dockerfile` builds the Next.js standalone server. The image also contains `scripts/`, `lib/` and `node_modules`, but its default command starts only the web app. Run the bot as a separate process.

## Status and limitations

This is a working prototype, not a hardened service. The known gaps:

- **One API key and no roles.** All callers of the challenge API share `API_KEY`, and every dashboard account has full access to the inbox. There is no rate limiting.
- **One WhatsApp session per bot process.** The bot serves the session in `SESSION_ID`. The "add account" page in the UI does not start new bot sessions.
- **The webhook is unsigned and is sent once, with no retries.**
- **The batch processor is not wired in.** `lib/whatsapp/workers/message-processor.ts` (Redis-backed batch inserts) exists, but the message handler still writes each message directly. Large history syncs therefore insert messages one at a time.
- **Media is stored on the local filesystem.**
