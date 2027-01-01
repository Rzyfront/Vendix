import { AiScanHandlerRegistry } from '@common/ai-scan-jobs/ai-scan-handler.registry';
import { FiscalScanHandlersRegistrar } from './fiscal-scan-handlers.registrar';
import { RutScanHandlerRegistrar } from './../settings/rut-scan-handler.registrar';

const ctx = {
  store_id: 1,
  organization_id: 1,
  user_id: 1,
  is_super_admin: false,
};
const files = [
  { buffer: Buffer.from('x'), mimeType: 'application/pdf', originalName: 'x.pdf', size: 1 },
];

describe('fiscal scan handler registrars', () => {
  const reportProgress = jest.fn().mockResolvedValue(undefined);
  it('registers dian_habilitation and dian_resolution and delegates', async () => {
    const registry = new AiScanHandlerRegistry();
    const hab = { scanHabilitationFromFiles: jest.fn().mockResolvedValue('H') };
    const res = { scanResolutionFromFiles: jest.fn().mockResolvedValue('R') };
    new FiscalScanHandlersRegistrar(registry, hab as any, res as any, {} as any, {} as any).onModuleInit();

    await expect(
      registry.get('dian_habilitation')!({ files, params: {}, context: ctx, reportProgress }),
    ).resolves.toBe('H');
    await expect(
      registry.get('dian_resolution')!({ files, params: {}, context: ctx, reportProgress }),
    ).resolves.toBe('R');
    // ia-cargas F5b: real progress by pages reaches the scanners.
    expect(hab.scanHabilitationFromFiles).toHaveBeenCalledWith(files, { reportProgress });
    expect(res.scanResolutionFromFiles).toHaveBeenCalledWith(files, { reportProgress });
  });

  it('registers invoice_draft and forwards the user note', async () => {
    const registry = new AiScanHandlerRegistry();
    const draft = { scanDraftFromFiles: jest.fn().mockResolvedValue('D') };
    new FiscalScanHandlersRegistrar(
      registry,
      {} as any,
      {} as any,
      draft as any,
      {} as any,
    ).onModuleInit();

    await expect(
      registry.get('invoice_draft')!({
        files,
        params: { note: '50 % anticipo' },
        context: ctx,
      }),
    ).resolves.toBe('D');
    expect(draft.scanDraftFromFiles).toHaveBeenCalledWith(files, {
      note: '50 % anticipo',
      context: 'store',
      job_context: ctx,
    });

    await registry.get('invoice_draft')!({ files, params: {}, context: ctx });
    expect(draft.scanDraftFromFiles).toHaveBeenLastCalledWith(files, {
      note: null,
      context: 'store',
      job_context: ctx,
    });

    // Riel super-admin: el mismo kind con `params.context = 'platform'`.
    await registry.get('invoice_draft')!({
      files,
      params: { note: null, context: 'platform' },
      context: ctx,
    });
    expect(draft.scanDraftFromFiles).toHaveBeenLastCalledWith(files, {
      note: null,
      context: 'platform',
      job_context: ctx,
    });

    // Un valor desconocido nunca abre el riel de plataforma.
    await registry.get('invoice_draft')!({
      files,
      params: { context: 'PLATFORM' },
      context: ctx,
    });
    expect(draft.scanDraftFromFiles).toHaveBeenLastCalledWith(files, {
      note: null,
      context: 'store',
      job_context: ctx,
    });
  });

  it('registers support_document_draft; only the exact context opens the platform rail', async () => {
    const registry = new AiScanHandlerRegistry();
    const support = { scan: jest.fn().mockResolvedValue('S') };
    new FiscalScanHandlersRegistrar(
      registry,
      {} as any,
      {} as any,
      {} as any,
      support as any,
    ).onModuleInit();
    const handler = registry.get('support_document_draft')!;

    await expect(
      handler({ files, params: { text: 'aseo', context: 'platform' }, context: ctx, reportProgress }),
    ).resolves.toBe('S');
    expect(support.scan).toHaveBeenCalledWith(files, {
      text: 'aseo',
      context: 'platform',
      job_context: ctx,
      reportProgress,
    });
    await handler({ files, params: { context: 'PLATFORM' }, context: ctx });
    expect(support.scan).toHaveBeenLastCalledWith(
      files,
      expect.objectContaining({ text: null, context: 'store' }),
    );
  });

  it('registers rut and delegates', async () => {
    const registry = new AiScanHandlerRegistry();
    const rut = { scanRutFromFiles: jest.fn().mockResolvedValue('RUT') };
    new RutScanHandlerRegistrar(registry, rut as any).onModuleInit();
    await expect(
      registry.get('rut')!({ files, params: {}, context: ctx, reportProgress }),
    ).resolves.toBe('RUT');
    expect(rut.scanRutFromFiles).toHaveBeenCalledWith(files, { reportProgress });
  });

  it('both registrars together cover the 5 kinds without duplicates', () => {
    const registry = new AiScanHandlerRegistry();
    new FiscalScanHandlersRegistrar(registry, {} as any, {} as any, {} as any, {} as any).onModuleInit();
    new RutScanHandlerRegistrar(registry, {} as any).onModuleInit();
    expect(
      ['rut', 'dian_habilitation', 'dian_resolution', 'invoice_draft', 'support_document_draft'].every((k) =>
        registry.get(k as any),
      ),
    ).toBe(true);
  });
});
