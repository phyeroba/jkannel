import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';
import { Actor, assertCustomerExists, audit } from './customer-accounts.common';

export type SenderIdStatus = 'pending' | 'approved' | 'rejected';

export interface SenderIdRow {
  id: string;
  customer_id: string;
  sender_id: string;
  status: SenderIdStatus;
  reason: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface RequestSenderIdInput {
  senderId: string;
}

export interface ReviewSenderIdInput {
  status: 'approved' | 'rejected';
  reason?: string;
}

const SENDER_ID_COLUMNS =
  'id,customer_id,sender_id,status,reason,reviewed_by,reviewed_at,created_by,created_at,updated_at';

/**
 * Per-customer allowed sender IDs with an approval workflow (migration 026). A
 * sender ID is requested in 'pending' state and then moved to 'approved' or
 * 'rejected' by an operator; only 'approved' sender IDs should be honoured by
 * the send path. All access is tenant-scoped by row level security.
 */
@Injectable()
export class CustomerSenderIdsService {
  constructor(private readonly database: DatabaseService) {}

  /** Lists the customer's sender IDs (optionally filtered by status). */
  async list(actor: Actor, customerId: string, status?: SenderIdStatus): Promise<SenderIdRow[]> {
    return this.database.tenantTransaction(actor.tenantId, async (client) => {
      await assertCustomerExists(client, customerId);
      return (
        await client.query<SenderIdRow>(
          `SELECT ${SENDER_ID_COLUMNS} FROM sender_ids
            WHERE customer_id=$1 AND ($2::text IS NULL OR status=$2)
            ORDER BY sender_id`,
          [customerId, status ?? null],
        )
      ).rows;
    });
  }

  /** Requests a new sender ID for the customer (starts 'pending'). */
  async request(
    actor: Actor,
    customerId: string,
    input: RequestSenderIdInput,
  ): Promise<SenderIdRow> {
    return this.database
      .tenantTransaction(actor.tenantId, async (client) => {
        await assertCustomerExists(client, customerId);
        const row = (
          await client.query<SenderIdRow>(
            `INSERT INTO sender_ids(tenant_id,customer_id,sender_id,created_by)
               VALUES($1,$2,$3,$4) RETURNING ${SENDER_ID_COLUMNS}`,
            [actor.tenantId, customerId, input.senderId, actor.userId],
          )
        ).rows[0];
        await audit(client, actor, 'sender_id.requested', 'sender_id', row.id, null, row);
        return row;
      })
      .catch((error) => {
        if ((error as { code?: string }).code === '23505')
          throw new ConflictException('That sender ID is already registered for this customer');
        throw error;
      });
  }

  /**
   * Reviews a pending sender ID, approving or rejecting it. Only a 'pending'
   * sender ID may be reviewed; re-reviewing an already-decided one is rejected
   * so approval state transitions are explicit and auditable.
   */
  async review(
    actor: Actor,
    customerId: string,
    senderIdRowId: string,
    input: ReviewSenderIdInput,
  ): Promise<SenderIdRow> {
    if (input.status !== 'approved' && input.status !== 'rejected')
      throw new BadRequestException('status must be approved or rejected');
    return this.database.tenantTransaction(actor.tenantId, async (client) => {
      await assertCustomerExists(client, customerId);
      const old = (
        await client.query<SenderIdRow>(
          `SELECT ${SENDER_ID_COLUMNS} FROM sender_ids WHERE id=$1 AND customer_id=$2`,
          [senderIdRowId, customerId],
        )
      ).rows[0];
      if (!old) throw new NotFoundException('Sender ID not found');
      if (old.status !== 'pending')
        throw new ConflictException(`Sender ID is already ${old.status}`);
      const row = (
        await client.query<SenderIdRow>(
          `UPDATE sender_ids
              SET status=$3, reason=$4, reviewed_by=$5, reviewed_at=now(), updated_at=now()
            WHERE id=$1 AND customer_id=$2 RETURNING ${SENDER_ID_COLUMNS}`,
          [senderIdRowId, customerId, input.status, input.reason ?? null, actor.userId],
        )
      ).rows[0];
      await audit(
        client,
        actor,
        `sender_id.${input.status}`,
        'sender_id',
        row.id,
        old,
        row,
        input.reason,
      );
      return row;
    });
  }

  /**
   * 2026-11-28 (CPaaS: "a sender I approved fails with 403"). Registers a
   * sender ID as APPROVED for the calling API key's own customer, idempotently.
   *
   * The key holder is a platform that runs its own sender-ID approval (CPaaS
   * checks the paperwork and approves per organisation) and sends only names
   * it has approved. Before this, every name it approved also had to be typed
   * into this register by hand, and until someone did, every message under the
   * new name was refused here.
   *
   * - no row        → inserted 'approved' (audited `sender_id.registered`);
   * - 'approved'    → returned unchanged (no write, no audit);
   * - 'pending'     → approved (audited);
   * - 'rejected'    → 409: an operator's rejection here is never overridden by
   *                   a key.
   * Only the key's own customer is ever touched (the id comes from the key,
   * never the request).
   */
  async registerApprovedByKey(
    actor: Actor,
    customerId: string,
    senderId: string,
  ): Promise<{ row: SenderIdRow; created: boolean; changed: boolean }> {
    return this.database.tenantTransaction(actor.tenantId, async (client) => {
      await assertCustomerExists(client, customerId);
      const old = (
        await client.query<SenderIdRow & { deleted_at: string | null }>(
          `SELECT ${SENDER_ID_COLUMNS},deleted_at FROM sender_ids
            WHERE customer_id=$1 AND sender_id=$2 FOR UPDATE`,
          [customerId, senderId],
        )
      ).rows[0];
      const reason = 'approved by the API key holder (registered through the gateway)';
      if (!old) {
        // ON CONFLICT: two concurrent PUTs for the same new name both find no
        // row to lock; the loser must not surface a unique violation as a 500.
        const row = (
          await client.query<SenderIdRow>(
            `INSERT INTO sender_ids(tenant_id,customer_id,sender_id,status,reason,reviewed_by,reviewed_at,created_by)
               VALUES($1,$2,$3,'approved',$4,$5,now(),$5)
             ON CONFLICT (tenant_id, customer_id, sender_id) DO NOTHING
             RETURNING ${SENDER_ID_COLUMNS}`,
            [actor.tenantId, customerId, senderId, reason, actor.userId],
          )
        ).rows[0];
        if (row) {
          await audit(client, actor, 'sender_id.registered', 'sender_id', row.id, null, row, reason);
          return { row, created: true, changed: true };
        }
        // Lost the race: the other request's row is committed — read it and
        // apply the normal rules below.
        const raced = (
          await client.query<SenderIdRow & { deleted_at: string | null }>(
            `SELECT ${SENDER_ID_COLUMNS},deleted_at FROM sender_ids
              WHERE customer_id=$1 AND sender_id=$2 FOR UPDATE`,
            [customerId, senderId],
          )
        ).rows[0];
        if (!raced) throw new ConflictException(`Sender ID "${senderId}" could not be registered; retry`);
        return this.applyKeyRegistration(client, actor, customerId, senderId, raced, reason);
      }
      return this.applyKeyRegistration(client, actor, customerId, senderId, old, reason);
    });
  }

  /** The approved / pending / rejected rules for an EXISTING row (see registerApprovedByKey). */
  private async applyKeyRegistration(
    client: PoolClient,
    actor: Actor,
    customerId: string,
    senderId: string,
    old: SenderIdRow & { deleted_at: string | null },
    reason: string,
  ): Promise<{ row: SenderIdRow; created: boolean; changed: boolean }> {
    {
      if (old.status === 'rejected')
        throw new ConflictException(
          `Sender ID "${senderId}" was rejected by an operator${old.reason ? `: ${old.reason}` : ''}`,
        );
      if (old.status === 'approved' && !old.deleted_at) {
        const { deleted_at: _d, ...row } = old;
        return { row, created: false, changed: false };
      }
      const row = (
        await client.query<SenderIdRow>(
          `UPDATE sender_ids
              SET status='approved', reason=$3, reviewed_by=$4, reviewed_at=now(),
                  deleted_at=NULL, updated_at=now()
            WHERE id=$1 AND customer_id=$2 RETURNING ${SENDER_ID_COLUMNS}`,
          [old.id, customerId, reason, actor.userId],
        )
      ).rows[0];
      await audit(client, actor, 'sender_id.registered', 'sender_id', row.id, old, row, reason);
      return { row, created: false, changed: true };
    }
  }

  /** Removes a sender ID registration. */
  async remove(actor: Actor, customerId: string, senderIdRowId: string): Promise<void> {
    return this.database.tenantTransaction(actor.tenantId, async (client) => {
      await assertCustomerExists(client, customerId);
      const deleted = (
        await client.query<{ id: string }>(
          'DELETE FROM sender_ids WHERE id=$1 AND customer_id=$2 RETURNING id',
          [senderIdRowId, customerId],
        )
      ).rows[0];
      if (!deleted) throw new NotFoundException('Sender ID not found');
      await audit(client, actor, 'sender_id.deleted', 'sender_id', deleted.id, null, null);
    });
  }
}
