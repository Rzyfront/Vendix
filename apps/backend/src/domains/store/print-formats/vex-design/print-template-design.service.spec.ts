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
import { PrintLayoutComposerService } from '../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../services/print-template-compiler.service';
import { allPrintFormatProviders } from '../../../../testing/print-format-providers';
import {
  buildPrintSampleData,
  buildPrintVariableCatalog,
} from '../../templates/variables/print-variables.catalog';
import { boundSession, PrintTemplateDesignService } from './print-template-design.service';
import {
  PRINT_TEMPLATE_DESIGN_MAX_DRAFT_CHARS,
  PRINT_TEMPLATE_DESIGN_MAX_SESSION_CHARS,
} from './print-template-design.types';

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

/**
 * QUI-1200 (S6) · The store gallery seen through the scoped client: store 22
 * has a signature (7), a logo for the watermark (11) and a deleted stamp (8);
 * image 9 belongs to store 33.
 */
interface GalleryRow {
  id: number;
  store_id: number;
  kind: 'image';
  alt: string | null;
  app_kind: string | null;
  width: number | null;
  height: number | null;
  deleted_at: Date | null;
}
const GALLERY: GalleryRow[] = [
  { id: 7, store_id: 22, kind: 'image', alt: 'Firma del gerente', app_kind: null, width: 600, height: 200, deleted_at: null },
  { id: 8, store_id: 22, kind: 'image', alt: 'Sello viejo', app_kind: null, width: 400, height: 400, deleted_at: new Date('2026-11-01') },
  { id: 9, store_id: 33, kind: 'image', alt: 'Firma de otra tienda', app_kind: null, width: 600, height: 200, deleted_at: null },
  { id: 11, store_id: 22, kind: 'image', alt: 'Logo grande', app_kind: 'product_page', width: 1200, height: 1200, deleted_at: null },
];
const galleryFindMany = jest.fn(
  ({ where, take, orderBy, select }: { where: Record<string, any>; take?: number; orderBy?: unknown; select: Record<string, boolean> }) => {
    let rows = GALLERY.filter(
      (row) =>
        row.store_id === where.store_id &&
        row.kind === where.kind &&
        (where.id?.in ? where.id.in.includes(row.id) : true) &&
        ('deleted_at' in where ? row.deleted_at === where.deleted_at : true),
    );
    if (orderBy) rows = [...rows].sort((a, b) => b.id - a.id);
    if (take) rows = rows.slice(0, take);
    return Promise.resolve(
      rows.map((row) => Object.fromEntries(Object.keys(select).map((key) => [key, row[key as keyof GalleryRow]]))),
    );
  },
);

function withImages(definition: Definition, ...images: Definition[]): Definition {
  return { ...definition, sections: [...definition.sections, ...images] };
}

const signature = (image: Definition = {}): Definition => ({
  id: 'img_firma',
  type: 'image',
  title: 'Firma',
  enabled: true,
  order: 95,
  image: { source: 'media', media_id: 7, width_mm: 40, align: 'center', ...image },
});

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
  let gateway: PrintGatewayService;
  let service: PrintTemplateDesignService;
  // The store format row: none by default (the system template is the base).
  const storedConfig = jest.fn();

  beforeEach(async () => {
    storedConfig.mockReset();
    storedConfig.mockResolvedValue(null);
    const module = await Test.createTestingModule({
      providers: [
        PrintFormatsService,
        PrintFiscalValidatorService,
        FormatAdapterRegistryService,
        PrintGatewayService,
        PrintLayoutComposerService,
        PrintTemplateCompilerService,
        {
          // The REAL gateway runs over this fake store: no stored config, the system templates as base.
          provide: StorePrismaService,
          useValue: {
            stores: { findFirst: jest.fn().mockResolvedValue({ organization_id: 1 }) },
            store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
            store_print_format_configs: { findFirst: storedConfig },
            store_app_media: { findMany: galleryFindMany },
            print_templates: {
              findFirst: jest.fn(({ where }: { where: { format_type: string } }) => {
                const found = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === where.format_type);
                return Promise.resolve(found ? { definition: JSON.parse(JSON.stringify(found.definition)) } : null);
              }),
            },
          },
        },
        { provide: OrganizationPrismaService, useValue: {} },
        { provide: TemplateVersionsService, useValue: { record: jest.fn(), captureOriginal: jest.fn(), forget: jest.fn().mockResolvedValue(undefined) } },
        { provide: TemplatesUsageService, useValue: {} },
        {
          provide: DocumentDataProviderRegistry,
          useValue: {
            getProvider: jest.fn((formatType: string) => ({
              getAvailableTokens: jest.fn().mockReturnValue([]),
              getSampleData: jest.fn().mockImplementation(() => {
                const tokens = allPrintFormatProviders().get(formatType as never)?.getAvailableTokens() ?? [];
                return Promise.resolve(buildPrintSampleData(buildPrintVariableCatalog(formatType as never, tokens)));
              }),
            })),
          },
        },
      ],
    }).compile();
    printFormats = module.get(PrintFormatsService);
    gateway = module.get(PrintGatewayService);
    galleryFindMany.mockClear();
    service = new PrintTemplateDesignService(
      printFormats,
      module.get(FormatAdapterRegistryService),
      module.get(StorePrismaService),
    );
  });

  const open = (over: Partial<Parameters<PrintTemplateDesignService['initOrSyncSession']>[0]> = {}) =>
    service.initOrSyncSession({
      storeId: 22,
      organizationId: 5,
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
    // QUI-1442: on a ticket the size is the logo's longest side (`fit`); sheets keep `exact` (QUI-1200 D1).
    expect(definition.logo).toEqual({ url: STORE_LOGO, position: 'center', size_mm: 30, sizing: 'fit' });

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

  /**
   * r7 H7 · Historia: como dueño, mi ticket guardado tiene una variable vieja
   * que ya no existe; le pido a Vex «logo centrado» y la propuesta se aplica
   * sin que Vex tenga que «arreglar» algo que no le pedí. Una variable NUEVA
   * inválida sigue rechazándose.
   */
  it('r7 H7 · lo heredado de lo guardado no rechaza la propuesta; lo nuevo sí', async () => {
    const legacy = posTicket();
    const footer = legacy.sections.findIndex((s: Definition) => s.type === 'footer');
    legacy.sections[footer] = { ...legacy.sections[footer], custom_content: 'Gracias {{cliente.apodo}}' };
    storedConfig.mockResolvedValue({ template_id: null, overrides: legacy });
    await open({ draft: { definition: legacy } });

    const centered = { ...JSON.parse(JSON.stringify(legacy)), logo: { url: STORE_LOGO, position: 'center', size_mm: 30 } };
    const applied = await service.apply(22, 1, centered, 'Logo centrado');
    expect(applied.ok).toBe(true);

    const worse = JSON.parse(JSON.stringify(centered));
    worse.sections[footer].custom_content = 'Gracias {{cliente.apodo}} {{cliente.mote}}';
    const rejected = await service.apply(22, 1, worse, 'x');
    expect(rejected.ok).toBe(false);
    expect(!rejected.ok && rejected.issues).toEqual([expect.objectContaining({ message: expect.stringContaining('cliente.mote') })]);

    // A store template session (template_id) gets the stored template as baseline.
    jest
      .spyOn(printFormats, 'getLibraryTemplate')
      .mockResolvedValue({ id: 40, format_type: 'pos_sale_ticket', is_system: false, store_id: 22, definition: legacy } as never);
    const template = jest.spyOn(printFormats, 'reviewTemplateDefinition');
    await open({ conversationId: 2, templateId: 40, draft: { definition: legacy } });
    expect((await service.apply(22, 2, centered, 'Logo centrado')).ok).toBe(true);
    expect(template).toHaveBeenCalledWith('pos_sale_ticket', expect.anything(), { baselineDefinition: expect.objectContaining({ sections: expect.any(Array) }) });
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

  /**
   * QUI-1200 D1 · Historia: le pido a Vex «el logo más grande»; desde entonces
   * el logo imprime a su tamaño real. Si Vex solo lo mueve, el logo conserva el
   * modo anterior y sigue imprimiendo igual que antes.
   */
  it('QUI-1200 · cambiar size_mm pasa el logo a tamaño exacto; moverlo conserva el modo', async () => {
    await open();
    const moved = await service.apply(
      22,
      1,
      { ...posTicket(), logo: { url: STORE_LOGO, position: 'right', size_mm: 20 } },
      'Logo a la derecha',
    );
    expect(moved.ok && moved.document.definition.logo).toEqual({ url: STORE_LOGO, position: 'right', size_mm: 20 });

    const bigger = await service.apply(
      22,
      1,
      { ...posTicket(), logo: { url: STORE_LOGO, position: 'right', size_mm: 60 } },
      'Logo de 60 mm',
    );
    expect(bigger.ok && bigger.document.definition.logo).toEqual({
      url: STORE_LOGO,
      position: 'right',
      size_mm: 60,
      sizing: 'fit',
    });
  });

  it('QUI-1200 r1 H4 · un logo exacto no vuelve al modo anterior si la propuesta omite sizing', async () => {
    await open({
      draft: { definition: { ...posTicket(), logo: { url: STORE_LOGO, position: 'center', size_mm: 60, sizing: 'exact' } } },
    });
    // «Agrega el número de mesa»: the proposal repeats the logo without `sizing`.
    const next = await service.apply(
      22,
      1,
      { ...posTicket(), logo: { url: STORE_LOGO, position: 'center', size_mm: 60 } },
      'Número de mesa',
    );
    expect(next.ok && next.document.definition.logo).toEqual({
      url: STORE_LOGO,
      position: 'center',
      size_mm: 60,
      sizing: 'exact',
    });
  });

  it('QUI-1442 · en un ticket sin tamaño elegido, la medida de la propuesta es la que imprime', async () => {
    for (const [conversationId, size_mm] of [[1, 28], [4, 14]]) {
      await open({
        conversationId,
        draft: { definition: { ...posTicket(), logo: { url: STORE_LOGO, position: 'center' } } },
      });
      const sized = await service.apply(
        22,
        conversationId,
        { ...posTicket(), logo: { url: STORE_LOGO, position: 'center', size_mm } },
        'Tamaño del logo',
      );
      expect(sized.ok && sized.document.definition.logo).toEqual({
        url: STORE_LOGO,
        position: 'center',
        size_mm,
        sizing: 'fit',
      });
    }
  });

  it('QUI-1200 r1 H3 · pasar el logo a «Ancho» lo deja en tamaño exacto (como el panel)', async () => {
    await open();
    const wide = await service.apply(22, 1, { ...posTicket(), logo: { url: STORE_LOGO, position: 'full' } }, 'Logo a todo el ancho');
    expect(wide.ok && wide.document.definition.logo).toEqual({ url: STORE_LOGO, position: 'full', sizing: 'exact' });
  });

  it('read informa si el borrador pasaría el guardado y lista también lo heredado (r7 H7)', async () => {
    storedConfig.mockResolvedValue({ template_id: null, overrides: withFooterDisclaimer(posTicket(), false) });
    await open({ draft: { definition: withFooterDisclaimer(posTicket(), false) } });
    const read = await service.read(22, 1);
    // Stored without the legend: saving it as it is passes (legacy), and Vex still hears about it.
    expect(read).toEqual(expect.objectContaining({ ok: true, format_type: 'pos_sale_ticket', valid: true }));
    expect(read.ok && read.issues[0].message).toContain('Leyenda No Fiscal');

    await open({ conversationId: 3 });
    await service.apply(22, 3, { ...posTicket(), styles: { compact_mode: true } }, 'Compacto');
    const fresh = await service.read(22, 3);
    expect(fresh).toEqual(expect.objectContaining({ ok: true, valid: true, issues: [] }));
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

  describe('a redesign of a store format prints what the proposal says (r2 H1, D101)', () => {
    const count = (html: string, needle: string) => html.split(needle).length - 1;

    /** A full redesign that keeps no id: every section and column renamed. */
    function renamedRedesign(): Definition {
      const base = posTicket();
      return {
        ...base,
        sections: base.sections.map((section: Definition, i: number) => ({
          ...section,
          id: `nuevo_${i}_${section.type}`,
          order: i + 1,
        })),
        columns: base.columns.map((column: Definition, i: number) => ({ ...column, id: `nueva_col_${i}` })),
      };
    }

    it('renamed ids: the base blocks come back hidden, the printed HTML has no duplicates and columns sum 100', async () => {
      await open();
      const applied = await service.apply(22, 1, renamedRedesign(), 'Rediseño completo');
      expect(applied.ok).toBe(true);
      const definition = applied.ok ? (applied.document.definition as Definition) : {};

      // What apply stores as `overrides` is what prints: the same preview path of the gateway.
      const preview = await gateway.preview(22, 'pos_sale_ticket', definition);

      // The composer draws each block once; a base block brought back would draw it twice.
      for (const block of ['header', 'doc-info', 'items', 'totals']) {
        expect(count(preview.html, `class="print-section section-${block}"`)).toBe(1);
      }
      expect(preview.definition.sections.filter((section) => section.enabled)).toHaveLength(
        renamedRedesign().sections.length,
      );
      const printedColumns = (preview.definition.columns ?? []).filter((column) => column.enabled);
      expect(printedColumns.reduce((sum, column) => sum + column.width_percent, 0)).toBe(100);
      expect(printedColumns.map((column) => column.id)).toEqual(renamedRedesign().columns.map((c: Definition) => c.id));
    });

    it('omitted blocks (a section and a column dropped) are completed hidden, same ids', async () => {
      await open();
      const proposal = posTicket();
      proposal.sections = proposal.sections.filter((s: Definition) => s.id !== 'sec_customer');
      proposal.columns = [
        { ...proposal.columns[0], width_percent: 70 },
        { ...proposal.columns[2], width_percent: 30 },
      ];

      const applied = await service.apply(22, 1, proposal, 'Sin cliente ni cantidad');

      const definition = applied.ok ? (applied.document.definition as Definition) : {};
      expect(applied.ok).toBe(true);
      expect(definition.sections.find((s: Definition) => s.id === 'sec_customer')).toEqual(
        expect.objectContaining({ enabled: false }),
      );
      expect(definition.columns.find((c: Definition) => c.id === 'col_qty')).toEqual(
        expect.objectContaining({ enabled: false }),
      );
      const preview = await gateway.preview(22, 'pos_sale_ticket', definition);
      expect(preview.html).not.toContain('class="print-section section-customer"');
      expect(count(preview.html, 'class="print-section section-items"')).toBe(1);
      const enabled = (preview.definition.columns ?? []).filter((column) => column.enabled);
      expect(enabled.reduce((sum, column) => sum + column.width_percent, 0)).toBe(100);
    });

    it('a proposal whose merged result breaks a fiscal rule is rejected with the usual shape', async () => {
      await open();
      const proposal = withFooterDisclaimer(posTicket(), false);

      const result = await service.apply(22, 1, proposal, 'Sin leyenda');

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toContain('no se aplicó ningún cambio');
      expect(result.error).toContain('Leyenda No Fiscal');
    });

    it('H28 · a draft above the size cap is not opened and a proposal above it is not applied', async () => {
      const huge = { ...posTicket(), notes: 'x'.repeat(PRINT_TEMPLATE_DESIGN_MAX_DRAFT_CHARS + 1) };
      await expect(open({ draft: { definition: huge } })).rejects.toThrow('demasiado grande');
      await open();
      const result = await service.apply(22, 1, huge, 'Enorme');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('demasiado grande');
    });

    it('r4 H9 · the serialized session stays within its cap: the oldest undo steps go first', () => {
      const big = (n: number) => ({ definition: { v: 2, notes: String(n).repeat(100_000) } });
      const session = {
        store_id: 22,
        user_id: 88,
        conversation_id: 1,
        format_type: 'pos_sale_ticket' as const,
        initial_document: big(1),
        current_document: big(2),
        history: [3, 4, 5, 6, 7, 8].map((n) => ({ summary: `c${n}`, previous: big(n), at: '' })),
        last_summary: null,
        updated_at: '',
      };

      const { session: bounded, serialized } = boundSession(session);

      expect(serialized.length).toBeLessThanOrEqual(PRINT_TEMPLATE_DESIGN_MAX_SESSION_CHARS);
      expect(JSON.parse(serialized)).toEqual(bounded);
      expect(bounded.history.map((change) => change.summary)).toEqual(['c6', 'c7', 'c8']);
      expect(bounded.current_document).toBe(session.current_document);
      expect(bounded.initial_document).toBe(session.initial_document);
      expect(boundSession({ ...session, history: [] }).session.history).toEqual([]);
    });

    it('H13 · a template_id that is not visible to the store or is of another format is rejected', async () => {
      const lookup = jest.spyOn(printFormats, 'getLibraryTemplate');
      lookup.mockRejectedValueOnce(new Error('not found'));
      await expect(open({ templateId: 77 })).rejects.toThrow('no existe o no está disponible');
      expect(lookup).toHaveBeenCalledWith(22, 5, 77);
      lookup.mockResolvedValueOnce({ id: 78, format_type: 'quotation', is_system: false, store_id: 22 } as never);
      await expect(open({ templateId: 78 })).rejects.toThrow('es de otro formato');
      lookup.mockRestore();
    });

    it('r8 H11 · a template the store cannot save (system, another store, organization without its permission) opens no session', async () => {
      const lookup = jest.spyOn(printFormats, 'getLibraryTemplate');
      lookup.mockResolvedValueOnce({ id: 1, format_type: 'pos_sale_ticket', is_system: true, store_id: null } as never);
      await expect(open({ templateId: 1 })).rejects.toThrow('no se puede cambiar desde la tienda');
      lookup.mockResolvedValueOnce({ id: 2, format_type: 'pos_sale_ticket', is_system: false, store_id: null } as never);
      await expect(open({ templateId: 2 })).rejects.toThrow('no se puede cambiar desde la tienda');
      expect(await service.getState(22, 1)).toBeNull();
      lookup.mockRestore();
    });

    it('r8 H11 · the baseline is what is stored, not the draft the client sends', async () => {
      const smuggled = posTicket();
      const footer = smuggled.sections.findIndex((s: Definition) => s.type === 'footer');
      smuggled.sections[footer] = { ...smuggled.sections[footer], custom_content: 'Gracias {{cliente.apodo}}' };
      // Nothing stored has that variable: claiming it as «the starting point» must not let it through.
      await open({ draft: { definition: smuggled } });

      const result = await service.apply(22, 1, smuggled, 'x');

      expect(result.ok).toBe(false);
      expect(!result.ok && result.issues).toEqual([expect.objectContaining({ message: expect.stringContaining('cliente.apodo') })]);
    });

    it('r8 H11 · a thread stays bound to the template it was opened on', async () => {
      jest
        .spyOn(printFormats, 'getLibraryTemplate')
        .mockResolvedValue({ id: 9, format_type: 'pos_sale_ticket', is_system: false, store_id: 22, definition: posTicket() } as never);
      await open({ templateId: 9 });
      await expect(open({ templateId: 10 })).rejects.toThrow('pertenece a otra plantilla');
      await expect(open({ templateId: null })).rejects.toThrow('pertenece a otra plantilla');
      expect((await open({ templateId: 9 })).template_id).toBe(9);
    });

    it('a template (library or store) is saved whole: no base block is added to it', async () => {
      jest
        .spyOn(printFormats, 'getLibraryTemplate')
        .mockResolvedValue({ id: 9, format_type: 'pos_sale_ticket', is_system: false, store_id: 22, definition: posTicket() } as never);
      await open({ templateId: 9 });
      const applied = await service.apply(22, 1, renamedRedesign(), 'Rediseño completo');
      const definition = applied.ok ? (applied.document.definition as Definition) : {};
      expect(applied.ok).toBe(true);
      expect(definition.sections.map((s: Definition) => s.id)).toEqual(
        renamedRedesign().sections.map((s: Definition) => s.id),
      );
    });

    it('the turn context tells Vex to keep the real ids and lists them', async () => {
      await open();
      const context = (await service.buildPromptContext(22, 1))!;
      expect(context).toContain('conserva los `id` existentes');
      expect(context).toContain('para quitar un bloque usa `enabled:false`');
      expect(context).not.toContain('kebab-case');
      expect(context).toContain('- sections: sec_header, sec_doc_info, sec_customer, sec_items, sec_totals, sec_footer');
      expect(context).toContain('- columns: col_desc, col_qty, col_tot');
    });
  });
  /**
   * QUI-1200 (S6) · Historia: como dueño, en «Diseñar con Vex» del Ticket POS
   * pido «pon la firma al pie» y «agrega una contramarca con el logo al 10 %»:
   * Vex solo ve y usa imágenes de MI galería; una imagen de otra tienda, una
   * borrada o una URL se le devuelven sin aplicar nada.
   */
  describe('QUI-1200 · Vex con imágenes de la galería de la tienda', () => {
    it('lista solo las imágenes activas de la tienda, sin URL, y marca las que el borrador ya usa', async () => {
      await open({ draft: { definition: withImages(posTicket(), signature()) } });

      const listed = await service.listImages(22, 1);

      expect(listed).toEqual({
        ok: true,
        images: [
          { id: 11, alt: 'Logo grande', width: 1200, height: 1200, in_draft: false },
          { id: 7, alt: 'Firma del gerente', width: 600, height: 200, in_draft: true },
        ],
      });
      for (const [args] of galleryFindMany.mock.calls) {
        expect(args.where.store_id).toBe(22);
        expect(args.select).not.toHaveProperty('s3_key');
      }
      expect(galleryFindMany.mock.calls[0][0].take).toBe(30);
      expect(await service.listImages(33, 1)).toEqual({ ok: false, error: expect.any(String) });
    });

    it('acepta la firma al pie y la contramarca del logo al 10 %; se puede deshacer', async () => {
      await open();
      const watermark: Definition = {
        id: 'img_contramarca',
        type: 'image',
        title: 'Contramarca',
        enabled: true,
        order: 96,
        image: { source: 'media', media_id: 11, mode: 'watermark', watermark_position: 'center', opacity: 10, width_mm: 50 },
      };

      const applied = await service.apply(22, 1, withImages(posTicket(), signature(), watermark), 'Firma al pie y contramarca');

      expect(applied.ok).toBe(true);
      const sections = applied.ok ? (applied.document.definition.sections as Definition[]) : [];
      expect(sections.find((s) => s.id === 'img_firma')?.image).toEqual(
        expect.objectContaining({ source: 'media', media_id: 7, width_mm: 40 }),
      );
      expect(sections.find((s) => s.id === 'img_contramarca')?.image).toEqual(
        expect.objectContaining({ mode: 'watermark', opacity: 10, media_id: 11 }),
      );

      // Move, resize and remove are edits of the whole definition too.
      const moved = await service.apply(22, 1, withImages(posTicket(), signature({ width_mm: 25 })), 'Firma más pequeña');
      expect(moved.ok && (moved.document.definition.sections as Definition[]).some((s) => s.id === 'img_contramarca')).toBe(false);
      expect(moved.ok && moved.history_depth).toBe(2);
      const undone = await service.discardLast(22, 1);
      expect(undone.ok && (undone.document.definition.sections as Definition[]).some((s) => s.id === 'img_contramarca')).toBe(true);
    });

    it('rechaza una imagen de otra tienda o inexistente sin aplicar nada', async () => {
      await open();
      for (const mediaId of [9, 404]) {
        const result = await service.apply(22, 1, withImages(posTicket(), signature({ media_id: mediaId })), 'x');
        expect(result.ok).toBe(false);
        if (result.ok) continue;
        expect(result.error).toContain('no se aplicó ningún cambio');
        expect(result.issues).toEqual([
          expect.objectContaining({
            field: `sections[${posTicket().sections.length}].image.media_id`,
            message: expect.stringContaining(`La imagen ${mediaId} no está en la galería`),
          }),
        ]);
      }
      expect((await service.getState(22, 1))?.history_depth).toBe(0);
      expect((await service.getState(22, 1))?.document.definition).toEqual(posTicket());
    });

    it('rechaza una URL en el bloque Imagen', async () => {
      await open();
      const result = await service.apply(
        22,
        1,
        withImages(posTicket(), signature({ url: 'https://evil.example/firma.png' })),
        'x',
      );
      expect(result.ok).toBe(false);
      expect(!result.ok && result.issues).toEqual([
        expect.objectContaining({ field: `sections[${posTicket().sections.length}].image`, message: expect.stringContaining('no lleva URL') }),
      ]);
    });

    it('una imagen borrada solo vale si el borrador ya la ponía (sigue imprimiendo)', async () => {
      await open();
      const fresh = await service.apply(22, 1, withImages(posTicket(), signature({ media_id: 8 })), 'Sello');
      expect(fresh.ok).toBe(false);

      await open({ conversationId: 2, draft: { definition: withImages(posTicket(), signature({ media_id: 8 })) } });
      const kept = await service.apply(
        22,
        2,
        withImages({ ...posTicket(), logo: { url: STORE_LOGO, position: 'center', size_mm: 20 } }, signature({ media_id: 8 })),
        'Logo centrado',
      );
      expect(kept.ok).toBe(true);
    });

    it('r2 H3 · en una plantilla de la organización no ofrece la galería y rechaza una imagen de ella antes de proponerla', async () => {
      jest
        .spyOn(printFormats, 'getLibraryTemplate')
        .mockResolvedValue({ id: 40, format_type: 'pos_sale_ticket', is_system: false, store_id: null, definition: posTicket() } as never);
      jest.spyOn(printFormats, 'canManageOrganizationTemplates').mockReturnValue(true);
      const session = await open({ templateId: 40 });
      expect(session.organization_template).toBe(true);

      expect(await service.listImages(22, 1)).toEqual({ ok: true, images: [], organization_template: true });
      expect(galleryFindMany).not.toHaveBeenCalled();

      const rejected = await service.apply(22, 1, withImages(posTicket(), signature()), 'Firma al pie');
      expect(rejected.ok).toBe(false);
      expect(!rejected.ok && rejected.issues).toEqual([
        expect.objectContaining({
          field: `sections[${posTicket().sections.length}].image.source`,
          message: expect.stringContaining('solo se admite el logo de la tienda'),
        }),
      ]);
      expect((await service.getState(22, 1))?.history_depth).toBe(0);

      const logo = await service.apply(22, 1, withImages(posTicket(), signature({ source: 'store_logo', media_id: undefined })), 'Logo al pie');
      expect(logo.ok).toBe(true);

      const context = (await service.buildPromptContext(22, 1))!;
      expect(context).toContain('PLANTILLA DE LA ORGANIZACIÓN');
    });

    it('r2 H3 · en una plantilla de la tienda y en el formato la galería sigue disponible', async () => {
      jest
        .spyOn(printFormats, 'getLibraryTemplate')
        .mockResolvedValue({ id: 9, format_type: 'pos_sale_ticket', is_system: false, store_id: 22, definition: posTicket() } as never);
      const session = await open({ templateId: 9 });
      expect(session.organization_template).toBeUndefined();
      expect((await service.listImages(22, 1)).ok && (await service.listImages(22, 1) as { images: unknown[] }).images.length).toBe(2);
      expect((await service.buildPromptContext(22, 1))!).not.toContain('PLANTILLA DE LA ORGANIZACIÓN');
    });

    it('el contexto del turno explica el bloque Imagen y la herramienta de la galería, sin listar imágenes', async () => {
      await open();
      const context = (await service.buildPromptContext(22, 1))!;
      expect(context).toContain('vex_print_template_list_images');
      expect(context).toContain('type: "image"');
      expect(context).toContain('Contramarca (mode "watermark")');
      expect(context).toContain('opacity 5-30');
      expect(context).toContain('nunca pongas URL');
      expect(context).not.toContain('Firma del gerente');
      expect(galleryFindMany).not.toHaveBeenCalled();
    });
  });
});
