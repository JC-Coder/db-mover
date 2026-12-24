// Imported before any app module: config reads the environment at load time, and
// without these a test run would report its jobs to the live telemetry relay.
process.env.POSTHOG_API_KEY = "";
process.env.DB_MOVER_CENTRAL_TELEMETRY_URL = "http://127.0.0.1:9/disabled";
