<<<<<<< HEAD
# Messaging-System-Web-Application
=======
# Real-Time Messaging System (CSEN 503)

Spring Boot microservices: phones and laptops chat in real time over Wi-Fi, with offline sync, no lost and no duplicated messages, and live server metrics.

| Part | Port | What it does |
|---|---|---|
| `api-gateway` | **8080** | The only port clients use. Routes REST and WebSocket, serves the mobile web client (`/`) and the metrics page (`/metrics.html`) |
| `identity-service` | 8081 | Register, login (BCrypt), JWT issuing, user lookup/search |
| `chat-core-service` | 8082 | Conversations, membership authorization, idempotent send, per-conversation sequence numbers, history/offline sync, transactional outbox + RabbitMQ publisher |
| `realtime-gateway` | 8083 | STOMP over WebSocket: JWT on CONNECT, subscription authorization, live push from RabbitMQ, connection and latency metrics |
| `common` | | Shared JWT verification rules and one JSON error format |
| `infra/` | | Docker Compose: PostgreSQL (databases) and RabbitMQ (live delivery) |
| `tools/Bench.java` | | Performance harness for the report |
| `docs/` | | Architecture, protocol design, test plan, report outline |

## Requirements

- IntelliJ IDEA (Community or Ultimate) and JDK 17+ (IntelliJ can download one)
- **Docker Desktop**: runs PostgreSQL (stores users and messages, so data survives restarts) and RabbitMQ (live delivery)

## First run

1. Start PostgreSQL and RabbitMQ: `docker compose -f infra/docker-compose.yml up -d` (do not use `down -v` before a demo: it deletes the data)
2. **File > Open** this folder (the one with the root `pom.xml`), Open as Project, Trust, wait for the Maven import. Set the SDK to JDK 17+ if asked.
3. Top-right run configurations: pick **Run All Services** and click Run. (If the list is empty, run the four `*Application` classes yourself: `IdentityServiceApplication`, `ChatCoreApplication`, `RealtimeGatewayApplication`, `ApiGatewayApplication`.)
4. Open **http://localhost:8080**, create two accounts in two browser windows (use a private window for the second), start a chat, and talk.
5. Metrics: http://localhost:8080/metrics.html

Health checks: `http://localhost:8081|8082|8083|8080/actuator/health`. (Other URLs on 8081-8083 answer 401 on purpose: they need a token.)

## Use it from phones

1. Phone and laptop on the same Wi-Fi.
2. Windows: allow the gateway port through the firewall (PowerShell as Administrator):
   `New-NetFirewallRule -DisplayName "Messaging 8080" -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow -Profile Private`
   (Make the Wi-Fi a *Private* network, or use `-Profile Any`.)
3. Laptop IP: `ipconfig`, the IPv4 address of the Wi-Fi adapter (for example `192.168.1.23`).
4. Phone browser: `http://192.168.1.23:8080`. Only 8080 needs to be reachable; the other services are called by the gateway on the laptop.
5. REST-only mode (Protocol A without WebSocket, for demos): `http://192.168.1.23:8080/?mode=rest`.

## Database

Identity and Chat Core run on PostgreSQL through their IntelliJ run configurations (`SPRING_PROFILES_ACTIVE=postgres`, already set in `.run/`). If you run them from a terminal instead, set the same variable. Data survives restarts. The tests use in-memory H2, so `mvn test` needs no database.

## Tests

- IntelliJ: right-click the project > **Run Tests**; or terminal `mvn test`.
- `chat-core-service`: gapless sequences under 20 concurrent senders, one row for 10 concurrent retries, non-member 403, paging, outbox publishing and retry after a broker failure.
- `realtime-gateway`: the STOMP security rules, dedupe of redelivered events, the latency math.
- `api-gateway`: the route table.
- Quick smoke test of the HTTP part: `scripts/smoke-test.ps1` (Windows) or `scripts/smoke-test.sh`.
- Click-through requests: `http/api.http` (choose the **dev** environment).

## Performance numbers for the report

With everything running: `java tools/Bench.java --messages 300 --concurrency 8`. Results go to `docs/performance-results/`. See `docs/test-plan.md`.

## API summary

Identity (`:8081`) and Chat Core (`:8082`), also reachable through `:8080`

| Method + path | Auth | Notes |
|---|---|---|
| `POST /api/auth/register` | public | `{username, email, password, displayName?}` -> 201 |
| `POST /api/auth/login` | public | `{username (or e-mail), password}` -> `{accessToken, userId, ...}` |
| `GET /api/users/me`, `/api/users/{id}`, `/api/users/search?q=` | JWT | profiles and search |
| `POST /api/conversations/private` | JWT | `{targetUserId}`; 201 new, 200 if it existed |
| `POST /api/conversations/group` | JWT | `{name, memberIds[]}` |
| `GET /api/conversations` | JWT | your conversations, newest activity first |
| `GET /api/conversations/{id}/messages?after=0&limit=50` | JWT | ordered history; reuse `nextAfter` as the next `after` |
| `GET /api/conversations/{id}/membership` | JWT | 204 if member, 403/404 otherwise |
| `POST /api/messages` | JWT | `{clientMessageId, conversationId, content}`; 201 first time, 200 on retry |
| `GET /api/realtime/metrics`, `/api/admin/metrics` | JWT | live numbers for `metrics.html` |

WebSocket: `ws://localhost:8080/ws` (STOMP 1.2). Frames and rules are in `docs/protocol-design.md`.

## Design decisions (for the oral defense)

- **Sender identity comes from the JWT subject only.** Request bodies have no `senderId`.
- **Idempotency:** `UNIQUE(sender_id, client_message_id)` plus a lookup inside the same locked transaction. A retry returns the stored message and never creates a second row.
- **Sequence numbers:** a locked counter row per conversation makes sequence order equal commit order. A plain database sequence could commit message 6 before 5 and make a syncing client skip 5 forever.
- **Transactional outbox + publisher confirms:** the message and its event commit together; the event is marked published only after RabbitMQ confirms it. A broker outage cannot lose an accepted message.
- **Live delivery goes through storage:** the WebSocket handler never broadcasts. It asks Chat Core to store the message; the stored event is what gets pushed.
- **Service boundaries:** Chat Core never reads the identity database. It calls Identity's API; the gateway calls Chat Core with the user's own token.
- **Schema is owned by Flyway migrations** (`ddl-auto: none`), so the same SQL runs on PostgreSQL and on the in-memory H2 used by the tests.

More: `docs/architecture.md` (failure table, tier map, how to extend to Docker/Kafka/Redis/Kubernetes).

## Known limits (say them before they ask)

- Local-demo security: HS256 with one shared secret (override with `JWT_SECRET`, 32+ chars), HTTP not HTTPS, 30-minute tokens with no refresh, no rate limiting, RabbitMQ `guest` account.
- New conversations from other users show up within ~8 s (polling); group editing and read receipts are not implemented.
- One Chat Core instance is assumed for publishing (a second would only cause duplicates, which consumers drop).
- Spring Boot 3.5.16 is the last open-source release of the 3.5 line; Spring Cloud 2025.0.3 is its matching release train.
>>>>>>> cd8f219 (Finlaized  Messaging System)
