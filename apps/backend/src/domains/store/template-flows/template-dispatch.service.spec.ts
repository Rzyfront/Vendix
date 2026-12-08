import { TemplateDispatchService } from './template-dispatch.service';
import { TemplateSender } from './template-flows.types';

describe('TemplateDispatchService (QUI-1131)', () => {
  let assignments: { resolveAll: jest.Mock };
  let service: TemplateDispatchService;
  let email: TemplateSender & { send: jest.Mock };

  beforeEach(() => {
    assignments = { resolveAll: jest.fn().mockResolvedValue([]) };
    service = new TemplateDispatchService(assignments as never);
    email = { channel: 'email', send: jest.fn().mockResolvedValue({ sent: true, channel: 'email' }) };
    service.registerSender(email);
  });

  it('routes to the sender of the channel', async () => {
    const result = await service.dispatch({
      storeId: 2, channel: 'email', templateId: 9, recipient: { email: 'a@b.co' },
    });
    expect(result.sent).toBe(true);
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('reports channel_unavailable for a channel without sender', async () => {
    const result = await service.dispatch({
      storeId: 2, channel: 'whatsapp', templateId: 9, recipient: { phone: '300' },
    });
    expect(result).toEqual({ sent: false, channel: 'whatsapp', reason: 'channel_unavailable' });
  });

  it('never throws when a sender fails', async () => {
    email.send.mockRejectedValue(new Error('smtp down'));
    await expect(
      service.dispatch({ storeId: 2, channel: 'email', templateId: 9, recipient: {} }),
    ).resolves.toEqual({ sent: false, channel: 'email', reason: 'smtp down' });
  });

  it('dispatchAssigned does nothing without an active assignment', async () => {
    const results = await service.dispatchAssigned({
      storeId: 2, scope: 'product', scopeRef: 15, recipient: { customer_id: 5 },
    });
    expect(results).toEqual([]);
    expect(email.send).not.toHaveBeenCalled();
  });

  it('dispatchAssigned sends every active assignment with its template and context', async () => {
    assignments.resolveAll.mockResolvedValue([
      { channel: 'email', template_id: 9, enabled: true },
    ]);
    await service.dispatchAssigned({
      storeId: 2,
      scope: 'order_event',
      scopeRef: 'paid',
      recipient: { customer_id: 5 },
      context: { order_id: 77 },
    });
    expect(email.send).toHaveBeenCalledWith({
      storeId: 2,
      channel: 'email',
      templateId: 9,
      recipient: { customer_id: 5 },
      context: { order_id: 77 },
      source: 'order_event:paid',
    });
  });

  it('dispatchAssigned survives a resolver error', async () => {
    assignments.resolveAll.mockRejectedValue(new Error('db'));
    await expect(
      service.dispatchAssigned({ storeId: 2, scope: 'product', scopeRef: 1, recipient: {} }),
    ).resolves.toEqual([]);
  });

  describe('dispatchAutomaticEmail (existing automatic emails)', () => {
    const call = () =>
      service.dispatchAutomaticEmail({
        storeId: 2,
        key: 'scheduled_order_reminder',
        recipient: { email: 'a@b.co' },
        context: { order_id: 77 },
      });

    it('true only when the assigned template email went out (the fixed email is skipped)', async () => {
      assignments.resolveAll.mockResolvedValue([{ channel: 'email', template_id: 9 }]);
      await expect(call()).resolves.toBe(true);
      expect(assignments.resolveAll).toHaveBeenCalledWith(2, 'automatic_email', 'scheduled_order_reminder');
      expect(email.send).toHaveBeenCalledWith(
        expect.objectContaining({ templateId: 9, source: 'automatic_email:scheduled_order_reminder' }),
      );
    });

    it('r7 H6: the template attempt never records its own failure (the fixed email the caller sends is the one recorded)', async () => {
      assignments.resolveAll.mockResolvedValue([{ channel: 'email', template_id: 9 }]);
      await call();
      expect(email.send.mock.calls[0][0].outbound_log).toEqual({ record_failure: false });
    });

    it('false without an active assignment (the usual email goes out)', async () => {
      await expect(call()).resolves.toBe(false);
      expect(email.send).not.toHaveBeenCalled();
    });

    it('false when the template could not be sent (the usual email goes out)', async () => {
      assignments.resolveAll.mockResolvedValue([{ channel: 'email', template_id: 9 }]);
      email.send.mockResolvedValue({ sent: false, channel: 'email', reason: 'template_inactive' });
      await expect(call()).resolves.toBe(false);
    });
  });
});
