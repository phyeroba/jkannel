import { BadRequestException, ConflictException, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../security/permissions.guard';
import { CustomerSenderIdsService } from '../customers-depth/customer-sender-ids.service';
import { GatewaySenderIdsController } from './gateway-sender-ids.controller';
import { GATEWAY_SCOPES } from './gateway-scopes';

const CUSTOMER = 'f1c61448-9134-4318-8cf9-197532706188';

function requestFor(scopes: string[], customerId: string | null = CUSTOMER) {
  const client = { apiKeyId: 'key-1', keyPrefix: 'abcd', tenantId: '7', userId: 'user-1', scopes, allowedIps: [], rateLimit: null, customerId };
  return {
    headers: {},
    gatewayClient: client,
    principal: { tenantId: '7', userId: 'user-1', sessionId: 'apikey:key-1', username: 'apikey:abcd', roles: [], permissions: scopes },
  } as any;
}

/** Mock DB client for registerApprovedByKey: `existing` is the row the SELECT … FOR UPDATE finds. */
function serviceWith(existing?: any) {
  const calls: Array<{ sql: string; params: any[] }> = [];
  const client = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('FROM customers WHERE id=')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('FOR UPDATE')) return { rows: existing ? [existing] : [] };
      if (sql.startsWith('INSERT INTO sender_ids'))
        return { rows: [{ id: 'new', customer_id: params[1], sender_id: params[2], status: 'approved' }] };
      if (sql.startsWith('UPDATE sender_ids')) return { rows: [{ ...existing, status: 'approved', reason: params[2] }] };
      return { rows: [] };
    }),
  };
  const db: any = { tenantTransaction: (_t: string, w: any) => w(client) };
  return { service: new CustomerSenderIdsService(db), calls };
}

describe('GatewaySenderIdsController (2026-11-28: CPaaS registers the senders it approved)', () => {
  it('needs the senders.register scope — a plain sending key is refused', () => {
    const guard = new PermissionsGuard(new Reflector());
    const ctx = (req: unknown) =>
      ({
        switchToHttp: () => ({ getRequest: () => req }),
        getHandler: () => GatewaySenderIdsController.prototype.register,
        getClass: () => GatewaySenderIdsController,
      }) as unknown as ExecutionContext;
    expect(() => guard.canActivate(ctx(requestFor([GATEWAY_SCOPES.smsSend])))).toThrow(ForbiddenException);
    expect(guard.canActivate(ctx(requestFor([GATEWAY_SCOPES.sendersRegister])))).toBe(true);
  });

  it('a new name is inserted APPROVED for the key\'s own customer, and audited', async () => {
    const { service, calls } = serviceWith();
    const out = await new GatewaySenderIdsController(service).register(requestFor([]), 'URA');
    expect(out).toEqual({ senderId: 'URA', status: 'approved', created: true, changed: true });
    const insert = calls.find((c) => c.sql.startsWith('INSERT INTO sender_ids'))!;
    expect(insert.params[1]).toBe(CUSTOMER);
    expect(calls.some((c) => c.sql.startsWith('INSERT INTO audit_log') && c.params[2] === 'sender_id.registered')).toBe(true);
  });

  it('an already-approved name is returned unchanged (no write, no audit)', async () => {
    const { service, calls } = serviceWith({ id: 's1', customer_id: CUSTOMER, sender_id: 'BULKSMS', status: 'approved', deleted_at: null });
    const out = await new GatewaySenderIdsController(service).register(requestFor([]), 'BULKSMS');
    expect(out).toMatchObject({ created: false, changed: false, status: 'approved' });
    expect(calls.some((c) => /^(INSERT|UPDATE)/.test(c.sql))).toBe(false);
  });

  it('a pending name is approved', async () => {
    const { service, calls } = serviceWith({ id: 's1', customer_id: CUSTOMER, sender_id: 'NEWCO', status: 'pending', deleted_at: null });
    const out = await new GatewaySenderIdsController(service).register(requestFor([]), 'NEWCO');
    expect(out).toMatchObject({ changed: true, status: 'approved' });
    expect(calls.some((c) => c.sql.startsWith('UPDATE sender_ids'))).toBe(true);
  });

  it('an operator\'s rejection is never overridden by a key (409)', async () => {
    const { service } = serviceWith({ id: 's1', customer_id: CUSTOMER, sender_id: 'BADCO', status: 'rejected', reason: 'brand dispute', deleted_at: null });
    await expect(new GatewaySenderIdsController(service).register(requestFor([]), 'BADCO')).rejects.toThrow(ConflictException);
  });

  it('a key with no customer, or a malformed name, is a 400', async () => {
    const { service } = serviceWith();
    const c = new GatewaySenderIdsController(service);
    await expect(c.register(requestFor([], null), 'URA')).rejects.toThrow(BadRequestException);
    await expect(c.register(requestFor([]), 'WAYTOOLONGNAME')).rejects.toThrow(BadRequestException);
    await expect(c.register(requestFor([]), 'bad;name')).rejects.toThrow(BadRequestException);
  });
});

describe('registerApprovedByKey race (2026-11-29 review)', () => {
  it('two PUTs for the same new name: the loser reads the winner\'s row instead of failing', async () => {
    let selects = 0;
    const client = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM customers WHERE id=')) return { rows: [{ '?column?': 1 }] };
        if (sql.includes('FOR UPDATE')) {
          selects += 1;
          return { rows: selects === 1 ? [] : [{ id: 's1', customer_id: CUSTOMER, sender_id: 'URA', status: 'approved', deleted_at: null }] };
        }
        if (sql.startsWith('INSERT INTO sender_ids')) return { rows: [] }; // ON CONFLICT DO NOTHING
        return { rows: [] };
      }),
    };
    const db: any = { tenantTransaction: (_t: string, w: any) => w(client) };
    const out = await new GatewaySenderIdsController(new CustomerSenderIdsService(db)).register(requestFor([]), 'URA');
    expect(out).toEqual({ senderId: 'URA', status: 'approved', created: false, changed: false });
  });
});
