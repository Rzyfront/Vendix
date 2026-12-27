import { PrintGatewayService } from './print-gateway.service';
import { RequestContextService } from '../../../../common/context/request-context.service';

/**
 * QUI-1396 — el documento se lee a la vez que su plantilla. Como cajero no
 * quiero notar nada más que la rapidez: mismo papel y mismos avisos.
 */
describe('PrintGatewayService — datos leídos a la vez que la plantilla', () => {
  const definition = {
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 2, copies: 1 },
    sections: [{ id: 'a', type: 'custom', order: 1, visible: true }],
  };

  function build(over: { active?: boolean; fetch?: jest.Mock; fiscal?: jest.Mock } = {}) {
    const events: string[] = [];
    const config = {
      id: 1,
      is_active: over.active ?? true,
      gateway_enabled: true,
      overrides: null,
      template: { definition },
    };
    const prisma = {
      store_print_format_configs: {
        findFirst: jest.fn(async () => {
          await new Promise((resolve) => setImmediate(resolve));
          events.push('plantilla');
          return config;
        }),
      },
      print_templates: { findFirst: jest.fn().mockResolvedValue({ definition }) },
      stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 7 }) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const fetch =
      over.fetch ??
      jest.fn(async () => {
        events.push('documento');
        return { items: [] };
      });
    const metrics = { observe: jest.fn() };
    const service = Object.create(PrintGatewayService.prototype);
    Object.assign(service, {
      prisma,
      registry: { getProvider: () => ({ fetchDocumentData: fetch }) },
      composer: { compose: jest.fn().mockReturnValue('<html><body>papel</body></html>') },
      fiscalValidator: { assertFiscalCompliance: over.fiscal ?? jest.fn() },
      metrics,
      logger: { log: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
    });
    return { service: service as PrintGatewayService, events, prisma, metrics };
  }

  const missing = () => jest.fn().mockRejectedValue(new Error('documento ausente'));

  it('no espera la plantilla para leer el documento', async () => {
    const { service, events } = build();
    const result = await service.renderDocument(10, 'kitchen_ticket', 5);
    expect(events).toEqual(['documento', 'plantilla']);
    expect(result.html).toContain('papel');
  });

  it('un formato apagado avisa que está apagado, aunque el documento no exista', async () => {
    const { service } = build({ active: false, fetch: missing() });
    await expect(service.renderDocument(10, 'dispatch_note', 5)).rejects.toThrow(/desactivado/);
  });

  it('la conformidad fiscal responde antes que el documento ausente', async () => {
    const fiscal = jest.fn(() => {
      throw new Error('plantilla sin CUFE');
    });
    const { service } = build({ fiscal, fetch: missing() });
    await expect(service.renderDocument(10, 'kitchen_ticket', 5)).rejects.toThrow('plantilla sin CUFE');
  });

  it('un documento ausente sigue siendo el error del documento', async () => {
    const { service } = build({ fetch: missing() });
    await expect(service.renderDocument(10, 'kitchen_ticket', 5)).rejects.toThrow('documento ausente');
  });

  it('la medición toma la organización de la petición solo si es la misma tienda', async () => {
    const run = async (store_id: number) => {
      const built = build();
      await RequestContextService.run({ store_id, organization_id: 99 } as never, () =>
        built.service.renderDocument(10, 'kitchen_ticket', 5),
      );
      return built.metrics.observe.mock.calls[0][0].organization_id;
    };
    await expect(run(10)).resolves.toBe('99');
    await expect(run(11)).resolves.toBe('7');
  });
});
