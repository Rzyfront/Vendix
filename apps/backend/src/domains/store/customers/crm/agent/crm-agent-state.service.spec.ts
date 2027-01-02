import {
  PENDING_COMPLETED_DAYS,
  CrmAgentStateService,
  openPendingCallsSql,
  pendingActionsSql,
} from './crm-agent-state.service';

type Row = Record<string, any>;

/** Matches the `where` shapes the service uses (equality, `lt`, `gt`, `in`). */
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return (v as Row[]).some((part) => matches(row, part));
    if (v === null) return (row[k] ?? null) === null;
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('lt' in v) return row[k] != null && row[k] < v.lt;
      if ('gt' in v) return row[k] > v.gt;
      if ('in' in v) return (v.in as unknown[]).includes(row[k]);
    }
    return row[k] === v;
  });
}

function apply(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && 'increment' in v) row[k] = (row[k] ?? 0) + v.increment;
    else if (v && typeof v === 'object' && 'decrement' in v) row[k] = (row[k] ?? 0) - v.decrement;
    else row[k] = v;
  }
}

/** In-memory tables: an `updateMany` is atomic, like one SQL UPDATE. */
function fakePrisma() {
  const state: Row[] = [];
  const conversations: Row[] = [
    { id: 10, store_id: 1, assigned_user_id: null, status: 'open' },
    { id: 11, store_id: 1, assigned_user_id: null, status: 'open' },
    { id: 12, store_id: 1, assigned_user_id: null, status: 'open' },
    { id: 20, store_id: 2, assigned_user_id: 5, status: 'open' },
  ];
  let seq = 0;
  const table = {
    findFirst: jest.fn(async ({ where }: Row) => state.find((r) => matches(r, where)) ?? null),
    findMany: jest.fn(async ({ where }: Row) => state.filter((r) => matches(r, where))),
    create: jest.fn(async ({ data }: Row) => {
      if (state.some((r) => r.conversation_id === data.conversation_id)) {
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      }
      const row = {
        id: ++seq,
        status: 'active',
        replies_count: 0,
        row_version: 0,
        ...data,
      };
      state.push(row);
      return row;
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const rows = state.filter((r) => matches(r, where));
      rows.forEach((r) => apply(r, data));
      return { count: rows.length };
    }),
  };
  const client = {
    crm_conversation_agent_state: table,
    crm_conversations: {
      findFirst: jest.fn(async ({ where }: Row) => {
        const { id, store_id } = where;
        return conversations.find((c) => c.id === id && c.store_id === store_id) ?? null;
      }),
    },
  };
  return { state, client, prisma: { withoutScope: () => client } as any };
}

const setup = () => {
  const { state, prisma, client } = fakePrisma();
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  return { state, events, client: client as Row, service: new CrmAgentStateService(prisma, events as any) };
};

describe('CrmAgentStateService (QUI-1215)', () => {
  it('reads a chat the AI never touched as active with no replies', async () => {
    const { service } = setup();
    expect(await service.get(1, 10)).toMatchObject({
      conversation_id: 10,
      status: 'active',
      replies_count: 0,
      silenced_until: null,
    });
  });

  it('reserves replies up to the cap and refuses the next one', async () => {
    const { service } = setup();
    expect(await service.claimReply(1, 10, 2)).toEqual({ claimed: true, replies_count: 1, replies_cap: 2 });
    expect(await service.claimReply(1, 10, 2)).toEqual({ claimed: true, replies_count: 2, replies_cap: 2 });
    expect(await service.claimReply(1, 10, 2)).toEqual({ claimed: false, replies_count: 2, replies_cap: 2 });
  });

  it('gives the last free slot to only one of two simultaneous claims', async () => {
    const { service } = setup();
    await service.claimReply(1, 10, 2);
    const results = await Promise.all([service.claimReply(1, 10, 2), service.claimReply(1, 10, 2)]);
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    expect((await service.get(1, 10)).replies_count).toBe(2);
  });

  it('never claims a reply while the chat is paused or handed off', async () => {
    const { service } = setup();
    await service.pause(1, 10, { reason: 'manual', userId: 7 });
    expect((await service.claimReply(1, 10, 5)).claimed).toBe(false);
    await service.resume(1, 10, 7);
    await service.handOff(1, 10, { summary: 'Quiere factura', toUserId: 8 });
    expect((await service.claimReply(1, 10, 5)).claimed).toBe(false);
  });

  it('resuming makes the chat active, clears the silence and restarts the counter (P3 A)', async () => {
    const { service, events } = setup();
    await service.claimReply(1, 10, 1);
    await service.silence(1, 10, new Date(Date.now() + 60_000));
    await service.handOff(1, 10, { summary: 'Resumen', toUserId: 8 });
    const resumed = await service.resume(1, 10, 7);
    expect(resumed).toMatchObject({
      status: 'active',
      replies_count: 0,
      silenced_until: null,
      pause_reason: null,
      handoff_summary: 'Resumen',
    });
    expect(resumed.resumed_at).toBeInstanceOf(Date);
    expect((await service.claimReply(1, 10, 1)).claimed).toBe(true);
    expect(events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'crm.conversation', store_id: 1, conversation_id: 10 }),
    );
  });

  it('closing the chat restarts the counter and gives a handed-off chat back to the AI, but keeps a manual pause', async () => {
    const { service } = setup();
    await service.claimReply(1, 10, 3);
    await service.handOff(1, 10, { summary: null, toUserId: null });
    await service.resetOnClose(1, 10);
    expect(await service.get(1, 10)).toMatchObject({ status: 'active', replies_count: 0 });

    await service.pause(1, 10, { reason: 'manual', userId: 7 });
    await service.resetOnClose(1, 10);
    expect((await service.get(1, 10)).status).toBe('paused');
  });

  it('records who paused, a person writing and the flow attending the chat', async () => {
    const { service } = setup();
    const paused = await service.pause(1, 10, { reason: 'keyword' });
    expect(paused).toMatchObject({ status: 'paused', pause_reason: 'keyword', paused_by_user_id: null });
    const at = new Date('2026-12-14T10:00:00Z');
    await service.humanReplied(1, 10, at);
    await service.recordTurn(1, 10, { definitionId: 3, instanceId: 44 });
    expect(await service.get(1, 10)).toMatchObject({
      human_replied_at: at,
      definition_id: 3,
      last_instance_id: 44,
    });
  });

  it('an answer reported late never moves the silence back (release review P1-2)', async () => {
    const { service } = setup();
    const newer = new Date('2026-12-14T10:05:00Z');
    await service.humanReplied(1, 10, newer);
    await service.humanReplied(1, 10, new Date('2026-12-14T10:00:00Z'));
    expect((await service.get(1, 10)).human_replied_at).toEqual(newer);
  });

  it('lists only the chats a flow attended or someone stopped: an untouched or human-only chat has no AI (review r2 H1)', async () => {
    const { service } = setup();
    // 10: a person wrote, no flow ever attended (row exists, still «active»).
    await service.humanReplied(1, 10);
    // 11: a flow attended it.
    await service.recordTurn(1, 11, { definitionId: 3 });
    // 12: paused by a person before any flow attended it.
    await service.pause(1, 12, { reason: 'manual', userId: 7 });
    const many = await service.getMany(1, [10, 11, 12, 99]);
    expect([...many.keys()].sort()).toEqual([11, 12]);
    expect(many.get(11)).toMatchObject({ status: 'active', definition_id: 3 });
    expect(many.get(12)).toMatchObject({ status: 'paused', definition_id: null });
  });

  it('never touches a chat of another store', async () => {
    const { service, state } = setup();
    await expect(service.pause(1, 20, { reason: 'manual', userId: 7 })).rejects.toThrow('not found');
    expect(state).toHaveLength(0);
    await service.resetOnClose(1, 20);
    expect(state).toHaveLength(0);
  });

  describe('pending tool calls per chat (review r1 H6)', () => {
    it('one grouped query for the page, scoped to the store; chats without any are absent', async () => {
      const { service, client } = setup();
      client.$queryRaw = jest.fn(async () => [
        { conversation_id: 10, pending: 2 },
        { conversation_id: 11, pending: 0 },
      ]);
      const counts = await service.pendingActionsCount(1, [10, 11, 10, -3]);
      expect([...counts.entries()]).toEqual([[10, 2]]);
      expect(client.$queryRaw).toHaveBeenCalledTimes(1);
      expect(await service.pendingActionsCount(1, [])).toEqual(new Map());
      expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('the SQL filters every table by the store and closes a call approved or rejected', () => {
      const sql = pendingActionsSql(7, [10, 11]);
      // Every placeholder is the store, the days a completed turn keeps its calls or the chats.
      for (const v of sql.values) expect([7, PENDING_COMPLETED_DAYS, ['10', '11']]).toContainEqual(v);
      expect(sql.values.filter((v) => v === 7).length).toBeGreaterThanOrEqual(5);
      expect(sql.values).toContainEqual(['10', '11']);
      expect(sql.sql).toContain("i.status = 'active'");
      expect(sql.sql).toContain("i.status = 'completed'");
      expect(sql.sql).toContain('i.completed_at > NOW()');
      expect(sql.sql).toContain("p.type = 'ai_tool_call_pending'");
      expect(sql.sql).toContain("c.type IN ('ai_tool_called', 'ai_tool_call_rejected')");
      expect(sql.sql).toContain("c.payload->>'call_key' = a.call_key");
      expect(sql.sql).toContain('GROUP BY 1');
    });

    it('starts from the open calls (active requests or asked in the last days), never from the whole history (review r1 H5)', () => {
      const sql = openPendingCallsSql(7, [10]).sql;
      // Calls of the active requests, joined by instance...
      expect(sql).toMatch(/WITH asked AS MATERIALIZED \(\s*SELECT p\.instance_id/);
      expect(sql).toContain('ON p.instance_id = i.id');
      // ...plus the calls asked in the last days, by the (store_id, occurred_at) index.
      expect(sql).toContain('r.occurred_at > NOW()');
      // No scan of every completed request of the store, and no cap: a chat
      // with many messages keeps its newest approvals.
      expect(sql).not.toMatch(/FROM workflow_instances i\s+WHERE i\.store_id = \$\d+\s+AND \(/);
      expect(sql).not.toMatch(/\bLIMIT\b/i);
      expect(sql).toContain('o.instance_id, o.call_key');
    });

    it('publishes the new count of the chat to the inbox; a chat of another store publishes nothing', async () => {
      const { service, client, events } = setup();
      client.$queryRaw = jest.fn(async () => [{ conversation_id: 10, pending: 1 }]);
      await service.publishPendingChanged(1, 10);
      expect(events.publish).toHaveBeenCalledWith({
        type: 'crm.conversation',
        store_id: 1,
        conversation_id: 10,
        assigned_user_id: null,
        status: 'open',
        pending_actions: 1,
      });
      events.publish.mockClear();
      await service.publishPendingChanged(1, 20);
      expect(events.publish).not.toHaveBeenCalled();
      // Never throws: the ledger is already committed.
      client.$queryRaw = jest.fn(async () => {
        throw new Error('db down');
      });
      await expect(service.publishPendingChanged(1, 10)).resolves.toBeUndefined();
    });
  });

  it('caps the reply limit to a sane range', async () => {
    const { service } = setup();
    expect((await service.claimReply(1, 10, 0)).replies_cap).toBe(1);
    expect((await service.claimReply(1, 10, 9999)).replies_cap).toBe(500);
  });

  it('a reply a person approved counts, even with the cap reached (QUI-1547)', async () => {
    const { service } = setup();
    await service.claimReply(1, 10, 1);
    await service.countReply(1, 10);
    expect((await service.get(1, 10)).replies_count).toBe(2);
    expect((await service.claimReply(1, 10, 2)).claimed).toBe(false);
  });

  it('review r21 (m4): countReply sets replies_cap when passed so the inbox badge is shown on first reply', async () => {
    const { service } = setup();
    await service.countReply(1, 11, 20);
    const state = await service.get(1, 11);
    expect(state.replies_count).toBe(1);
    expect(state.replies_cap).toBe(20);
  });

  it('gives back a reply that never left, never below zero (review r1 H9)', async () => {
    const { service } = setup();
    await service.claimReply(1, 10, 3);
    expect((await service.get(1, 10)).replies_count).toBe(1);
    await service.releaseReply(1, 10);
    expect((await service.get(1, 10)).replies_count).toBe(0);
    await service.releaseReply(1, 10);
    expect((await service.get(1, 10)).replies_count).toBe(0);
  });
});
