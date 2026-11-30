import { DlrForwardService } from './dlr-forward.service';

/**
 * The allowlist is the part of this component that must not be wrong.
 *
 * `dlr_url` is attacker-controllable: anyone who can submit a message can put
 * any URL in it. A worker that fetches whatever it finds in that column, from
 * inside the private network, is a server-side request forgery engine with a
 * job queue in front of it. These tests are the guard on that.
 */
describe('DLR forwarding — the allowlist', () => {
  const service = new DlrForwardService({} as never, {} as never, {} as never);
  const withHosts = (value: string | undefined, run: () => void) => {
    const previous = process.env.DLR_FORWARD_ALLOWED_HOSTS;
    if (value === undefined) delete process.env.DLR_FORWARD_ALLOWED_HOSTS;
    else process.env.DLR_FORWARD_ALLOWED_HOSTS = value;
    try {
      run();
    } finally {
      if (previous === undefined) delete process.env.DLR_FORWARD_ALLOWED_HOSTS;
      else process.env.DLR_FORWARD_ALLOWED_HOSTS = previous;
    }
  };

  it('fails CLOSED when the allowlist is unset', () => {
    withHosts(undefined, () => {
      expect(service.isAllowed('https://app.speedamobile.com/x').allowed).toBe(false);
    });
  });

  it('fails closed when the allowlist is empty', () => {
    withHosts('   ', () => {
      expect(service.isAllowed('https://app.speedamobile.com/x').allowed).toBe(false);
    });
  });

  it('allows an exact host that is listed', () => {
    withHosts('app.speedamobile.com', () => {
      expect(service.isAllowed('https://app.speedamobile.com/msg/v1/x?dlr=%d').allowed).toBe(true);
    });
  });

  it('does not accept a host that merely ends with a listed one', () => {
    // The whole point: `endsWith` would let this through.
    withHosts('speedamobile.com', () => {
      const verdict = service.isAllowed('https://speedamobile.com.attacker.test/x');
      expect(verdict.allowed).toBe(false);
    });
  });

  it('refuses the private network even when something is listed', () => {
    withHosts('app.speedamobile.com', () => {
      for (const url of [
        'http://169.254.169.254/latest/meta-data/',
        'http://postgres:5432/',
        'https://10.0.0.5/internal',
        'http://localhost/admin',
      ])
        expect(service.isAllowed(url).allowed).toBe(false);
    });
  });

  it('refuses plain http even for a listed host, because the URL carries a token', () => {
    withHosts('app.speedamobile.com', () => {
      const verdict = service.isAllowed('http://app.speedamobile.com/x?t=secret');
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toContain('https only');
    });
  });

  it('refuses a value that is not a URL at all', () => {
    withHosts('app.speedamobile.com', () => {
      expect(service.isAllowed('not a url').allowed).toBe(false);
    });
  });
});

describe('DLR forwarding — the substitution', () => {
  const service = new DlrForwardService({} as never, {} as never, {} as never);

  it('replaces %d with the receipt type and touches nothing else', () => {
    const url =
      'https://app.speedamobile.com/msg/v1/webhooks/dlr/jkannel/msg_01ABC?dlr=%d&t=7beb13c0';
    expect(service.substituteMask(url, 8)).toBe(
      'https://app.speedamobile.com/msg/v1/webhooks/dlr/jkannel/msg_01ABC?dlr=8&t=7beb13c0',
    );
  });

  it('leaves the token byte-for-byte, because it is an HMAC over the URL', () => {
    const token = 'A%2Bb-c_d.e~f';
    const out = service.substituteMask(`https://h/x?dlr=%d&t=${token}`, 1);
    // Re-encoding `%2B` to `%252B` or decoding it to `+` would break every
    // signature check at the far end.
    expect(out).toContain(`t=${token}`);
  });

  it('writes a 0 rather than leaving %d literal when the mask is missing', () => {
    expect(service.substituteMask('https://h/x?dlr=%d', null)).toBe('https://h/x?dlr=0');
  });
});

describe('DLR forwarding — what reaches the log', () => {
  it('masks the token', () => {
    const url = 'https://app.speedamobile.com/x?dlr=8&t=7beb13c09534a2960ef4f2924b95d50b';
    const redacted = DlrForwardService.redact(url);
    expect(redacted).toContain('t=***');
    expect(redacted).not.toContain('7beb13c0');
    // Everything that is not the credential stays readable.
    expect(redacted).toContain('dlr=8');
  });
});

/**
 * The poll chain. MO lost its chain once by not excluding the running job
 * from its own in-flight check; this is the same trap and the same guard.
 */
describe('DLR forwarding — the poll chain', () => {
  const makeService = (inFlightRows: unknown[]) => {
    const created: unknown[] = [];
    const client = {
      query: jest.fn(async (_sql: string, _params?: unknown[]) => ({ rows: inFlightRows })),
    };
    const database = {
      tenantTransaction: async (_tenant: string, run: (c: unknown) => unknown) => run(client),
    };
    const jobs = { createOn: jest.fn(async (_c, _a, value) => created.push(value)) };
    return {
      service: new DlrForwardService(database as never, {} as never, jobs as never),
      client,
      jobs,
      created,
    };
  };

  it('excludes the running job from its own in-flight check', async () => {
    const { service, client, jobs } = makeService([]);
    await service.ensurePollScheduled(client as never, { tenantId: '1', userId: 'u' }, 30, 'job-1');
    // Without the exclusion the sweep sees ITSELF as in-flight (the worker
    // marks it running before calling the handler) and schedules nothing.
    expect(client.query.mock.calls[0][1]).toEqual(['dlr.forward.poll', 'job-1']);
    expect(jobs.createOn).toHaveBeenCalled();
  });

  it('does not start a second chain when one is already queued', async () => {
    const { service, jobs, client } = makeService([{ '?column?': 1 }]);
    const scheduled = await service.ensurePollScheduled(
      client as never,
      { tenantId: '1', userId: 'u' },
      30,
      null,
    );
    expect(scheduled).toBe(false);
    expect(jobs.createOn).not.toHaveBeenCalled();
  });

  it('does not sweep at all while nothing is allowlisted', async () => {
    const previous = process.env.DLR_FORWARD_ALLOWED_HOSTS;
    delete process.env.DLR_FORWARD_ALLOWED_HOSTS;
    try {
      const { service, jobs } = makeService([]);
      const outcome = await service.runScheduledSweep({ tenantId: '1', userId: 'u' }, 'job-1');
      // A poll every thirty seconds that can only ever refuse is noise.
      expect(outcome).toEqual({
        skipped: true,
        reason: 'DLR_FORWARD_ALLOWED_HOSTS is empty',
      });
      expect(jobs.createOn).not.toHaveBeenCalled();
    } finally {
      if (previous !== undefined) process.env.DLR_FORWARD_ALLOWED_HOSTS = previous;
    }
  });
});

/**
 * The bug this guards against actually happened: the forwarder looked every
 * receipt up by `foreign_id` while holding a `sql_id`, found nothing, and
 * dead-lettered all four of CPaaS's receipts on the first run. A DLR row's
 * `foreign_id` is the SMSC's message id; its `sql_id` is its own key. Two
 * id spaces, and one option name covering both is what hid it.
 */
describe('DLR forwarding — looks a receipt up by its own key', () => {
  it('filters sql_id, not foreign_id', async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const sqlbox = {
      list: async (options: Record<string, unknown>) => {
        calls.push({ sql: JSON.stringify(options), params: [] });
        return { items: [] };
      },
    };
    const service = new DlrForwardService({} as never, sqlbox as never, {} as never);
    // `urlFor` is private; dispatch is the only way in, and it reads the
    // attempt row first — so assert on the option the repository is handed.
    await (service as unknown as { urlFor(id: string): Promise<string | null> }).urlFor('97');
    const options = JSON.parse(calls[0].sql);
    expect(options.rowIds).toEqual(['97']);
    expect(options.foreignIds).toBeUndefined();
  });
});

/**
 * 2026-11-30 — Ronnie's 5,000-number blasts: only 1,043 receipts reached
 * CPaaS, at one a second, because the sweep read the NEWEST 200 and each
 * receipt was its own 1/s queue job. These pin the replacement.
 */
describe('DLR forwarding — oldest first, forwarded in parallel', () => {
  const actor = { tenantId: '1', userId: 'u' };
  const withHosts = async (run: () => Promise<void>) => {
    const previous = process.env.DLR_FORWARD_ALLOWED_HOSTS;
    process.env.DLR_FORWARD_ALLOWED_HOSTS = 'app.speedamobile.com';
    try {
      await run();
    } finally {
      if (previous === undefined) delete process.env.DLR_FORWARD_ALLOWED_HOSTS;
      else process.env.DLR_FORWARD_ALLOWED_HOSTS = previous;
    }
  };

  function harness(opts: { watermark?: string | null; pages?: { sqlId: string }[][]; pending?: string[] }) {
    const queries: { sql: string; params: unknown[] }[] = [];
    const client = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('max(engine_sql_id::bigint)')) return { rows: [{ w: opts.watermark ?? null }] };
        if (sql.includes('INSERT INTO dlr_forward_attempts'))
          return { rows: (params[1] as string[]).map((id) => ({ id: `att-${id}` })) };
        if (sql.includes('UPDATE dlr_forward_attempts a SET attempts'))
          return {
            rows: (opts.pending ?? []).map((sqlId) => ({
              id: `att-${sqlId}`,
              engine_sql_id: sqlId,
              dlr_mask: 8,
              url_host: 'app.speedamobile.com',
              status: 'pending',
              attempts: 1,
            })),
          };
        return { rows: [] };
      }),
    };
    const database = { tenantTransaction: async (_t: string, run: (c: unknown) => unknown) => run(client) };
    const pages = [...(opts.pages ?? [])];
    const listCalls: Record<string, unknown>[] = [];
    const sqlbox = {
      probe: async () => ({ available: true }),
      listReceiptsWithUrl: jest.fn(async (o: Record<string, unknown>) => {
        listCalls.push(o);
        return (pages.shift() ?? []).map((r) => ({ sqlId: r.sqlId, dlrUrl: `https://app.speedamobile.com/x/${r.sqlId}?dlr=%d&t=k`, dlrMask: 8 }));
      }),
      receiptUrls: jest.fn(async (ids: string[]) => new Map(ids.map((id) => [id, `https://app.speedamobile.com/x/${id}?dlr=%d&t=k`]))),
    };
    const jobs = { create: jest.fn(async () => undefined), createOn: jest.fn(async () => undefined) };
    const service = new DlrForwardService(database as never, sqlbox as never, jobs as never);
    return { service, queries, listCalls, sqlbox, jobs };
  }

  it('scans ascending from just below the highest receipt already claimed', async () => {
    const h = harness({ watermark: '10549', pages: [[{ sqlId: '10100' }, { sqlId: '10550' }]] });
    const out = await h.service.sweep(actor);
    expect(String(h.listCalls[0].afterSqlId)).toBe(String(10549 - 500));
    expect(out.claimed).toEqual(['att-10100', 'att-10550']);
    const insert = h.queries.find((q) => q.sql.includes('INSERT INTO dlr_forward_attempts'))!;
    expect(insert.sql).toContain('ON CONFLICT (tenant_id, engine_sql_id) DO NOTHING');
    expect(insert.params[1]).toEqual(['10100', '10550']);
  });

  it('pages on from the last row read, and starts at 0 with nothing claimed yet', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => ({ sqlId: String(i + 1) }));
    const h = harness({ watermark: null, pages: [full, [{ sqlId: '1001' }]] });
    const out = await h.service.sweep(actor);
    expect(String(h.listCalls[0].afterSqlId)).toBe('0');
    expect(String(h.listCalls[1].afterSqlId)).toBe('1000');
    expect(out.claimed).toHaveLength(1001);
  });

  it('forwards pending receipts itself; only failures get a retry job', async () => {
    await withHosts(async () => {
      const h = harness({ pending: ['1', '2', '3'] });
      const realFetch = global.fetch;
      global.fetch = jest.fn(async (url: string) => ({ status: String(url).includes('/x/2?') ? 503 : 200 })) as never;
      try {
        const tally = await h.service.forwardPending(actor);
        expect(tally).toEqual({ forwarded: 2, retrying: 1, ended: 0 });
        expect(h.jobs.create).toHaveBeenCalledTimes(1);
        expect((h.jobs.create.mock.calls[0] as unknown[])[1]).toMatchObject({
          type: 'dlr.forward.dispatch',
          input: { attemptId: 'att-2' },
          idempotencyKey: 'dlr-forward:att-2',
        });
        // The receipt type replaces %d; the token is untouched.
        const urls = (global.fetch as jest.Mock).mock.calls.map((c) => String(c[0]));
        expect(urls).toContain('https://app.speedamobile.com/x/1?dlr=8&t=k');
      } finally {
        global.fetch = realFetch;
      }
    });
  });

  it('claims pending rows with SKIP LOCKED, oldest first', async () => {
    const h = harness({ pending: [] });
    await h.service.forwardPending(actor);
    const claim = h.queries.find((q) => q.sql.includes('UPDATE dlr_forward_attempts a SET attempts'))!;
    expect(claim.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(claim.sql).toContain('ORDER BY created_at, id');
  });

  it('when the receiving end is down it pauses: failed receipts go back to pending, no jobs', async () => {
    await withHosts(async () => {
      const h = harness({ pending: Array.from({ length: 100 }, (_, i) => String(i + 1)) });
      const realFetch = global.fetch;
      global.fetch = jest.fn(async () => {
        throw new Error('ECONNREFUSED');
      }) as never;
      try {
        const out = await h.service.forwardPending(actor);
        expect(out.paused).toBe(true);
        expect(out.forwarded).toBe(0);
        expect(h.jobs.create).not.toHaveBeenCalled();
        const revert = h.queries.find((q) => q.sql.includes("SET status = 'pending'"))!;
        expect((revert.params[1] as string[]).length).toBeGreaterThanOrEqual(32);
        // Stopped early (32 + the 16 already in flight at most), not all 100.
        expect((global.fetch as jest.Mock).mock.calls.length).toBeLessThanOrEqual(48);
        // During the cool-down nothing is even claimed.
        const claimsBefore = h.queries.filter((q) => q.sql.includes('SET attempts')).length;
        expect((await h.service.forwardPending(actor)).paused).toBe(true);
        expect(h.queries.filter((q) => q.sql.includes('SET attempts')).length).toBe(claimsBefore);
      } finally {
        global.fetch = realFetch;
      }
    });
  });

  it('a 4xx that a retry cannot fix ends without a retry job', async () => {
    await withHosts(async () => {
      const h = harness({ pending: ['7'] });
      const realFetch = global.fetch;
      global.fetch = jest.fn(async () => ({ status: 404 })) as never;
      try {
        expect(await h.service.forwardPending(actor)).toEqual({ forwarded: 0, retrying: 0, ended: 1 });
        expect(h.jobs.create).not.toHaveBeenCalled();
      } finally {
        global.fetch = realFetch;
      }
    });
  });
});
