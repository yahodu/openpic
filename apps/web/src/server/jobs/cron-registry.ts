/**
 * The cron registry — every scheduled job, as `vercel.json` schedules it
 * (OP-142 §5, ADR-1005 D4).
 *
 * Vercel is the only scheduler: a job whose `path`/`schedule` pair is missing
 * from `apps/web/vercel.json` never runs in production, and an entry whose route
 * file was deleted answers `404` forever — both silently. Nothing compared the
 * two lists before this registry existed; `cron-registry-conformance.test.ts`
 * compares them in both directions, so a typo on either side fails CI.
 */

/** One scheduled job. */
export interface CronJobRegistration {
  /** The job name the route passes to `defineCronJob({ name })`. */
  readonly name: string;
  /** The scheduled route. */
  readonly path: string;
  /** The five-field cron expression. */
  readonly schedule: string;
}

/** Every job `vercel.json` schedules, in the configuration's order. */
export const CRON_REGISTRY: readonly CronJobRegistration[] = [
  {
    name: "notification-fanout",
    path: "/api/v1/internal/cron/notification-fanout",
    schedule: "* * * * *",
  },
  {
    name: "notification-digest-flush",
    path: "/api/v1/internal/cron/notification-digest-flush",
    schedule: "*/5 * * * *",
  },
  {
    name: "notification-dispatch-retry",
    path: "/api/v1/internal/cron/notification-dispatch-retry",
    schedule: "*/5 * * * *",
  },
  {
    name: "quiet-hours-release",
    path: "/api/v1/internal/cron/quiet-hours-release",
    schedule: "*/15 * * * *",
  },
  { name: "pipeline-sweep", path: "/api/v1/internal/cron/pipeline-sweep", schedule: "*/2 * * * *" },
  {
    name: "pipeline-indexed-check",
    path: "/api/v1/internal/cron/pipeline-indexed-check",
    schedule: "*/5 * * * *",
  },
  {
    name: "upload-session-sweep",
    path: "/api/v1/internal/cron/upload-session-sweep",
    schedule: "10 * * * *",
  },
  {
    name: "event-window-sweep",
    path: "/api/v1/internal/cron/event-window-sweep",
    schedule: "0 * * * *",
  },
  {
    name: "retention-warnings",
    path: "/api/v1/internal/cron/retention-warnings",
    schedule: "30 2 * * *",
  },
  { name: "retention-purge", path: "/api/v1/internal/cron/retention-purge", schedule: "0 3 * * *" },
  {
    name: "usage-threshold-check",
    path: "/api/v1/internal/cron/usage-threshold-check",
    schedule: "15 * * * *",
  },
  {
    name: "invitation-expiry",
    path: "/api/v1/internal/cron/invitation-expiry",
    schedule: "20 * * * *",
  },
  {
    name: "account-deletion-purge",
    path: "/api/v1/internal/cron/account-deletion-purge",
    schedule: "45 3 * * *",
  },
  {
    name: "verification-nudge",
    path: "/api/v1/internal/cron/verification-nudge",
    schedule: "25 * * * *",
  },
  {
    name: "attendee-no-match-check",
    path: "/api/v1/internal/cron/attendee-no-match-check",
    schedule: "35 * * * *",
  },
  {
    name: "analytics-rollup",
    path: "/api/v1/internal/cron/analytics-rollup",
    schedule: "30 20 * * *",
  },
  {
    name: "counter-reconcile",
    path: "/api/v1/internal/cron/counter-reconcile",
    schedule: "0 21 * * *",
  },
  {
    name: "tenant-isolation-audit",
    path: "/api/v1/internal/cron/tenant-isolation-audit",
    schedule: "15 21 * * *",
  },
  { name: "dsr-sla-check", path: "/api/v1/internal/cron/dsr-sla-check", schedule: "45 2 * * *" },
];
