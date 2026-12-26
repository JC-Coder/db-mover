import { Link } from "react-router-dom";
import {
  ShieldCheck,
  Lock,
  Clock,
  Ban,
  Globe,
  BarChart3,
  Server,
  CheckCircle2,
  AlertCircle,
} from "lucide-react";
import { ContentLayout } from "@/components/ContentLayout";
import { Seo } from "@/components/Seo";
import {
  breadcrumbJsonLd,
  getStaticRouteSeo,
  organizationJsonLd,
  type IPageSeo,
} from "@/lib/seo";

const PRIVACY_SEO = getStaticRouteSeo("/privacy") as IPageSeo;

const OUTSIDE_SERVICES = [
  { name: "Google Fonts", purpose: "the fonts, on every page." },
  { name: "GitHub", purpose: "the star count on the home page and the stats page." },
  { name: "Happr", purpose: "the support button." },
  { name: "Footnote", purpose: "a widget that promotes other indie products." },
  { name: "MadeBy", purpose: "a badge that links to the maker." },
];

export function PrivacyPolicyPage() {
  return (
    <ContentLayout>
      <Seo
        {...PRIVACY_SEO}
        structuredData={[
          organizationJsonLd(),
          breadcrumbJsonLd([
            { name: "Home", path: "/" },
            { name: "Privacy Policy", path: "/privacy" },
          ]),
        ]}
      />

      <div className="mx-auto max-w-4xl px-6 py-16">
        {/* Breadcrumbs */}
        <nav aria-label="Breadcrumb" className="mb-8">
          <ol className="flex items-center gap-2 text-sm text-[var(--landing-subtle)]">
            <li>
              <Link
                to="/"
                className="transition-colors hover:text-[var(--landing-text)]"
              >
                Home
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li aria-current="page" className="text-[var(--landing-text)]">
              Privacy Policy
            </li>
          </ol>
        </nav>

        {/* Page Header */}
        <div className="mb-12 border-b border-[var(--landing-border)] pb-8">
          <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-3.5 py-1 text-xs font-medium text-emerald-400 mb-4">
            <ShieldCheck className="h-3.5 w-3.5" />
            Privacy & Data Sovereignty
          </div>
          <h1 className="text-3xl font-bold tracking-tight text-[var(--landing-text)] sm:text-4xl">
            Privacy Policy
          </h1>
          <p className="mt-3 text-lg text-[var(--landing-muted)]">
            Your data belongs to you. This page explains what DB Mover does with it,
            what it records about usage, and which outside services it relies on.
          </p>
          <p className="mt-2 text-xs text-[var(--landing-subtle)]">
            Last updated: December 26, 2026 • Effective immediately
          </p>
        </div>

        {/* Core Principles Banner */}
        <div className="mb-12 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-5">
            <Lock className="h-5 w-5 text-[var(--landing-accent)] mb-3" />
            <h3 className="font-semibold text-[var(--landing-text)] text-sm">
              Credentials Are Not Saved
            </h3>
            <p className="mt-1 text-xs text-[var(--landing-subtle)] leading-relaxed">
              The server keeps connection strings and keys in memory while it uses them.
              Your browser tab keeps them until you close it.
            </p>
          </div>

          <div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-5">
            <Clock className="h-5 w-5 text-amber-400 mb-3" />
            <h3 className="font-semibold text-[var(--landing-text)] text-sm">
              Exports Are Temporary
            </h3>
            <p className="mt-1 text-xs text-[var(--landing-subtle)] leading-relaxed">
              The download link of an export works for 2 hours, and the file is deleted
              within an hour after that.
            </p>
          </div>

          <div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-5">
            <Ban className="h-5 w-5 text-emerald-400 mb-3" />
            <h3 className="font-semibold text-[var(--landing-text)] text-sm">
              No Data Selling or AI
            </h3>
            <p className="mt-1 text-xs text-[var(--landing-subtle)] leading-relaxed">
              Your database content is only read to do what you asked for. It is not sold
              or used to train AI models.
            </p>
          </div>
        </div>

        {/* Detailed Sections */}
        <div className="space-y-12 text-[var(--landing-text)] leading-relaxed">
          <section className="space-y-4">
            <h2 className="text-xl font-bold tracking-tight text-[var(--landing-text)] flex items-center gap-2.5">
              <Lock className="h-5 w-5 text-[var(--landing-accent)]" />
              1. Database Credentials & In-Transit Data
            </h2>
            <p className="text-sm text-[var(--landing-muted)]">
              When you run a migration or export, you provide connection details (such
              as MongoDB URIs, PostgreSQL connection strings, Redis endpoints, or
              Firebase Service Account JSON).
            </p>
            <ul className="space-y-2 text-sm text-[var(--landing-muted)]">
              <li className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>
                  <strong>On the server:</strong> Credentials are kept in memory while a
                  job or request uses them. They are not written to a file, a database
                  or the server log.
                </span>
              </li>
              <li className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>
                  <strong>In your browser:</strong> The tab keeps what you typed so
                  that you can go back or retry. It is gone when you close the tab.
                  Clear saved on the form removes it sooner, for that engine.
                </span>
              </li>
              <li className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>
                  <strong>Job logs:</strong> The log of a job names the tables or
                  collections it copied. The server keeps it in memory for one hour
                  after the job ends.
                </span>
              </li>
              <li className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>
                  <strong>Encrypted connections:</strong> dbmover.cloud uses HTTPS and runs
                  behind Cloudflare, so what you send and what you see passes through
                  Cloudflare on its way.
                  Use TLS-enabled database connection strings to encrypt traffic between
                  DB Mover and your source or target database.
                </span>
              </li>
              <li className="flex items-start gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>
                  <strong>Copies:</strong> Data goes through the server on its way from
                  one database to the other and is not stored there.
                </span>
              </li>
            </ul>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-bold tracking-tight text-[var(--landing-text)] flex items-center gap-2.5">
              <Clock className="h-5 w-5 text-amber-400" />
              2. Temporary Storage of Exports
            </h2>
            <p className="text-sm text-[var(--landing-muted)]">
              When you choose <strong>Download</strong> instead of copying to another
              database, DB Mover puts the data into a zip file and keeps it until you have
              had time to download it.
            </p>
            <div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-card)] p-5 space-y-3">
              <h4 className="font-semibold text-sm text-[var(--landing-text)]">
                How it works on dbmover.cloud:
              </h4>
              <p className="text-xs text-[var(--landing-muted)] leading-relaxed">
                The file is stored on Cloudflare R2, which encrypts it at rest. A
                self-hosted server without R2 settings keeps it on its own disk
                instead.
              </p>
              <ul className="space-y-1.5 text-xs text-[var(--landing-muted)]">
                <li>
                  • <strong>Download link:</strong> The link is signed and works for 2 hours.
                  Anyone who has the link can download the file until then.
                </li>
                <li>
                  • <strong>Deletion:</strong> The server checks every hour and deletes files
                  whose link has expired.
                </li>
                <li>
                  • <strong>No other copies:</strong> DB Mover does not make a second copy of
                  your export.
                </li>
              </ul>
            </div>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-bold tracking-tight text-[var(--landing-text)] flex items-center gap-2.5">
              <Ban className="h-5 w-5 text-rose-400" />
              3. What We Do NOT Do
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-4 space-y-1.5">
                <p className="text-sm font-semibold text-rose-400 flex items-center gap-2">
                  <AlertCircle className="h-4 w-4" /> No Content Inspection
                </p>
                <p className="text-xs text-[var(--landing-subtle)]">
                  We do not look through your data. The server reads it only to copy, export
                  or show it to you.
                </p>
              </div>

              <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-4 space-y-1.5">
                <p className="text-sm font-semibold text-rose-400 flex items-center gap-2">
                  <AlertCircle className="h-4 w-4" /> No AI Model Training
                </p>
                <p className="text-xs text-[var(--landing-subtle)]">
                  Your dataset is never used to train, evaluate, or fine-tune artificial
                  intelligence or machine learning models.
                </p>
              </div>

              <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-4 space-y-1.5">
                <p className="text-sm font-semibold text-rose-400 flex items-center gap-2">
                  <AlertCircle className="h-4 w-4" /> No Data Selling
                </p>
                <p className="text-xs text-[var(--landing-subtle)]">
                  We do not sell your data. Some pages load a cross-promotion widget, which
                  is listed in section 5.
                </p>
              </div>

              <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-4 space-y-1.5">
                <p className="text-sm font-semibold text-rose-400 flex items-center gap-2">
                  <AlertCircle className="h-4 w-4" /> No Long-Term Storage
                </p>
                <p className="text-xs text-[var(--landing-subtle)]">
                  Nothing from your database stays on the server after a copy. Exports are
                  deleted as described above.
                </p>
              </div>
            </div>
          </section>

          <section id="telemetry" className="scroll-mt-24 space-y-4">
            <h2 className="text-xl font-bold tracking-tight text-[var(--landing-text)] flex items-center gap-2.5">
              <BarChart3 className="h-5 w-5 text-indigo-400" />
              4. Anonymous Telemetry & Public Stats
            </h2>
            <p className="text-sm text-[var(--landing-muted)]">
              DB Mover sends anonymous usage events, which are stored with PostHog. This is
              on in every install, including self-hosted ones, and there is no switch to turn
              it off. The totals are public on the{" "}
              <Link
                to="/stats"
                className="text-[var(--landing-accent)] underline hover:opacity-80"
              >
                Usage Statistics
              </Link>{" "}
              page.
            </p>
            <div className="rounded-xl border border-[var(--landing-border)] bg-[var(--landing-bg)] p-4 text-xs font-mono space-y-2 text-[var(--landing-subtle)]">
              <p className="text-[var(--landing-muted)] font-semibold font-sans text-xs">
                What we record:
              </p>
              <p>• A random visitor ID and session ID, kept in your browser</p>
              <p>• The page you opened, the site you came from, and your screen width</p>
              <p>• Database engine, and whether you copied, downloaded or browsed</p>
              <p>• Result, duration, retries, number of records and tables, and export size</p>
              <p>• A fixed error code when something fails (e.g. "auth_failed")</p>
              <p>• Hosted or self-hosted, and the app version</p>
              <p className="text-[var(--landing-muted)] font-semibold font-sans text-xs pt-2">
                What we never put in these events:
              </p>
              <p className="text-rose-400">✗ Connection strings, passwords or keys</p>
              <p className="text-rose-400">✗ Database addresses, or database, table and collection names</p>
              <p className="text-rose-400">✗ Your data, logs or error messages</p>
              <p className="text-rose-400">✗ Your IP address</p>
            </div>
            <p className="text-sm text-[var(--landing-muted)]">
              Our server sees your IP address when it receives a request, as any website does,
              and uses it to limit how many requests one visitor can make. If you leave a
              review, your name, role and review are stored and shown publicly.
            </p>
          </section>

          <section id="outside-services" className="scroll-mt-24 space-y-4">
            <h2 className="text-xl font-bold tracking-tight text-[var(--landing-text)] flex items-center gap-2.5">
              <Globe className="h-5 w-5 text-amber-400" />
              5. Outside Services on Our Pages
            </h2>
            <p className="text-sm text-[var(--landing-muted)]">
              Your browser loads some things directly from other companies. They can see your
              IP address and browser details, and their own privacy policies apply.
            </p>
            <ul className="space-y-2 text-sm text-[var(--landing-muted)]">
              {OUTSIDE_SERVICES.map(({ name, purpose }) => (
                <li key={name} className="flex items-start gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>
                    <strong>{name}:</strong> {purpose}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-sm text-[var(--landing-muted)]">
              The Happr, Footnote and MadeBy scripts are not loaded on the pages where you
              enter connection details, follow a job or browse data. They are also left out
              everywhere else while your tab still holds connection details.
            </p>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-bold tracking-tight text-[var(--landing-text)] flex items-center gap-2.5">
              <Server className="h-5 w-5 text-sky-400" />
              6. Self-Hosting
            </h2>
            <p className="text-sm text-[var(--landing-muted)]">
              DB Mover is open source under the MIT license, so you can run it on your own
              server. Your connection details and database content then stay between your
              browser, your server and your databases, unless you set it up to keep exports
              on Cloudflare R2.
            </p>
            <p className="text-sm text-[var(--landing-muted)]">
              A self-hosted install still sends the usage events from section 4 to
              dbmover.cloud, and its pages load the outside services from section 5. The{" "}
              <a
                href="https://github.com/JC-Coder/db-mover#anonymous-telemetry"
                target="_blank"
                rel="noreferrer"
                className="text-[var(--landing-accent)] underline hover:opacity-80"
              >
                README
              </a>{" "}
              explains how to send the events somewhere else.
            </p>
            <div className="pt-2">
              <a
                href="https://github.com/JC-Coder/db-mover"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-2 rounded-lg border border-[var(--landing-border)] bg-[var(--landing-card)] px-4 py-2 text-xs font-medium text-[var(--landing-text)] hover:border-[var(--landing-border-strong)] transition-colors"
              >
                View Source on GitHub →
              </a>
            </div>
          </section>

          <section className="space-y-4 border-t border-[var(--landing-border)] pt-8">
            <h2 className="text-lg font-bold text-[var(--landing-text)]">
              7. Security Inquiries & Contact
            </h2>
            <p className="text-sm text-[var(--landing-muted)]">
              Ask questions about this page or about data handling in{" "}
              <a
                href="https://github.com/JC-Coder/db-mover/issues"
                target="_blank"
                rel="noreferrer"
                className="text-[var(--landing-accent)] underline hover:opacity-80"
              >
                GitHub Issues
              </a>
              . Issues are public, so please{" "}
              <a
                href="https://github.com/JC-Coder/db-mover/security/advisories/new"
                target="_blank"
                rel="noreferrer"
                className="text-[var(--landing-accent)] underline hover:opacity-80"
              >
                report a security problem privately
              </a>{" "}
              instead.
            </p>
          </section>
        </div>
      </div>
    </ContentLayout>
  );
}
