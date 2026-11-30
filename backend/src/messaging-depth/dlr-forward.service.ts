import { Injectable, Logger } from '@nestjs/common';
import { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';
import { KamexSqlboxRepository } from '../engine/kamex-sqlbox.repository';
import { PermanentJobError } from '../platform/job-registry';
import { JobsService } from '../platform/jobs.service';
import type { Actor } from './message-send.service';

/** One sweep of new DLR rows into forward attempts, then its own successor. */
export const DLR_FORWARD_POLL_JOB_TYPE = 'dlr.forward.poll';
export const DLR_FORWARD_POLL_MAX_ATTEMPTS = 3;
/** One HTTP call to one caller-supplied URL. */
export const DLR_FORWARD_JOB_TYPE = 'dlr.forward.dispatch';
/**
 * 12 attempts on the platform's exponential backoff spans a little over a
 * day, which is the 24 hours CPaaS asked us to keep trying for.
 */
export const DLR_FORWARD_MAX_ATTEMPTS = 12;

/**
 * 2026-11-30 (Ronnie's 5,000-number blasts: 1,043 receipts of 5,000 ever
 * reached CPaaS, at exactly one a second). Three things combined:
 *   1. the sweep read the NEWEST 200 receipts, so after a burst the older
 *      ones were never claimed at all;
 *   2. each receipt was its own queue job, and the platform job worker runs
 *      5 jobs every 5 s — one forward a second, whatever the load;
 *   3. the next sweep waited 30 s AFTER the previous one finished.
 * Now the sweep claims oldest-first from a watermark, forwards the pending
 * receipts itself FORWARD_CONCURRENCY at a time, and hands only FAILURES to
 * the job queue (which keeps their backoff and dead-letter). 5 s between sweeps.
 */
const POLL_INTERVAL_SECONDS = 5;
/** A receipt nobody collected within a week is not going to be collected. */
const SWEEP_LOOKBACK_SECONDS = 7 * 24 * 60 * 60;
/** Receipts read per page of the claim scan, and pages per sweep. */
const SWEEP_PAGE = 1000;
const SWEEP_MAX_PAGES = 5;
/**
 * The scan restarts this many sql_ids below the highest receipt already
 * claimed: a row whose sequence value was taken before a higher one but
 * committed after it is still seen. Re-reading claimed rows costs nothing —
 * the unique index turns them into no-ops.
 */
const WATERMARK_MARGIN = 500;
/** Pending receipts forwarded per sweep, and how many calls are in flight. */
const FORWARD_BATCH = 2000;
/** Calls in flight at once. 16 overran CPaaS: receipts of one bulk job all
 * bump the same counter row, and its 5 s receipt transaction expired (live,
 * 30 Nov). 4 by default; DLR_FORWARD_CONCURRENCY tunes it (1..32). */
const FORWARD_CONCURRENCY = Math.min(Math.max(Number(process.env.DLR_FORWARD_CONCURRENCY) || 4, 1), 32);
/** Retryable failures in a row (no success between) that mean "endpoint down". */
const DOWN_AFTER_FAILURES = 32;

/** What one forward attempt came to. */
export type ForwardOutcome =
  | { kind: 'delivered'; status: number }
  | { kind: 'refused'; reason: string }
  | { kind: 'dead_letter'; reason: string }
  /** Recorded as failed; a 4xx a retry cannot fix. */
  | { kind: 'permanent'; reason: string }
  /** Recorded as failed; worth retrying with backoff. */
  | { kind: 'retry'; reason: string };

export interface DlrForwardAttemptRow {
  id: string;
  engine_sql_id: string;
  dlr_mask: number | null;
  url_host: string | null;
  status: string;
  attempts: number;
}

/**
 * FORWARDS A DELIVERY RECEIPT TO THE URL THE CALLER SUBMITTED WITH THE MESSAGE.
 *
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * In a stock Kannel, `dlr-url` is fetched by **smsbox**, for messages smsbox
 * itself originated through its `sendsms` interface. JKANNEL does not submit
 * that way: it writes to `send_sms` and sqlbox injects into bearerbox. When
 * the receipt comes back it is routed to the box that originated the message —
 * sqlbox — which writes it to `sent_sms` and stops.
 *
 * So the URL was stored, perfectly intact, in a column no process ever read.
 * A caller watching for receipts saw nothing and had no way to tell that
 * from a carrier that never sent one. This is the missing fetcher.
 *
 * WHY THERE IS AN ALLOWLIST, AND WHY IT IS NOT OPTIONAL
 * ---------------------------------------------------------------------------
 * `dlr_url` is **attacker-controllable**. Anyone who can submit a message can
 * put any URL in it. A worker that loops over a database column and fetches
 * whatever it finds, from inside the private network, is a server-side
 * request forgery engine with a queue in front of it: `http://postgres:5432`,
 * a cloud metadata endpoint, another tenant's service.
 *
 * So a host that is not on the operator's list is never called. It is
 * recorded as `refused`, because a receipt silently dropped and a receipt
 * deliberately refused are different facts and the difference is what an
 * operator needs during an incident.
 */
@Injectable()
export class DlrForwardService {
  private readonly logger = new Logger(DlrForwardService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly sqlbox: KamexSqlboxRepository,
    private readonly jobs: JobsService,
  ) {}

  /**
   * Hosts a receipt may be forwarded to, from `DLR_FORWARD_ALLOWED_HOSTS`.
   *
   * Read per call rather than cached at construction: an operator adding a
   * host should not have to restart the API, and an env read per sweep
   * costs nothing.
   *
   * EMPTY MEANS FORWARD NOTHING, never "forward anything". A misconfigured or
   * missing variable must fail closed — the failure mode of the other choice
   * is the SSRF this list exists to prevent.
   */
  allowedHosts(): string[] {
    return (process.env.DLR_FORWARD_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean);
  }

  /**
   * Is this URL one we will call?
   *
   * Exact host match, no suffix matching: `evil-app.speedamobile.com.attacker
   * .test` ends with nothing we listed, but a naive `endsWith` check on
   * `speedamobile.com` would accept it.
   *
   * https only. A receipt URL carries a per-message token, and sending it in
   * clear is handing it to anyone on the path.
   */
  isAllowed(rawUrl: string): { allowed: boolean; host: string | null; reason?: string } {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return { allowed: false, host: null, reason: 'not a valid absolute URL' };
    }
    if (url.protocol !== 'https:')
      return { allowed: false, host: url.hostname, reason: `refusing ${url.protocol} — https only` };
    const host = url.hostname.toLowerCase();
    const allowed = this.allowedHosts();
    if (!allowed.length)
      return { allowed: false, host, reason: 'DLR_FORWARD_ALLOWED_HOSTS is empty' };
    if (!allowed.includes(host))
      return { allowed: false, host, reason: `host ${host} is not in DLR_FORWARD_ALLOWED_HOSTS` };
    return { allowed: true, host };
  }

  /**
   * The caller's URL with `%d` replaced by the receipt type, and nothing else
   * touched.
   *
   * Byte-for-byte on the rest is a requirement, not a nicety: the URL carries
   * a per-message HMAC token in `t=`, and re-encoding the query string would
   * change it and every forward would be rejected as unauthenticated.
   */
  substituteMask(rawUrl: string, dlrMask: number | null): string {
    return rawUrl.replace(/%d/g, String(dlrMask ?? 0));
  }

  /** Host only, for the ledger. The token never goes in the database. */
  private hostOf(rawUrl: string): string | null {
    try {
      return new URL(rawUrl).hostname.toLowerCase();
    } catch {
      return null;
    }
  }

  /** `t=…` masked. This string reaches logs, and the token is a credential. */
  static redact(rawUrl: string): string {
    return rawUrl.replace(/([?&]t=)[^&]*/gi, '$1***');
  }

  /**
   * Claim the DLR rows that have a `dlr_url` and no attempt row yet,
   * OLDEST FIRST from just below the highest receipt already claimed.
   *
   * The INSERT is `ON CONFLICT DO NOTHING` against the unique index, so two
   * sweeps racing — or two replicas — produce one attempt row and one
   * forward. The sweep does not need a lock; the index is the lock.
   */
  async sweep(actor: Actor): Promise<{ claimed: string[]; scanned: number }> {
    const probe = await this.sqlbox.probe();
    if (!probe.available) return { claimed: [], scanned: 0 };

    const watermark = await this.database.tenantTransaction(actor.tenantId, async (client) =>
      String(
        (
          await client.query<{ w: string | null }>(
            `SELECT max(engine_sql_id::bigint)::text w FROM dlr_forward_attempts
              WHERE tenant_id = $1 AND engine_sql_id ~ '^[0-9]+$'`,
            [actor.tenantId],
          )
        ).rows[0]?.w ?? '0',
      ),
    );
    const highest = BigInt(/^\d+$/.test(watermark) ? watermark : '0');
    let after = highest > BigInt(WATERMARK_MARGIN) ? highest - BigInt(WATERMARK_MARGIN) : 0n;
    const fromEpoch = Math.floor(Date.now() / 1000) - SWEEP_LOOKBACK_SECONDS;

    const claimed: string[] = [];
    let scanned = 0;
    for (let page = 0; page < SWEEP_MAX_PAGES; page += 1) {
      const rows = await this.sqlbox.listReceiptsWithUrl({ afterSqlId: after, fromEpoch, limit: SWEEP_PAGE });
      if (!rows.length) break;
      scanned += rows.length;
      const ids = await this.database.tenantTransaction(actor.tenantId, async (client) =>
        (
          await client.query<{ id: string }>(
            `INSERT INTO dlr_forward_attempts (tenant_id, engine_sql_id, dlr_mask, url_host)
             SELECT $1, r.sql_id, r.mask, r.host
               FROM unnest($2::text[], $3::int[], $4::text[]) AS r(sql_id, mask, host)
             ON CONFLICT (tenant_id, engine_sql_id) DO NOTHING
             RETURNING id`,
            [
              actor.tenantId,
              rows.map((row) => row.sqlId),
              rows.map((row) => row.dlrMask),
              rows.map((row) => this.hostOf(row.dlrUrl)),
            ],
          )
        ).rows.map((row) => row.id),
      );
      claimed.push(...ids);
      after = BigInt(rows[rows.length - 1].sqlId);
      if (rows.length < SWEEP_PAGE) break;
    }
    return { claimed, scanned };
  }

  /**
   * Forward every pending receipt (up to FORWARD_BATCH), oldest first,
   * FORWARD_CONCURRENCY at a time. A receipt that fails in a way worth
   * retrying gets ONE dispatch job, which carries the platform's backoff and
   * dead-letter from there; everything else ends here.
   *
   * ENDPOINT DOWN (CPaaS restarting, say): after DOWN_AFTER_FAILURES retryable
   * failures in a row with no success, the batch stops, the failed receipts go
   * back to `pending` with no job, and forwarding pauses with a growing
   * cool-down (10 s doubling to 5 min). Handing thousands of receipts to the
   * one-a-second job path is exactly the slowness this replaced.
   *
   * The claim bumps `attempts` under FOR UPDATE SKIP LOCKED, so a second
   * sweep running at the same moment takes different rows. A sweep that dies
   * mid-batch leaves its rows `pending` and the next one forwards them again:
   * at-least-once, which the receiving end (CPaaS) de-duplicates.
   */
  async forwardPending(
    actor: Actor,
    now: number = Date.now(),
  ): Promise<{ forwarded: number; retrying: number; ended: number; paused?: boolean }> {
    if (now < this.coolDownUntil) return { forwarded: 0, retrying: 0, ended: 0, paused: true };
    const records = await this.database.tenantTransaction(actor.tenantId, async (client) =>
      (
        await client.query<DlrForwardAttemptRow>(
          `UPDATE dlr_forward_attempts a SET attempts = a.attempts + 1
            WHERE a.id IN (
              SELECT id FROM dlr_forward_attempts
               WHERE tenant_id = $1 AND status = 'pending'
               ORDER BY created_at, id
               LIMIT $2
               FOR UPDATE SKIP LOCKED)
            RETURNING a.id, a.engine_sql_id, a.dlr_mask, a.url_host, a.status, a.attempts`,
          [actor.tenantId, FORWARD_BATCH],
        )
      ).rows,
    );
    const tally = { forwarded: 0, retrying: 0, ended: 0 };
    if (!records.length) return tally;

    const urls = new Map<string, string>();
    for (let start = 0; start < records.length; start += 500) {
      const chunk = await this.sqlbox.receiptUrls(
        records.slice(start, start + 500).map((record) => record.engine_sql_id),
      );
      for (const [id, url] of chunk) urls.set(id, url);
    }

    let next = 0;
    let failuresInARow = 0;
    let endpointDown = false;
    const toRetry: string[] = [];
    const worker = async () => {
      while (next < records.length && !endpointDown) {
        const record = records[next++];
        const outcome = await this.forwardRecord(
          actor,
          record,
          urls.get(record.engine_sql_id) ?? null,
          record.attempts,
        );
        if (outcome.kind === 'delivered') {
          tally.forwarded += 1;
          failuresInARow = 0;
        } else if (outcome.kind === 'retry') {
          toRetry.push(record.id);
          failuresInARow += 1;
          if (failuresInARow >= DOWN_AFTER_FAILURES) endpointDown = true;
        } else tally.ended += 1;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(FORWARD_CONCURRENCY, records.length) }, () => worker()),
    );

    if (endpointDown) {
      // Back to pending, no job: the next sweep after the cool-down tries
      // them again at full speed. Rows the batch never reached are still pending.
      await this.database.tenantTransaction(actor.tenantId, (client) =>
        client.query(
          `UPDATE dlr_forward_attempts SET status = 'pending'
            WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND status = 'failed'`,
          [actor.tenantId, toRetry],
        ),
      );
      this.coolDownMs = Math.min(this.coolDownMs ? this.coolDownMs * 2 : 10_000, 300_000);
      this.coolDownUntil = Date.now() + this.coolDownMs;
      this.logger.warn(
        `DLR forwarding paused ${this.coolDownMs / 1000}s: ${toRetry.length} receipts failed in a row ` +
          '(receiving end unreachable?); they stay pending',
      );
      return { ...tally, retrying: toRetry.length, paused: true };
    }
    this.coolDownMs = 0;
    for (const id of toRetry)
      await this.jobs.create(actor, {
        type: DLR_FORWARD_JOB_TYPE,
        input: { attemptId: id },
        // One dispatch per attempt row, forever.
        idempotencyKey: `dlr-forward:${id}`,
      });
    return { ...tally, retrying: toRetry.length };
  }

  /** Forwarding pause after the receiving end looked down (in-process). */
  private coolDownUntil = 0;
  private coolDownMs = 0;

  /**
   * One HTTP call for one receipt, with its ledger write. Never throws for an
   * outcome; the caller (the sweep or a dispatch job) decides what each means.
   */
  async forwardRecord(
    actor: Actor,
    record: DlrForwardAttemptRow,
    rawUrl: string | null,
    attempt: number,
  ): Promise<ForwardOutcome> {
    if (!rawUrl) {
      const reason = 'the engine row no longer carries a dlr_url';
      await this.complete(actor, record.id, 'dead_letter', attempt, null, reason);
      return { kind: 'dead_letter', reason };
    }
    const verdict = this.isAllowed(rawUrl);
    if (!verdict.allowed) {
      const reason = verdict.reason ?? 'refused';
      await this.complete(actor, record.id, 'refused', attempt, null, reason);
      // Recorded, not retried: an allowlist decision will not change on its
      // own, and burning a day of backoff on it hides the real finding.
      this.logger.warn(
        `DLR forward refused for engine row ${record.engine_sql_id}: ${reason} ` +
          `(${DlrForwardService.redact(rawUrl)})`,
      );
      return { kind: 'refused', reason };
    }

    const target = this.substituteMask(rawUrl, record.dlr_mask);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const response = await fetch(target, {
        method: 'GET',
        signal: controller.signal,
        // A receipt endpoint that redirects is a receipt endpoint that may
        // redirect somewhere the allowlist never approved.
        redirect: 'manual',
      });
      if (response.status >= 200 && response.status < 300) {
        await this.complete(actor, record.id, 'delivered', attempt, response.status, null);
        return { kind: 'delivered', status: response.status };
      }
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      await this.record(actor, record.id, attempt, response.status, `HTTP ${response.status}`);
      return retryable
        ? { kind: 'retry', reason: `HTTP ${response.status}` }
        : {
            kind: 'permanent',
            reason: `${DlrForwardService.redact(target)} answered HTTP ${response.status}`,
          };
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      await this.record(actor, record.id, attempt, null, message);
      return { kind: 'retry', reason: message };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Forward one receipt as a queue job — the RETRY path now; the sweep makes
   * the first attempt itself.
   *
   * Throws {@link PermanentJobError} for anything a retry cannot fix — a URL
   * that has gone, a host that is not allowlisted, a 4xx that is not 408 or
   * 429 — so the queue dead-letters it instead of spending a day of backoff
   * on a request that will be refused identically every time.
   */
  async dispatch(actor: Actor, attemptId: string, attempt: number): Promise<unknown> {
    const record = await this.database.tenantTransaction(actor.tenantId, async (client) =>
      (
        await client.query<DlrForwardAttemptRow>(
          'SELECT id, engine_sql_id, dlr_mask, url_host, status, attempts FROM dlr_forward_attempts WHERE id = $1',
          [attemptId],
        )
      ).rows[0],
    );
    if (!record) throw new PermanentJobError(`No DLR forward attempt ${attemptId}`);
    if (record.status === 'delivered') return { skipped: true, reason: 'already delivered' };

    const outcome = await this.forwardRecord(
      actor,
      record,
      await this.urlFor(record.engine_sql_id),
      attempt,
    );
    switch (outcome.kind) {
      case 'delivered':
        return { forwarded: true, status: outcome.status, host: record.url_host };
      case 'refused':
        throw new PermanentJobError(`Refused: ${outcome.reason}`);
      case 'dead_letter':
        throw new PermanentJobError('The engine row no longer carries a dlr_url');
      case 'permanent':
        throw new PermanentJobError(outcome.reason);
      default:
        throw new Error(outcome.reason);
    }
  }

  /** The URL as the engine stored it, read fresh rather than cached. */
  private async urlFor(engineSqlId: string): Promise<string | null> {
    // `rowIds`, not `foreignIds`: this is the DLR row's OWN key. Its
    // `foreign_id` is the SMSC's message id and would never match.
    const page = await this.sqlbox.list({ rowIds: [engineSqlId], direction: 'DLR', limit: 1 });
    const raw = page.items[0]?.raw as Record<string, unknown> | undefined;
    const url = raw?.dlr_url;
    return typeof url === 'string' && url ? url : null;
  }

  private async record(
    actor: Actor,
    attemptId: string,
    attempt: number,
    statusCode: number | null,
    error: string | null,
  ) {
    await this.database.tenantTransaction(actor.tenantId, async (client) => {
      await client.query(
        `UPDATE dlr_forward_attempts
            SET attempts = $2, last_status_code = $3, last_error = $4, status = 'failed'
          WHERE id = $1`,
        [attemptId, attempt, statusCode, error?.slice(0, 500) ?? null],
      );
    });
  }

  private async complete(
    actor: Actor,
    attemptId: string,
    status: 'delivered' | 'refused' | 'dead_letter',
    attempt: number,
    statusCode: number | null,
    error: string | null,
  ) {
    await this.database.tenantTransaction(actor.tenantId, async (client) => {
      await client.query(
        `UPDATE dlr_forward_attempts
            SET status = $2, attempts = $3, last_status_code = $4, last_error = $5,
                completed_at = now()
          WHERE id = $1`,
        [attemptId, status, attempt, statusCode, error?.slice(0, 500) ?? null],
      );
    });
  }

  /** Seconds between sweeps. The job queue's `next_attempt_at` is the clock. */
  pollIntervalSeconds(): number {
    return POLL_INTERVAL_SECONDS;
  }

  /**
   * Enqueues the next sweep, unless one is already queued or running.
   *
   * The "unless" is the whole point: without it a retried job would leave two
   * self-perpetuating chains running forever, each spawning its own
   * successor.
   *
   * `excludeJobId` is what makes the chain survive its own first hop. The
   * worker sets `status='running'` BEFORE invoking the handler and clears it
   * only after the handler returns, so a sweep calling this from inside its
   * own handler sees itself as in-flight and schedules nothing — and the
   * chain stops dead after one sweep. MO learned this the hard way; this is
   * the same fix, not a rediscovery.
   */
  async ensurePollScheduled(
    client: PoolClient,
    actor: Actor,
    delaySeconds: number,
    excludeJobId: string | null = null,
  ): Promise<boolean> {
    const inFlight = (
      await client.query(
        "SELECT 1 FROM api_jobs WHERE type=$1 AND status IN ('queued','running') " +
          'AND ($2::uuid IS NULL OR id <> $2::uuid) LIMIT 1',
        [DLR_FORWARD_POLL_JOB_TYPE, excludeJobId],
      )
    ).rows[0];
    if (inFlight) return false;
    await this.jobs.createOn(client, actor, {
      type: DLR_FORWARD_POLL_JOB_TYPE,
      input: {},
      runAt: delaySeconds > 0 ? new Date(Date.now() + delaySeconds * 1000) : null,
    });
    return true;
  }

  /**
   * One sweep, then the next one scheduled.
   *
   * `currentJobId` MUST be the id of the job running this sweep, or the chain
   * stops after one hop. It is optional only so a manual sweep can call this.
   *
   * The chain does not run at all while the allowlist is empty: with nowhere
   * approved to forward to there is nothing for it to do, and a poll every
   * thirty seconds that can only ever refuse is noise in the job history.
   */
  async runScheduledSweep(actor: Actor, currentJobId: string | null = null) {
    if (!this.allowedHosts().length)
      return { skipped: true as const, reason: 'DLR_FORWARD_ALLOWED_HOSTS is empty' };
    const result = await this.sweep(actor);
    const forwarding = await this.forwardPending(actor);
    const scheduled = await this.database.tenantTransaction(actor.tenantId, (client) =>
      this.ensurePollScheduled(client, actor, POLL_INTERVAL_SECONDS, currentJobId),
    );
    return { ...result, ...forwarding, nextSweepScheduled: scheduled };
  }
}
