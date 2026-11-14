import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { PermissionsGuard, RequirePermissions } from '../security/permissions.guard';
import { KamexSqlboxRepository, parseMessagePriority } from '../engine/kamex-sqlbox.repository';
import { DatabaseService } from '../database/database.service';
import { KamexAdapter } from '../engine/kamex.adapter';
import { BindState, isHealthy, toBindState } from '../monitoring-depth/engine-bind-state';
import { MessageSendService } from '../messaging-depth/message-send.service';
import { ApiKeyAuthGuard, GatewayRequest } from './api-key-auth.guard';
import { GatewayAuditInterceptor } from './gateway-audit.interceptor';
import { GATEWAY_SCOPES } from './gateway-scopes';

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.trim())
    throw new BadRequestException(`${name} is required`);
  return value.trim();
};

const optionalText = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/**
 * Returns null rather than undefined: the value is passed straight to a
 * `$n::uuid IS NULL` guard, and an explicit null is what makes that guard mean
 * "no filter" without depending on how the driver coerces undefined.
 */
const optionalUuid = (value: unknown, name: string): string | null => {
  const candidate = optionalText(value);
  if (candidate === undefined) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate))
    throw new BadRequestException(`${name} must be a UUID`);
  return candidate;
};

const boundedInt = (value: unknown, name: string, min: number, max: number, fallback: number) => {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new BadRequestException(`${name} must be an integer between ${min} and ${max}`);
  return parsed;
};

/** Longest single-submit body we accept (10 concatenated GSM-7 parts). */
const MAX_TEXT_LENGTH = 1530;

/**
 * The gateway's business API: message submission and message/decision reads,
 * authenticated by API KEY and gated on the key's SCOPES.
 *
 * This closes gap G9. Previously `ApiKeyAuthGuard` protected exactly one route
 * — `GET /gateway/whoami`, an echo endpoint that carried no `PermissionsGuard`
 * — so no business function was reachable by API key and no scope was enforced
 * anywhere in the product. The rate limiter, IP allowlist and expiry machinery
 * were policing nothing of consequence.
 *
 * The guard stack is the whole mechanism:
 *   - {@link ApiKeyAuthGuard} resolves the key -> tenant/customer, applies
 *     expiry, the IP allowlist and the per-key rate limit, and publishes the
 *     key's scopes as the request principal's permissions;
 *   - {@link PermissionsGuard} then enforces `@RequirePermissions(<scope>)`, so
 *     a key without `sms.send` gets a 403 and never reaches the send path;
 *   - {@link GatewayAuditInterceptor} records the outcome and duration.
 *
 * CUSTOMER IDENTITY. `api_keys.customer_id` (migration 033) is the customer the
 * key submits for; it is passed to the send path, which enforces that
 * customer's quota, credit, approved sender IDs and route bindings inside the
 * same transaction as the send. A key with no customer submits as the tenant,
 * with no entitlements to consume — the pre-existing behaviour.
 */
@Controller('gateway')
@UseGuards(ApiKeyAuthGuard, PermissionsGuard)
@UseInterceptors(GatewayAuditInterceptor)
export class GatewayMessagingController {
  constructor(
    private readonly send: MessageSendService,
    private readonly sqlbox: KamexSqlboxRepository,
    private readonly database: DatabaseService,
    private readonly engine: KamexAdapter,
  ) {}

  private tenantId(request: GatewayRequest): string {
    return request.gatewayClient!.tenantId;
  }

  /**
   * The caller's `foreignId` → the engine row ids it became.
   *
   * `message_route_decisions` is the only place a submitted id survives:
   * `foreign_id` is what the caller sent and `message_ref` is the
   * `send_sms.sql_id` the engine gave it. Scoped to the key's customer so a
   * key cannot probe another customer's ids, and tenant-scoped by the
   * transaction, so row-level security applies.
   *
   * Returns `undefined` when no id was asked for, and `[]` when one was
   * asked for and nothing matched — the two must stay distinguishable, or an
   * unknown id would return the entire register.
   */
  private async resolveForeignId(
    request: GatewayRequest,
    foreignId: string | undefined,
  ): Promise<string[] | undefined> {
    if (!foreignId) return undefined;
    const customerId = request.gatewayClient!.customerId;
    return this.database.tenantTransaction(this.tenantId(request), async (client) => {
      const result = await client.query<{ message_ref: string | null }>(
        `SELECT message_ref FROM message_route_decisions
          WHERE foreign_id = $1 AND ($2::uuid IS NULL OR customer_id = $2::uuid)
            AND message_ref IS NOT NULL`,
        [foreignId, customerId],
      );
      return result.rows.map((row) => String(row.message_ref));
    });
  }

  /** Engine SMSC ids the key's tenant owns, for scoping SQLBox reads. */
  private async smscScope(request: GatewayRequest): Promise<string[]> {
    return this.database.tenantTransaction(this.tenantId(request), async (client) =>
      (
        await client.query<{ engine_id: string }>('SELECT engine_id FROM smsc_definitions')
      ).rows.map((row) => row.engine_id),
    );
  }

  /**
   * Submit one message.
   *
   * `smscId` is OPTIONAL and normally omitted: the routing engine picks the
   * bind from the tenant's deployed routes and live bind health, and the
   * decision is recorded. Supplying it pins the bind (still validated against
   * the tenant's own SMSCs).
   *
   * `priority` is an optional integer 0 (bulk) to 3 (highest) reaching
   * `send_sms.priority`, which orders bearerbox's per-SMSC outbound queue.
   * Omitted means no preference and is NOT equivalent to 0. Because it orders a
   * QUEUE, it is only observable under backlog — an idle bind drains in
   * sub-second time and sends in arrival order regardless.
   */
  @Post('messages')
  @RequirePermissions(GATEWAY_SCOPES.smsSend)
  async submit(@Req() request: GatewayRequest, @Body() body: Record<string, unknown> = {}) {
    const client = request.gatewayClient!;
    const message = text(body.text, 'text');
    if (message.length > MAX_TEXT_LENGTH)
      throw new BadRequestException(`text must be at most ${MAX_TEXT_LENGTH} characters`);
    return this.send.send(
      { tenantId: client.tenantId, userId: client.userId },
      {
        sender: text(body.sender, 'sender'),
        receiver: text(body.receiver, 'receiver'),
        text: message,
        smscId: optionalText(body.smscId) ?? null,
        dlrUrl: optionalText(body.dlrUrl),
        dlrMask:
          body.dlrMask === undefined || body.dlrMask === null
            ? undefined
            : boundedInt(body.dlrMask, 'dlrMask', 0, 31, 31),
        foreignId: optionalText(body.foreignId),
        // Never taken from the body: a client cannot submit as another customer.
        customerId: client.customerId,
        channel: 'api',
        reference: optionalText(body.reference) ?? null,
        operator: optionalText(body.operator) ?? null,
        priority: parseMessagePriority(body.priority),
      },
    );
  }

  /**
   * Message history for the key's tenant.
   *
   * `?foreignId=` returns the message submitted with that id, or an empty
   * page. That is the pre-retry duplicate check: empty means "never
   * accepted, safe to retry"; a row means "already in flight, do not".
   */
  @Get('messages')
  @RequirePermissions(GATEWAY_SCOPES.smsRead)
  async messages(@Req() request: GatewayRequest, @Query() query: Record<string, unknown> = {}) {
    const probe = await this.sqlbox.probe();
    if (!probe.available)
      return {
        items: [],
        nextCursor: null,
        source: { status: 'unavailable', code: 'SQLBOX_NOT_AVAILABLE', message: probe.evidence },
      };
    const page = await this.sqlbox.list({
      limit: boundedInt(query.limit, 'limit', 1, 200, 50),
      cursor: query.cursor
        ? boundedInt(query.cursor, 'cursor', 1, Number.MAX_SAFE_INTEGER, 0)
        : undefined,
      deliveryStatus: typeof query.status === 'string' ? query.status : undefined,
      /*
       * The caller's own id, for a duplicate check before a retry.
       *
       * IT CANNOT BE A FILTER ON `foreign_id`, which is what this was when
       * it shipped and why it never matched. `sqlbox_pgsql` stamps
       * `foreign_id` itself: the originating `send_sms.sql_id` on an MT row,
       * the SMSC's own message id on a DLR row. A caller's id is never in
       * that column — verified on production, where zero rows out of the
       * whole table contain one.
       *
       * It is resolved here instead, through `message_route_decisions`,
       * which records the submitted id against the engine row it became.
       * `undefined` means no filter; an empty array means "resolved, and
       * nothing matched", which must return an empty page rather than the
       * whole register.
       */
      foreignIds: await this.resolveForeignId(request, optionalText(query.foreignId)),
      allowedSmscIds: await this.smscScope(request),
    });
    return { ...page, source: { status: 'available', type: 'kamex-sqlbox' } };
  }

  /**
   * Why a message went out on the carrier it did — the recorded routing
   * decision, including the strategy, whether the fallback was taken and the
   * full selector trace.
   *
   * Also why a message did NOT go out: when a content rule blocked it, the
   * decision carries `content_rule_id` / `content_rule_name`. Pass
   * `?contentRuleId=` to list everything one rule stopped.
   */
  @Get('routing-decisions')
  @RequirePermissions(GATEWAY_SCOPES.routingRead)
  async decisions(@Req() request: GatewayRequest, @Query() query: Record<string, unknown> = {}) {
    const limit = boundedInt(query.limit, 'limit', 1, 200, 50);
    const offset = boundedInt(query.offset, 'offset', 0, 5_000_000, 0);
    const messageRef = optionalText(query.messageRef) ?? null;
    const contentRuleId = optionalUuid(query.contentRuleId, 'contentRuleId');
    const customerId = request.gatewayClient!.customerId;
    return this.database.tenantTransaction(this.tenantId(request), async (db) => {
      const result = await db.query(
        // content_rule_id / content_rule_name are selected because a content
        // rule is one of the reasons a message does NOT go out, and this is the
        // only read over this table. Without them the rule that blocked a
        // message could only be recovered by parsing the prose `reason`, which
        // is exactly the string-scraping this table exists to replace.
        // `contentRuleId` is also filterable, so "everything rule X blocked" is
        // a query rather than a scan.
        `SELECT id::text, message_ref, foreign_id, channel, sender, destination, route_id::text,
                route_name, strategy, smsc_id, requested_smsc_id, fallback_used, outcome, reason,
                content_rule_id::text, content_rule_name,
                candidates_considered, trace, created_at, count(*) OVER() AS __total
           FROM message_route_decisions
          WHERE ($1::text IS NULL OR message_ref = $1)
            AND ($2::uuid IS NULL OR customer_id = $2::uuid)
            AND ($5::uuid IS NULL OR content_rule_id = $5::uuid)
          ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
        [messageRef, customerId, limit, offset, contentRuleId],
      );
      const total = result.rows.length ? Number(result.rows[0].__total) : 0;
      return {
        items: result.rows.map(({ __total, ...row }) => row),
        total,
        limit,
        offset,
      };
    });
  }

  /**
   * Bind health of the key's own SMSCs (2026-11-14, for CPaaS's daily digest:
   * "is the carrier connection up?").
   *
   * Read-only and TENANT-scoped (not customer-scoped): the SMSCs the key's
   * tenant has in service — `smsc_definitions` rows that are deployed, active
   * or degraded — are listed. One that is in service but ABSENT from a
   * readable engine listing is reported `disconnected` (the same rule as
   * `observeBind`): a bind that vanished must not read as "nothing wrong".
   * States use the normalised Ch.22 vocabulary ({@link toBindState});
   * anything unrecognised is `unknown`, never `bound`.
   *
   * When the engine cannot be read the list is empty and `source.status`
   * says so. Only that status crosses to the key holder: the adapter's detail
   * text is operator guidance (credential names, admin-port behaviour) and is
   * replaced by a fixed sentence. Needs `sms.send`, which every sending key
   * already has: a sender may know whether its own route is up.
   */
  @Get('binds')
  @RequirePermissions(GATEWAY_SCOPES.smsSend)
  async binds(@Req() request: GatewayRequest): Promise<{
    observedAt: string;
    source: { status: 'ok' | 'degraded' | 'unavailable'; detail: string };
    binds: { engineId: string; name: string; state: BindState; healthy: boolean }[];
  }> {
    const [snapshot, owned] = await Promise.all([
      this.engine.queueSnapshot(),
      this.database.tenantTransaction(this.tenantId(request), async (client) =>
        (
          await client.query<{ engine_id: string; name: string | null }>(
            `SELECT engine_id, name FROM smsc_definitions
              WHERE lifecycle_state IN ('deployed','active','degraded')`,
          )
        ).rows,
      ),
    ]);
    const source = {
      status: snapshot.source.status,
      detail:
        snapshot.source.status === 'ok'
          ? 'engine status read'
          : 'the engine status could not be read; bind states are unknown',
    };
    if (snapshot.source.status !== 'ok') return { observedAt: snapshot.observedAt, source, binds: [] };
    const seen = new Map<string, (typeof snapshot.binds)[number]>();
    for (const b of snapshot.binds) if (!seen.has(b.engineId)) seen.set(b.engineId, b);
    return {
      observedAt: snapshot.observedAt,
      source,
      binds: owned.map((row) => {
        const live = seen.get(row.engine_id);
        const state: BindState = live ? toBindState(live.status) : 'disconnected';
        return {
          engineId: row.engine_id,
          // The definition name or engine id, never the engine's own label:
          // that reads "SMPP:host:port:<system-id>:", the SMPP login.
          name: row.name ?? row.engine_id,
          state,
          healthy: isHealthy(state),
        };
      }),
    };
  }
}
