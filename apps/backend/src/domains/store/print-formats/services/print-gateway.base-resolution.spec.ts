import { PrintGatewayService } from './print-gateway.service';
import type { PrintFormatDefinition } from '../interfaces/print-format.interface';

/**
 * QUI-1199 r5 H23 · the base the preview and the save fuse the overrides over
 * is the one the render prints. A row older than E-P14 may point at a template
 * of another organization or format: it prints that one today (no owner filter
 * in `resolveEffectiveConfig`), so the preview and the save take it too.
 */
describe('PrintGatewayService.resolveBaseDefinition (r5 H23)', () => {
  const def = (note: string) =>
    ({ v: 2, paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 10, copies: 1 }, sections: [], custom_template: note }) as unknown as PrintFormatDefinition;
  const system = def('sistema');
  const foreign = def('ajena');

  function build(stored: unknown) {
    const prisma = {
      stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 7 }) },
      // The ownership filter finds no owned template: the id is foreign.
      print_templates: {
        findFirst: jest.fn().mockImplementation(({ where }: { where: { is_system?: boolean; id?: number } }) =>
          Promise.resolve(where.id === undefined && where.is_system === true ? { definition: system } : null),
        ),
      },
      store_print_format_configs: { findFirst: jest.fn().mockResolvedValue(stored) },
    };
    const service = Object.create(PrintGatewayService.prototype) as PrintGatewayService;
    Object.assign(service, { prisma, logger: { warn: jest.fn() } });
    return { service, prisma, warn: (service as unknown as { logger: { warn: jest.Mock } }).logger.warn };
  }

  it('the template the store row points at is the base even if it is not owned, as the render prints it, and it logs', async () => {
    const { service, warn } = build({ template: { definition: foreign } });
    await expect(service.resolveBaseDefinition(5, 'quotation' as never, 99)).resolves.toBe(foreign);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('without a definition on the stored template it falls to the system one, with a log', async () => {
    const { service, warn } = build(null);
    await expect(service.resolveBaseDefinition(5, 'quotation' as never, 99)).resolves.toBe(system);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('without an assigned template it is the system one, no log', async () => {
    const { service, warn } = build(null);
    await expect(service.resolveBaseDefinition(5, 'quotation' as never, null)).resolves.toBe(system);
    expect(warn).not.toHaveBeenCalled();
  });
});
