# Agent guide for DB Mover

How the project is built and the rules to follow when changing it.

## What it does

DB Mover copies a database to another server of the same engine, exports its data as a zip of JSON
files, or shows it in a read-only browser. It supports MongoDB, PostgreSQL, MySQL, Redis and Firebase
(Realtime Database and Firestore). It does not convert between engines, and it cannot load an export
back into a database.

## Layout

npm workspaces, installed from the root with `npm ci`.

- `client/`: React 18, Vite, Tailwind CSS, Framer Motion, Axios, and shadcn-style components on Radix UI.
- `server/`: Node.js 20, Hono, TypeScript compiled to CommonJS. In production it also serves the built client.
- `docker-compose.test.yml`: a source and a target for every engine, used by the tests.

### Server

- `src/index.ts`: routes, rate limits, and the private address block.
- `src/databases/<engine>/`: one adapter per engine, implementing `IDatabaseAdapter` in `src/databases/types.ts`.
- `src/services/`: checks on the data browser requests, and the list of what a copy would replace.
- `src/lib/`: jobs, storage, telemetry, rate limits and other shared code.

Jobs live in memory in `src/lib/jobManager.ts`, and are removed one hour after they end or when the
server restarts. The browser follows a job over server-sent events. The project's own MongoDB
(`MONGODB_URI`) only stores testimonials.

### Client

- `src/App.tsx`: the routes. `src/pages/` has one file per page.
- `src/components/ui/`: basic components. Use `dialog.tsx` for anything modal.
- `src/lib/guides.ts`: the text of the guides.
- `src/lib/seo.ts`: the only list of routes and page metadata. The page head, the prerendered HTML,
  `sitemap.xml` and the server's 404s all come from it, so add a route there.
- `npm run build` prerenders every indexable page. Import those pages statically in `App.tsx`, because
  a `React.lazy` page would prerender as its loading state. Only the app pages are lazy.
- Colours are CSS variables in `src/index.css`. The theme is dark by default and has a light version.

## Commands

```bash
npm run dev            # client on 5173, server on 3000
npm run build          # type check and build both
npm run db:up          # start the test databases (db:up:firebase adds Firebase)
npm test               # server tests, against the test databases
npm run db:down        # remove the test databases and their data
```

The Firestore tests only run when `TEST_FIRESTORE_HOST` is set. See [TESTING.md](TESTING.md).

## Rules

- No `any`.
- Interface names start with `I`. Some older ones do not, but new ones must.
- Look for an existing helper before writing a new one.
- Test a change to an engine against a real database, in `server/test/`.
- Never write credentials to disk, logs or telemetry. Driver errors can contain a connection string or a
  value from the user's data, so log them with `logError`, and answer requests with
  `getSafeOperationError` or `describeConnectionFailure`.
- Telemetry sends an error code and never the error text. A new event or field also has to be added to
  the lists in `src/index.ts`.
- Load scripts from other sites with `loadThirdPartyScript`, which keeps them away from credentials.
- Long-running work checks `getCancelSignal(jobId)`, so that a job can be cancelled.
- When you change what is copied, stored, sent or loaded from outside, update the guides, the privacy
  page and the README too.

## Branches

Open pull requests against `dev`. A release is a merge of `dev` into `main`.
