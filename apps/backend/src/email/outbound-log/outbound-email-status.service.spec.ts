import {
  EMAIL_STATUS_PREDECESSORS,
  EmailDeliveryEvent,
  OutboundEmailStatusService,
} from './outbound-email-status.service';

describe('OutboundEmailStatusService (QUI-1198 S6)', () => {
  const AT = new Date('2026-12-08T15:00:00.000Z');

  function row(overrides: Record<string, unknown> = {}) {
    return {
      id: 21,
      store_id: 7,
      conversation_id: 11,
      conversation: { contact_address: 'cliente@x.co', assigned_user_id: 5 },
      ...overrides,
    };
  }

  function event(overrides: Partial<EmailDeliveryEvent> = {}): EmailDeliveryEvent {
    return {
      provider: 'ses_email',
      event_id: 'sns-1',
      type: 'bounced',
      provider_message_id: 'ses-1',
      rfc_message_id: '<rfc-1@vendix.online>',
      recipients: ['cliente@x.co'],
      reason_code: 'bounce_no_email',
      occurred_at: AT,
      raw: { bounce_type: 'Permanent', bounce_sub_type: 'NoEmail' },
      ...overrides,
    };
  }

  function build(rows: unknown[] = [row()], updated = 1) {
    const tx = {
      crm_message_events: { create: jest.fn().mockResolvedValue({}) },
      crm_messages: { updateMany: jest.fn().mockResolvedValue({ count: updated }) },
    };
    const prisma = {
      crm_messages: { findMany: jest.fn().mockResolvedValue(rows) },
      $transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const events = { publish: jest.fn().mockResolvedValue(undefined) };
    const service = new OutboundEmailStatusService(prisma as any, events as any);
    return { service, prisma, tx, events };
  }

  it('an event with only the SES id (no RFC Message-ID header) matches a CRM row by provider_message_id', async () => {
    // QUI-1198 r1 H2: CRM direct messages and campaigns store the SES id there.
    const { service, prisma } = build();
    await expect(service.apply(event({ rfc_message_id: null }))).resolves.toEqual(['applied']);
    expect(prisma.crm_messages.findMany.mock.calls[0][0].where.OR).toEqual([
      { provider_message_id: { in: ['ses-1'] } },
      { provider_message_id_alt: { in: ['ses-1'] } },
    ]);
  });

  it('marks a bounce with its reason, stores the event and publishes the change', async () => {
    const { service, prisma, tx, events } = build();

    await expect(service.apply(event())).resolves.toEqual(['applied']);

    expect(prisma.crm_messages.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider: 'ses_email',
          channel: 'email',
          direction: 'outbound',
          OR: [
            { provider_message_id: { in: ['ses-1', '<rfc-1@vendix.online>', 'rfc-1@vendix.online'] } },
            { provider_message_id_alt: { in: ['ses-1', '<rfc-1@vendix.online>', 'rfc-1@vendix.online'] } },
          ],
        },
      }),
    );
    expect(tx.crm_message_events.create).toHaveBeenCalledWith({
      data: {
        store_id: 7,
        message_id: 21,
        event_type: 'bounced',
        provider: 'ses_email',
        provider_event_id: 'sns-1:21',
        reason_code: 'bounce_no_email',
        reason_text: 'La dirección de correo no existe.',
        raw: { bounce_type: 'Permanent', bounce_sub_type: 'NoEmail' },
        occurred_at: AT,
      },
    });
    expect(tx.crm_messages.updateMany).toHaveBeenCalledWith({
      where: {
        id: 21,
        OR: [
          { status: { in: ['queued', 'sending', 'sent'] } },
          {
            status: 'bounced',
            status_reason_code: {
              in: ['bounce_mailbox_full', 'bounce_too_large', 'bounce_content_rejected', 'bounce_temporary'],
            },
          },
          { status: 'delivered' },
        ],
      },
      data: {
        status: 'bounced',
        bounced_at: AT,
        status_reason_code: 'bounce_no_email',
        error_code: 'bounce_no_email',
        error_message: 'La dirección de correo no existe.',
      },
    });
    expect(events.publish).toHaveBeenCalledWith({
      type: 'crm.message',
      store_id: 7,
      conversation_id: 11,
      assigned_user_id: 5,
      message_id: 21,
      status: 'bounced',
      direction: 'outbound',
    });
  });

  it('marks a delivery; also over a soft bounce it overcame, clearing that reason', async () => {
    const { service, tx } = build();

    await service.apply(event({ type: 'delivered', reason_code: null, raw: null }));

    expect(tx.crm_messages.updateMany).toHaveBeenCalledWith({
      where: {
        id: 21,
        OR: [
          { status: { in: ['queued', 'sending', 'sent'] } },
          {
            status: 'bounced',
            status_reason_code: {
              in: ['bounce_mailbox_full', 'bounce_too_large', 'bounce_content_rejected', 'bounce_temporary'],
            },
          },
        ],
      },
      data: {
        status: 'delivered',
        delivered_at: AT,
        status_reason_code: null,
        error_code: null,
        error_message: null,
      },
    });
  });

  it('never lets a late delivery overwrite a permanent bounce (forward-only lifecycle)', async () => {
    expect(EMAIL_STATUS_PREDECESSORS.delivered).not.toContain('bounced');
    expect(EMAIL_STATUS_PREDECESSORS.delivered).not.toContain('failed');
    expect(EMAIL_STATUS_PREDECESSORS.bounced).not.toContain('delivered');
    // The conditional update matches nothing: the event is kept, status not.
    const { service, tx, events } = build([row()], 0);

    await expect(
      service.apply(event({ type: 'delivered', reason_code: null })),
    ).resolves.toEqual(['unchanged']);
    expect(tx.crm_message_events.create).toHaveBeenCalledTimes(1);
    expect(events.publish).not.toHaveBeenCalled();
    // r7 H11: only a read email gains the missing delivery date; a bounce keeps none.
    expect(tx.crm_messages.updateMany).toHaveBeenLastCalledWith({
      where: { id: 21, status: 'read', delivered_at: null },
      data: { delivered_at: AT },
    });
  });

  it('r7 H11 · a delivery after the open keeps the email read and fills only its delivery date', async () => {
    const { service, tx, events } = build([row()], 0);
    tx.crm_messages.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });

    await expect(
      service.apply(event({ type: 'delivered', reason_code: null, raw: null })),
    ).resolves.toEqual(['unchanged']);

    expect(tx.crm_messages.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.crm_messages.updateMany.mock.calls[1][0]).toEqual({
      where: { id: 21, status: 'read', delivered_at: null },
      data: { delivered_at: AT },
    });
    // The status did not change: no «delivered» is pushed over a read email.
    expect(events.publish).not.toHaveBeenCalled();
  });

  it('r7 H11 · an applied delivery needs no second update; other events never fill the delivery date', async () => {
    const delivered = build();
    await delivered.service.apply(event({ type: 'delivered', reason_code: null }));
    expect(delivered.tx.crm_messages.updateMany).toHaveBeenCalledTimes(1);

    const opened = build([row()], 0);
    await opened.service.apply(event({ type: 'opened', reason_code: null, raw: null }));
    expect(opened.tx.crm_messages.updateMany).toHaveBeenCalledTimes(1);
  });

  it('r5 H5 · a soft bounce followed by a hard one takes the hard reason; a soft one never replaces another reason', async () => {
    const { service, tx } = build();
    await service.apply(event({ type: 'bounced', reason_code: 'bounce_mailbox_full' }));
    expect(tx.crm_messages.updateMany.mock.calls[0][0].where).toEqual({
      id: 21,
      status: { in: ['queued', 'sending', 'sent'] },
    });
  });

  it('r9 H3 · a hard bounce reported after the Delivery moves a delivered email to bounced, never a read one', async () => {
    const { service, tx } = build();
    await service.apply(event({ type: 'bounced', reason_code: 'bounce_no_email' }));
    const where = tx.crm_messages.updateMany.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({ status: 'delivered' });
    expect(JSON.stringify(where)).not.toContain('"read"');
  });

  it('r9 H3 · a soft bounce after the Delivery keeps the email delivered', async () => {
    const { service, tx } = build([row()], 0);
    await expect(
      service.apply(event({ type: 'bounced', reason_code: 'bounce_mailbox_full' })),
    ).resolves.toEqual(['unchanged']);
    expect(JSON.stringify(tx.crm_messages.updateMany.mock.calls[0][0].where)).not.toContain('delivered');
  });

  it('r6 H1 · an open moves a sent or delivered email to read with read_at, keeping its reason fields', async () => {
    expect(EMAIL_STATUS_PREDECESSORS.read).toEqual(['sent', 'delivered']);
    const { service, tx, events } = build();

    await expect(
      service.apply(event({ type: 'opened', reason_code: null, raw: null })),
    ).resolves.toEqual(['applied']);

    expect(tx.crm_message_events.create.mock.calls[0][0].data).toMatchObject({
      event_type: 'opened',
      reason_code: null,
    });
    expect(tx.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { id: 21, status: { in: ['sent', 'delivered'] } },
      data: { status: 'read', read_at: AT },
    });
    expect(events.publish).toHaveBeenCalledWith(expect.objectContaining({ status: 'read' }));
  });

  it('r6 H1 · an open never revives a bounced or failed email (nothing matches)', async () => {
    const { service, tx } = build([row()], 0);
    await expect(
      service.apply(event({ type: 'opened', reason_code: null, raw: null })),
    ).resolves.toEqual(['unchanged']);
    expect(tx.crm_message_events.create).toHaveBeenCalledTimes(1);
  });

  it('a complaint only adds an event and keeps the status', async () => {
    const { service, tx, events } = build();

    await expect(
      service.apply(event({ type: 'complained', reason_code: 'complaint' })),
    ).resolves.toEqual(['unchanged']);
    expect(tx.crm_message_events.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          event_type: 'complained',
          reason_text: 'El cliente marcó el correo como correo no deseado.',
        }),
      }),
    );
    expect(tx.crm_messages.updateMany).not.toHaveBeenCalled();
    expect(events.publish).not.toHaveBeenCalled();
  });

  it('ignores a repeated notification (unique provider_event_id)', async () => {
    const { service, tx, events } = build();
    tx.crm_message_events.create.mockRejectedValue(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
    );

    await expect(service.apply(event())).resolves.toEqual(['duplicate']);
    expect(tx.crm_messages.updateMany).not.toHaveBeenCalled();
    expect(events.publish).not.toHaveBeenCalled();
  });

  it('without a recorded message does nothing', async () => {
    const { service, prisma } = build([]);

    await expect(service.apply(event())).resolves.toEqual(['missing']);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('only touches the message of the affected recipient', async () => {
    const other = row({
      id: 22,
      conversation_id: 12,
      conversation: { contact_address: 'otro@x.co', assigned_user_id: null },
    });
    const { service, tx } = build([row(), other]);

    await expect(service.apply(event())).resolves.toEqual(['applied']);
    expect(tx.crm_message_events.create).toHaveBeenCalledTimes(1);
    expect(tx.crm_messages.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 21 }) }),
    );
  });

  it('applies one notification to every affected recipient, once per message', async () => {
    const other = row({
      id: 22,
      conversation_id: 12,
      conversation: { contact_address: 'otro@x.co', assigned_user_id: null },
    });
    const { service, tx } = build([row(), other]);

    await expect(
      service.apply(event({ recipients: ['cliente@x.co', 'otro@x.co'] })),
    ).resolves.toEqual(['applied', 'applied']);
    expect(tx.crm_message_events.create.mock.calls.map((c) => c[0].data.provider_event_id)).toEqual([
      'sns-1:21',
      'sns-1:22',
    ]);
  });

  it('without ids or recipients does not query', async () => {
    const { service, prisma } = build();

    await expect(
      service.apply(event({ provider_message_id: null, rfc_message_id: null })),
    ).resolves.toEqual(['missing']);
    await expect(service.apply(event({ recipients: [] }))).resolves.toEqual(['missing']);
    expect(prisma.crm_messages.findMany).not.toHaveBeenCalled();
  });

  it('propagates a database failure so the queue retries the notification', async () => {
    const { service, tx } = build();
    tx.crm_messages.updateMany.mockRejectedValue(new Error('db down'));

    await expect(service.apply(event())).rejects.toThrow('db down');
  });

  it('a Redis failure never undoes the status update', async () => {
    const { service, events } = build();
    events.publish.mockRejectedValue(new Error('redis down'));

    await expect(service.apply(event())).resolves.toEqual(['applied']);
  });
});
