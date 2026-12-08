import { TemplateDispatchService } from './template-dispatch.service';
import { TemplateSender } from './template-flows.types';

describe('TemplateDispatchService (QUI-1131)', () => {
  let assignments: Record<string, jest.Mock>;
  let service: TemplateDispatchService;
  let email: TemplateSender & { send: jest.Mock };

  beforeEach(() => {
    assignments = {};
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
    ).resolves.toEqual({ sent: false, channel: 'email', reason: 'provider_error' });
  });
});
