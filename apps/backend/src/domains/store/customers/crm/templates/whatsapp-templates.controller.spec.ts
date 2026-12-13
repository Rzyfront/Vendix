import { WhatsappTemplatesController } from './whatsapp-templates.controller';

/**
 * QUI-1199 (H24) · As an owner who applies a «Diseñar con Vex» proposal to a
 * WhatsApp template, I want the save to be recorded as a Vex version, the same
 * as it is for print and email, so the history says where the content came from.
 */
describe('WhatsappTemplatesController · save origin', () => {
  const build = () => {
    const service = { update: jest.fn().mockResolvedValue({ id: 4 }) };
    const response = { success: jest.fn((data: unknown) => ({ data })) };
    const controller = new WhatsappTemplatesController(service as never, response as never);
    return { controller, service };
  };
  const dto = { design: { name: 'promo' }, variable_bindings: [] } as never;

  it('passes version_source=vex to the service as a Vex version', async () => {
    const { controller, service } = build();
    await controller.update(4, dto, { version_source: 'vex' });
    expect(service.update).toHaveBeenCalledWith(4, dto, { source: 'vex', label: 'Propuesta de Vex' });
  });

  it('a plain save keeps the default (manual) origin', async () => {
    const { controller, service } = build();
    await controller.update(4, dto, {});
    expect(service.update).toHaveBeenCalledWith(4, dto, {});
  });
});
