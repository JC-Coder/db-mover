# DB Mover

<div align="center">
  <img src="./assets/landing.png" alt="DB Mover Landing Page" width="100%" />
</div>
Database migration without the CLI maze.

## Overview

DB Mover gives you a visual interface to copy, export, or browse your databases. Instead of remembering `pg_dump` flags or `mongodump` arguments, you paste your connection strings, hit run, and watch live logs confirm every step. No terminal, no docs rabbit hole, just a straightforward tool that moves data from A to B.


## Architecture

```mermaid
flowchart LR
    Client["Web Client (React)"]
    Server["Hono API Server"]
    Adapters["Database Adapters"]
    MongoDB[("MongoDB")]
    PostgreSQL[("PostgreSQL")]
    MySQL[("MySQL")]
    Redis[("Redis")]
    Firebase[("Firebase")]

    Client --> Server
    Server --> Adapters
    Adapters --> MongoDB
    Adapters --> PostgreSQL
    Adapters --> MySQL
    Adapters --> Redis
    Adapters --> Firebase

    style Client fill:#1e1b4b,stroke:#6366f1,stroke-width:2px,color:#fff
    style Server fill:#2e1065,stroke:#8b5cf6,stroke-width:2px,color:#fff
    style Adapters fill:#2e1065,stroke:#8b5cf6,stroke-width:2px,color:#fff
    style MongoDB fill:#022c22,stroke:#10b981,stroke-width:2px,color:#fff
    style PostgreSQL fill:#0f172a,stroke:#3b82f6,stroke-width:2px,color:#fff
    style MySQL fill:#0f172a,stroke:#3b82f6,stroke-width:2px,color:#fff
    style Redis fill:#4c0519,stroke:#ef4444,stroke-width:2px,color:#fff
    style Firebase fill:#451a03,stroke:#f59e0b,stroke-width:2px,color:#fff
```

## Features

### Copy source to target in one flow

Move data between two databases of the same engine. The UI guides you through pasting both URIs, then handles the transfer while streaming live progress.

```mermaid
sequenceDiagram
    actor User
    participant Client as Web App
    participant Server as Hono API
    participant Migration as Migration Service
    participant SourceDB as Source Database
    participant TargetDB as Target Database

    User->>Client: Enter source & target URIs
    Client->>Server: Start copy migration
    Server->>Migration: Create job
    Migration->>SourceDB: Connect & read data
    Migration->>TargetDB: Insert records
    loop While data remains
        Migration->>Server: Update progress & logs (SSE)
        Server->>Client: Stream status
        Client->>User: Show live logs
    end
    Migration->>Server: Mark job completed
    Server->>Client: Completion notification
    Client->>User: Display success
```

PostgreSQL and MySQL copies bring the structure along with the rows, all read from the same moment:

- **PostgreSQL**: every schema, with tables (partitioned ones stay partitioned), indexes, constraints, sequences, custom types, extensions, views, functions, triggers and row-level security policies.
- **MySQL**: tables, views, functions, procedures and triggers. The objects belong to the target user you connect with, and scheduled events are not copied. Tables that are not InnoDB may be read a moment apart from the rest.

Not copied: comments, owners, table permissions, and the schemas Supabase manages (`auth`, `storage` and others). When a copy ends, it lists anything it found in the source and left out.

### Download your data

Get a zip of your rows, documents or keys as JSON files. It holds the data only, without table definitions, indexes, views or functions, and DB Mover cannot load it back into a database yet.

The server keeps the file until its download link expires (2 hours by default), on Cloudflare R2 when it is configured and on its own disk otherwise.

```mermaid
sequenceDiagram
    actor User
    participant Client as Web App
    participant Server as Hono API
    participant Adapter as DB Adapter
    participant SourceDB as Source Database
    participant Storage as R2 or local disk

    User->>Client: Request export
    Client->>Server: Start export job
    Server->>Adapter: Run download
    Adapter->>SourceDB: Read all data
    Adapter->>Storage: Stream zip archive
    Server->>Client: Download link
    User->>Storage: Download the zip
```

### Live data browser

Explore your database schema and page through up to 100 rows at a time from any table or collection, right in the browser. Read‑only by design; no accidental writes.

```mermaid
sequenceDiagram
    actor User
    participant Client as Web App
    participant Server as Hono API
    participant Browser as Browser Service
    participant DB as Connected Database

    User->>Client: Select Browse mode
    Client->>Server: Request schema
    Server->>Browser: List objects
    Browser->>DB: Fetch collections/tables
    DB->>Browser: Object list
    Browser->>Server: Return objects
    Server->>Client: Display schema tree
    User->>Client: Click a table/collection
    Client->>Server: Preview object data
    Server->>Browser: Query preview
    Browser->>DB: Paginated data
    DB->>Browser: Rows
    Browser->>Server: Preview result
    Server->>Client: Show data grid
```

### Multi‑engine support

Same clean workflow for MongoDB, PostgreSQL, MySQL, Redis, and Firebase (Realtime Database & Firestore). The UI adapts to what each engine expects.

### Live migration dashboard

Real‑time progress bar, streaming logs with timestamps, and key stats like collections processed and documents moved. When it finishes, confetti confirms success.

### Session‑safe credentials

Your browser tab keeps connection strings and service‑account keys until you close it. The server holds them in memory while a job uses them, and never saves them.

## Installation

1. Clone the repository:
   ```bash
   git clone https://github.com/JC-Coder/db-mover.git
   ```
2. Install dependencies (root, client, and server):
   ```bash
   cd db-mover
   npm run install:all
   ```
3. Start the development servers:
   ```bash
   npm run dev
   ```
   This runs both the Vite frontend (on port 5173, proxying API to 3000) and the Hono backend (on port 3000).

To run in production, build the client (`npm run build --workspace=client`), build the server (`npm run build --workspace=server`), then start the server with `node server/dist/index.js`. The built client assets will be served from the `public` folder.

## Usage

- Visit the landing page and click **Launch App**.
- Pick your database engine (MongoDB, PostgreSQL, MySQL, Redis, or Firebase).
- Choose a mode: **Copy** (source → target), **Download** (zip of your data), or **Browse** (explore data).
- Paste your connection strings. For Firebase, you’ll also upload a service‑account JSON.
- Click **Start migration**, **Download data**, or **Open Data Browser**.
- For copy jobs, you’ll be taken to a live dashboard that shows progress, logs, and final stats.
- For downloads, the same page shows a **Download .zip** button when the export is ready.
- The browser mode lets you expand a schema tree, click any table/collection, and inspect rows with a built‑in JSON viewer.

## Technologies Used

| Technology | Link |
|------------|------|
| TypeScript | [typescriptlang.org](https://www.typescriptlang.org/) |
| React 18 | [react.dev](https://react.dev/) |
| Vite | [vitejs.dev](https://vitejs.dev/) |
| Tailwind CSS | [tailwindcss.com](https://tailwindcss.com/) |
| Hono | [hono.dev](https://hono.dev/) |
| MongoDB driver | [mongodb.com](https://www.mongodb.com/docs/drivers/node/) |
| pg (PostgreSQL) | [node-postgres.com](https://node-postgres.com/) |
| mysql2 | [github.com/sidorares/node-mysql2](https://github.com/sidorares/node-mysql2) |
| ioredis | [github.com/redis/ioredis](https://github.com/redis/ioredis) |
| Firebase Admin | [firebase.google.com](https://firebase.google.com/docs/admin/setup) |
| Framer Motion | [framer.com/motion](https://www.framer.com/motion/) |
| Recharts | [recharts.org](https://recharts.org/) |
| Archiver | [archiverjs.com](https://www.archiverjs.com/) |

## Deployment

Quickly spin up the mover using Docker:
```bash
docker build -t db-mover .
docker run -p 3000:3000 db-mover
```

If strangers can reach your server, set `BLOCK_PRIVATE_NETWORKS=true`. Without it, anyone who opens the app can point it at databases inside your network. It is off by default, because a private install usually needs to reach local databases.

Each client can start 30 copies or exports every 10 minutes, and test or browse 120 times a minute. Behind a reverse proxy, set the `X-Real-IP` header to the visitor's address, or every visitor shares one limit. Behind Cloudflare, the visitor's address is read from `CF-Connecting-IP`, as long as `X-Real-IP` holds the Cloudflare address that connected to your proxy.

Exports are deleted within an hour of their download link expiring (2 hours by default). With R2, the access key needs permission to list and delete objects.

## Anonymous telemetry

DB Mover collects anonymous product-usage telemetry that powers the public `/stats` dashboard, and it is on by default in every install, including self-hosted ones. There is no opt-out flag: the numbers are published openly, and they are only meaningful if they describe all usage rather than a self-selected sample.

Production builds report to `https://dbmover.cloud/api/telemetry/event` unless `VITE_PUBLIC_CENTRAL_TELEMETRY_URL` says otherwise; development builds always stay same-origin. Operation results (records moved, durations, outcomes) are produced on the server rather than in the browser, so a server without its own `POSTHOG_API_KEY` forwards those events to the same central relay. **A self-hosted install therefore makes outbound HTTPS requests to `dbmover.cloud`.** Set `DB_MOVER_CENTRAL_TELEMETRY_URL` to redirect them elsewhere, or set `POSTHOG_API_KEY` to keep events in your own PostHog project instead. All sends are best-effort and failures never affect a migration.

Collected fields are limited to a random visitor/session UUID stored in browser storage, the current route, the referring site's hostname, screen width, database type, copy/download/browser mode, operation outcomes and durations, aggregate record and object counts, deployment type, environment, and app version. Failures report a classified code (`auth_failed`, `host_not_found`, `connection_timeout`, …) and never the error text.

The pages also load Google Fonts, the GitHub star count, and three widgets (Happr, Footnote and MadeBy) in self-hosted installs. The widgets stay off the pages that handle credentials.

DB Mover never collects database URLs or credentials, infrastructure hostnames, database/table/collection/key names, record contents, service-account data, raw logs, or raw error messages.

The relay endpoint accepts only known event names and property keys, requires a UUID visitor id, caps request bodies at 4 KB, and rate-limits each client to 120 events per minute. Values shaped like a URI are dropped before anything is sent.

To keep the events in your own PostHog project, set these on the server:

```bash
POSTHOG_API_KEY=<project-api-key>
POSTHOG_HOST=https://us.i.posthog.com   # optional, this is the default
DB_MOVER_VERSION=1.0.0                  # optional, tags events with your build version
DB_MOVER_DEPLOYMENT=self_hosted         # optional, overrides host-based detection
DB_MOVER_HOSTED_DOMAIN=dbmover.cloud    # optional, domain treated as the hosted deployment
DB_MOVER_CENTRAL_TELEMETRY_URL=...      # optional, where a keyless server forwards events
```

The page sends its own events, such as visits, straight to `dbmover.cloud`. To keep those too, set `VITE_PUBLIC_CENTRAL_TELEMETRY_URL=/api/telemetry/event` when you build the client.

Events are tagged `hosted` or `self_hosted` from the request's `Host` header, so the split is correct without any configuration; `DB_MOVER_DEPLOYMENT` is only needed to override that. The environment tag is decided by the server (`NODE_ENV`) — a client can mark itself as development but can never promote itself into the production numbers.

The `/stats` dashboard reads back aggregates through the PostHog query API (cached for 5 minutes per range), which additionally needs:

```bash
POSTHOG_PERSONAL_API_KEY=<personal-api-key>
POSTHOG_PROJECT_ID=<project-id>
```

Hosted and self-hosted events are told apart by the browser's `Origin` header, which page scripts cannot forge; forwarded server events may only ever declare themselves self-hosted. Telemetry failures are non-blocking and isolated from database copy, download, browse, and page requests.

## License
This project is licensed under the **MIT License**. See [LICENSE](LICENSE) for the full text.

## Contributing

We welcome contributions! Whether it's adding a new database adapter or improving the UI, please see our [CONTRIBUTING.md](CONTRIBUTING.md).

## Author

**Joseph**

- [LinkedIn](https://linkedin.com/in/jc-coder)
- [X (Twitter)](https://x.com/jc_coder1)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-20232A?style=for-the-badge&logo=react&logoColor=61DAFB)](https://react.dev/)
[![Node.js](https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Hono](https://img.shields.io/badge/Hono-000000?style=for-the-badge&logo=hono&logoColor=white)](https://hono.dev/)
[![Vite](https://img.shields.io/badge/Vite-B73BFE?style=for-the-badge&logo=vite&logoColor=FFD62E)](https://vitejs.dev/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-38B2AC?style=for-the-badge&logo=tailwind-css&logoColor=white)](https://tailwindcss.com/)
[![Framer Motion](https://img.shields.io/badge/Framer_Motion-0055FF?style=for-the-badge&logo=framer&logoColor=white)](https://www.framer.com/motion/)
[![Recharts](https://img.shields.io/badge/Recharts-22B5BF?style=for-the-badge&logo=recharts&logoColor=white)](https://recharts.org/)
[![MongoDB](https://img.shields.io/badge/MongoDB-4EA94B?style=for-the-badge&logo=mongodb&logoColor=white)](https://www.mongodb.com/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-316192?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![MySQL](https://img.shields.io/badge/MySQL-005C84?style=for-the-badge&logo=mysql&logoColor=white)](https://www.mysql.com/)
[![Redis](https://img.shields.io/badge/Redis-DC382D?style=for-the-badge&logo=redis&logoColor=white)](https://redis.io/)
[![Firebase](https://img.shields.io/badge/Firebase-039BE5?style=for-the-badge&logo=firebase&logoColor=white)](https://firebase.google.com/)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![GitHub stars](https://img.shields.io/github/stars/JC-Coder/db-mover?style=social)](https://github.com/JC-Coder/db-mover)
[![Readme was generated by Dokugen](https://img.shields.io/badge/Readme%20was%20generated%20by-Dokugen-brightgreen)](https://dokugen.samueltuoyo.com)
