import { Test } from '@nestjs/testing';
import { PrintFormatsService } from '../services/print-formats.service';
import { PrintGatewayService } from '../services/print-gateway.service';
import { PrintFiscalValidatorService } from '../services/print-fiscal-validator.service';
import { FormatAdapterRegistryService } from '../services/format-adapter-registry.service';
import { TemplateVersionsService } from '../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../templates/core/templates-usage.service';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../prisma/seeds/print-templates.seed';
import { PrintTemplateDesignService } from './print-template-design.service';

/**
 * QUI-1199 (S9, P12) — borrador de «Diseñar con Vex» del editor de impresión.
 * Corre contra el `PrintFormatsService` real (AJV, regiones del adapter,
 * catálogo de variables y validador fiscal reales): Vex solo puede dejar en el
 * editor una definición que el botón Guardar aceptaría.
 */
type Definition = Record<string, any>;

const systemDefinition = (formatType: string): Definition =>
  JSON.parse(
    JSON.stringify(SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === formatType)!.definition),
  );

const STORE_LOGO = 'https://cdn.vendix.com/stores/22/logo.png';

function posTicket(): Definition {
  return { ...systemDefinition('pos_sale_ticket'), logo: { url: STORE_LOGO, position: 'left', size_mm: 20 } };
}

function withFooterDisclaimer(definition: Definition, enabled: boolean): Definition {
  return {
    ...definition,
    sections: definition.sections.map((section: Definition) =>
      section.type === 'footer'
        ? {
            ...section,
            fields: section.fields.map((field: Definition) =>
              field.id === 'f_disclaimer' ? { ...field, enabled } : field,
            ),
          }
        : section,
    ),
  };
}

describe('PrintTemplateDesignService (borrador de «Diseñar con Vex» de impresión)', () => {
  let printFormats: PrintFormatsService;
  let service: PrintTemplateDesignService;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        PrintFormatsService,
        PrintFiscalValidatorService,
        FormatAdapterRegistryService,
        { provide: StorePrismaService, useValue: {} },
        { provide: OrganizationPrismaService, useValue: {} },
        { provide: PrintGatewayService, useValue: {} },
        { provide: TemplateVersionsService, useValue: { record: jest.fn(), captureOriginal: jest.fn() } },
        { provide: TemplatesUsageService, useValue: {} },
        {
          provide: DocumentDataProviderRegistry,
          useValue: {
            getProvider: jest.fn().mockReturnValue({ getAvailableTokens: jest.fn().mockReturnValue([]) }),
          },
        },
      ],
    }).compile();
    printFormats = module.get(PrintFormatsService);
    service = new PrintTemplateDesignService(printFormats, module.get(FormatAdapterRegistryService));
  });

  const open = (over: Partial<Parameters<PrintTemplateDesignService['initOrSyncSession']>[0]> = {}) =>
    service.initOrSyncSession({
      storeId: 22,
      userId: 88,
      conversationId: 1,
      formatType: 'pos_sale_ticket',
      draft: { definition: posTicket() },
      ...over,
    });

  it('aplica una definición válida: queda normalizada como se guardaría y se puede deshacer', async () => {
    await open();
    const proposal: Definition = { ...posTicket(), logo: { url: STORE_LOGO, position: 'center', size_mm: 30 } };
    delete proposal.v;

    const applied = await service.apply(22, 1, proposal, 'Logo centrado y más grande');

    expect(applied).toEqual(
      expect.objectContaining({ ok: true, summary: 'Logo centrado y más grande', history_depth: 1, can_discard: true }),
    );
    const definition = applied.ok ? applied.document.definition : {};
    expect(definition.v).toBe(2);
    expect(definition.logo).toEqual({ url: STORE_LOGO, position: 'center', size_mm: 30 });

    const undone = await service.discardLast(22, 1);
    expect(undone).toEqual(expect.objectContaining({ ok: true, history_depth: 0, can_discard: false }));
    const restored: Definition = undone.ok ? (undone.document.definition as Definition) : {};
    expect(undone.ok).toBe(true);
    expect(restored.logo.position).toBe('left');
  });

  it('rechaza variables fuera del catálogo del formato y no toca el borrador', async () => {
    await open();
    const proposal = posTicket();
    const footer = proposal.sections.findIndex((s: Definition) => s.type === 'footer');
    proposal.sections[footer] = { ...proposal.sections[footer], custom_content: 'Gracias {{store.name}} y {{cliente.apodo}}' };

    const result = await service.apply(22, 1, proposal, 'x');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('no se aplicó ningún cambio');
    expect(result.issues).toEqual([
      expect.objectContaining({ field: `sections[${footer}].custom_content`, message: expect.stringContaining('cliente.apodo') }),
    ]);
    expect((await service.getState(22, 1))?.history_depth).toBe(0);
    expect((await service.getState(22, 1))?.document.definition).toEqual(posTicket());
  });

  it('rechaza lo que no pasa el esquema (AJV) con la ruta de cada problema', async () => {
    await open();
    const noPaper = posTicket();
    delete noPaper.paper;
    const badColumns = { ...posTicket(), columns: posTicket().columns.map((c: Definition) => ({ ...c, width_percent: 10 })) };

    const missing = await service.apply(22, 1, noPaper, 'x');
    const widths = await service.apply(22, 1, badColumns, 'x');

    expect(missing.ok).toBe(false);
    expect(!missing.ok && missing.issues?.some((i) => i.message.includes('paper'))).toBe(true);
    expect(widths.ok).toBe(false);
    expect(!widths.ok && widths.error).toContain('sumar 100');
    expect((await service.getState(22, 1))?.history_depth).toBe(0);
  });

  it('rechaza secciones que el formato no admite, con el motivo en español', async () => {
    await open();
    const proposal = posTicket();
    proposal.sections = [
      ...proposal.sections,
      { id: 'sec-qr', type: 'qr_block', title: 'QR', enabled: true, order: 99 },
    ];

    const result = await service.apply(22, 1, proposal, 'x');

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('Este formato no admite la sección «qr_block» (sec-qr)');
    expect(!result.ok && result.issues).toEqual([
      { field: 'sections[id=sec-qr]', message: 'El formato no admite la sección «qr_block».' },
    ]);
  });

  it('aplica las reglas fiscales: leyenda no fiscal del ticket y secciones DIAN de la factura', async () => {
    await open();
    const noDisclaimer = await service.apply(22, 1, withFooterDisclaimer(posTicket(), false), 'x');
    expect(noDisclaimer.ok).toBe(false);
    expect(!noDisclaimer.ok && noDisclaimer.error).toContain('no es factura electrónica');

    const invoice = systemDefinition('fiscal_electronic_invoice');
    await open({ conversationId: 2, formatType: 'fiscal_electronic_invoice', draft: { definition: invoice } });
    const withoutQr = {
      ...invoice,
      sections: invoice.sections.filter((s: Definition) => s.type !== 'fiscal_qr_section'),
    };
    const fiscal = await service.apply(22, 2, withoutQr, 'Sin QR');
    expect(fiscal.ok).toBe(false);
    expect(!fiscal.ok && fiscal.error).toContain('Código QR de Validación DIAN');

    const valid = await service.apply(22, 2, invoice, 'Igual');
    expect(valid.ok).toBe(true);
  });

  it('el logo es siempre el de la tienda: Vex no puede poner otra imagen', async () => {
    await open();
    const swapped = await service.apply(
      22,
      1,
      { ...posTicket(), logo: { url: 'https://otro-sitio.example/logo.png', position: 'right' } },
      'x',
    );
    expect(swapped.ok && swapped.document.definition.logo).toEqual({ url: STORE_LOGO, position: 'right' });

    const noLogo = { ...posTicket() };
    delete noLogo.logo;
    await open({ conversationId: 3, draft: { definition: noLogo } });
    const invented = await service.apply(
      22,
      3,
      { ...noLogo, logo: { url: 'https://otro-sitio.example/logo.png', position: 'center' } },
      'x',
    );
    expect(invented.ok && invented.document.definition.logo).toEqual({ position: 'center' });
  });

  it('read informa si el borrador pasaría el guardado', async () => {
    await open({ draft: { definition: withFooterDisclaimer(posTicket(), false) } });
    const read = await service.read(22, 1);
    expect(read).toEqual(expect.objectContaining({ ok: true, format_type: 'pos_sale_ticket', valid: false }));
    expect(read.ok && read.issues[0].message).toContain('Leyenda No Fiscal');
    expect(await service.read(22, 99)).toEqual({ ok: false, error: expect.stringContaining('No hay un borrador') });
  });

  it('una edición manual entre turnos limpia la pila; reset vuelve a lo inicial', async () => {
    await open();
    await service.apply(22, 1, { ...posTicket(), styles: { compact_mode: true } }, 'Compacto');
    const edited = { ...posTicket(), styles: { show_borders: true } };
    const synced = await open({ draft: { definition: edited } });
    expect(synced.history).toEqual([]);

    await service.apply(22, 1, { ...posTicket(), styles: { compact_mode: true } }, 'Compacto');
    const reset = await service.resetToInitial(22, 1);
    expect(reset.ok && reset.document.definition).toEqual(posTicket());
    expect(reset.ok && reset.history_depth).toBe(0);
  });

  it('aísla sesiones por tienda y bloquea otro formato, otro usuario o un borrador vacío', async () => {
    await open();
    expect(await service.getState(99, 1)).toBeNull();
    await expect(open({ formatType: 'quotation' })).rejects.toThrow('otro formato');
    await expect(open({ userId: 1 })).rejects.toThrow('otro usuario');
    await expect(open({ conversationId: 4, draft: {} })).rejects.toThrow('Falta la definición');
  });

  it('el contexto del turno trae secciones, variables y reglas del formato abierto', async () => {
    await open();
    const context = (await service.buildPromptContext(22, 1))!;
    expect(context).toContain('Ticket de Venta POS (pos_sale_ticket)');
    expect(context).toContain('f_disclaimer = document.non_fiscal_disclaimer');
    expect(context).toContain('- items_table: bloque completo');
    expect(context).toContain('store.name');
    expect(context).toContain('{ id: "f_disclaimer", enabled: true }');
    expect(context).not.toContain('qr_block');

    await open({ conversationId: 2, formatType: 'fiscal_electronic_invoice', draft: { definition: systemDefinition('fiscal_electronic_invoice') } });
    const fiscal = (await service.buildPromptContext(22, 2))!;
    expect(fiscal).toContain('Formato fiscal DIAN');
    expect(fiscal).toContain('fiscal_qr_section');
  });
});
