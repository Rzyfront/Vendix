import {
  gateLiveBellEvent,
  isStaffBellEvent,
  liveBellFlowKey,
  memoizeLiveFlows,
} from './notification-bell-stream.filter';
import type { EffectiveNotificationFlow } from './flows/notification-flow-policy.service';

function flow(over: Partial<EffectiveNotificationFlow>): EffectiveNotificationFlow {
  return {
    flow_key: 'table_item_added',
    audience: 'admin',
    locked: false,
    enabled: true,
    in_app: true,
    email_enabled: false,
    hub_email: false,
    whatsapp_enabled: false,
    needs_attention: false,
    whatsapp_switch: null,
    sound_id: 'bell-1',
    recipients: null,
    copies: null,
    ...over,
  };
}

describe('isStaffBellEvent (QUI-1196, staff bell stream)', () => {
  it.each([
    'payment.pending',
    'payment.confirmed',
  ])('drops the diner table echo %s so it never rings nor shows in the bell', (type) => {
    expect(isStaffBellEvent({ id: 1, type, title: 't', body: 'b' })).toBe(false);
  });

  it('r20 H1: keeps the bill.requested echo on the staff bell stream, as in develop', () => {
    expect(isStaffBellEvent({ id: 1, type: 'bill.requested', title: 'Solicitud de cuenta', body: 'Mesa 4' })).toBe(true);
  });

  it.each(['item_added', 'guest_count_changed'])(
    'keeps the %s table notice on the staff bell stream; its flow decides next',
    (type) => {
      expect(isStaffBellEvent({ id: 1, type, title: 'Mesa 4', body: 'b' })).toBe(true);
    },
  );

  it('keeps dropping the membership-access and order.* telemetry', () => {
    expect(isStaffBellEvent({ type: 'membership-access' })).toBe(false);
    expect(isStaffBellEvent({ id: 2, type: 'order.production_status_changed' })).toBe(false);
  });

  it('QUI-1465: lets the spoken payment signal through, for the voice of the panel', () => {
    expect(isStaffBellEvent({ type: 'order.payment_voice', event_id: 'confirmed:order_payment:1:manual' })).toBe(true);
  });

  it('r11 H10: drops the KDS lifecycle (ticket.*), which has its own stream and no flow', () => {
    for (const type of ['ticket.created', 'ticket.ready', 'ticket.cancelled']) {
      expect(isStaffBellEvent({ type, ticket: { id: 9 }, ts: 1 })).toBe(false);
    }
  });

  it('QUI-1457: drops the live kitchen setting, which only the boards read', () => {
    expect(isStaffBellEvent({ type: 'settings.updated', confirm_status_change: false, ts: 1 })).toBe(false);
  });

  it('lets the governed table notices and other real notices through', () => {
    expect(isStaffBellEvent({ id: 3, type: 'table_payment_pending' })).toBe(true);
    expect(isStaffBellEvent({ id: 4, type: 'table_payment_confirmed' })).toBe(true);
    expect(isStaffBellEvent({ id: 5, type: 'table_request_bill' })).toBe(true);
    expect(isStaffBellEvent({ id: 6, type: 'new_order' })).toBe(true);
  });

  it('keeps passing the non-bell events the stream already carried', () => {
    expect(isStaffBellEvent({ type: 'subscription.updated' })).toBe(true);
    expect(isStaffBellEvent(null)).toBe(true);
  });

  it('drops the floor plan signal of a notice whose flow skips the bell', () => {
    expect(isStaffBellEvent({ id: 0, type: 'table_call_waiter', floor_signal: true })).toBe(false);
    expect(isStaffBellEvent({ id: 7, type: 'table_call_waiter' })).toBe(true);
  });
});

describe('gateLiveBellEvent (live signals governed by their flow)', () => {
  const item = { id: 11, type: 'item_added', title: 'Items agregados a la cuenta', body: 'Mesa 4 — 2 ítem(s) nuevo(s)' };

  it.each([
    ['item_added', 'table_item_added'],
    ['guest_count_changed', 'table_guest_count'],
    ['service_session.progress', 'service_session_progress'],
  ])('maps the live signal %s to the flow %s', (type, key) => {
    expect(liveBellFlowKey({ id: 1, type })).toBe(key);
  });

  it('flow on: the signal reaches the bell with the flow sound', async () => {
    const resolve = jest.fn().mockResolvedValue(flow({ sound_id: 'chime' }));
    await expect(gateLiveBellEvent(item, resolve)).resolves.toEqual({ ...item, sound: { id: 'chime' } });
    expect(resolve).toHaveBeenCalledWith('table_item_added');
  });

  it('flow on with «Sin sonido»: it shows silent ({ id: null })', async () => {
    const resolve = jest.fn().mockResolvedValue(flow({ sound_id: null }));
    await expect(gateLiveBellEvent(item, resolve)).resolves.toEqual({ ...item, sound: { id: null } });
  });

  it('flow off or bell off: the bell drops it', async () => {
    await expect(gateLiveBellEvent(item, async () => flow({ enabled: false, in_app: false }))).resolves.toBeNull();
    await expect(gateLiveBellEvent(item, async () => flow({ in_app: false }))).resolves.toBeNull();
  });

  describe('r20 H1: the bill.requested echo, governed by table_request_bill', () => {
    const bill = { id: 13, type: 'bill.requested', title: 'Solicitud de cuenta', body: 'Mesa 4 solicita la cuenta' };

    it('maps the echo to the table_request_bill flow', () => {
      expect(liveBellFlowKey(bill)).toBe('table_request_bill');
    });

    it('flow on (default): every connected staff member, waiter or cashier, sees it with the flow sound', async () => {
      const resolve = jest.fn().mockResolvedValue(flow({ flow_key: 'table_request_bill', sound_id: 'bell-1' }));
      await expect(gateLiveBellEvent(bill, resolve)).resolves.toEqual({ ...bill, sound: { id: 'bell-1' } });
      expect(resolve).toHaveBeenCalledWith('table_request_bill');
    });

    it('flow off or bell off: the echo never reaches the bell', async () => {
      await expect(
        gateLiveBellEvent(bill, async () => flow({ flow_key: 'table_request_bill', enabled: false, in_app: false })),
      ).resolves.toBeNull();
      await expect(
        gateLiveBellEvent(bill, async () => flow({ flow_key: 'table_request_bill', in_app: false })),
      ).resolves.toBeNull();
    });
  });

  it('unreadable flow: the signal reaches the bell as before the module', async () => {
    await expect(
      gateLiveBellEvent(item, async () => {
        throw new Error('db down');
      }),
    ).resolves.toBe(item);
  });

  it('any other event passes untouched without reading a flow', async () => {
    const resolve = jest.fn();
    const order = { id: 12, type: 'new_order', title: 'Nueva orden', body: '#1' };
    await expect(gateLiveBellEvent(order, resolve)).resolves.toBe(order);
    expect(resolve).not.toHaveBeenCalled();
  });
});

// A live signal reaches every open staff panel: the flow is read once.
describe('memoizeLiveFlows', () => {
  it('shares one read per store and flow among panels for a short time', async () => {
    let clock = 0;
    const resolve = jest.fn(async (_store: number, key: string) => flow({ flow_key: key }));
    const read = memoizeLiveFlows(resolve, 2_000, () => clock);
    await Promise.all([read(1, 'table_item_added'), read(1, 'table_item_added'), read(1, 'table_item_added')]);
    expect(resolve).toHaveBeenCalledTimes(1);
    await read(2, 'table_item_added');
    expect(resolve).toHaveBeenCalledTimes(2);
    clock = 2_000;
    await read(1, 'table_item_added');
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('a failed read is not reused', async () => {
    const resolve = jest
      .fn()
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValue(flow({}));
    const read = memoizeLiveFlows(resolve, 2_000, () => 0);
    await expect(read(1, 'table_item_added')).rejects.toThrow('redis down');
    await expect(read(1, 'table_item_added')).resolves.toMatchObject({ in_app: true });
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});
