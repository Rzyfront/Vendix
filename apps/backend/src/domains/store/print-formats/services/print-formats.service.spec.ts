import { Prisma } from '@prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PrintFormatsService, ALL_FORMAT_TYPES } from './print-formats.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { PrintGatewayService } from './print-gateway.service';
import { PrintFiscalValidatorService } from './print-fiscal-validator.service';
import { TemplateVersionsService } from '../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../templates/core/templates-usage.service';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { FormatAdapterRegistryService } from './format-adapter-registry.service';
import { PrintFormatDefinition } from '../interfaces/print-format.interface';
import { ApplyTicketLogoSizeDto } from '../dto/print-format-config.dto';

/**
 * E.1 «Distintos formatos de vista» — el contrato de lectura/persistencia que
 * el selector de formato de la factura y de la vista de detalle necesitan:
 *
 *   1. `listStoreFormats`  → «leer los formatos disponibles» (con el estado
 *      real de la tienda, no un catálogo estático).
 *   2. `getStoreFormatDetail` → «cuál es el de la tienda por defecto» (el
 *      `template_id` efectivo que el selector debe preseleccionar).
 *   3. `updateStoreFormat` → «que un template_id elegido viaje», pero a nivel
 *      de PERSISTENCIA: el valor que el selector guarda sí llega a la fila de
 *      `store_print_format_configs`, no sólo a la respuesta HTTP.
 *
 * Antes de este spec, `PrintFormatsService` — el servicio detrás de
 * `GET /store/print-formats`, `GET /store/print-formats/:formatType` y
 * `PUT /store/print-formats/:formatType` — no tenía NINGUNA prueba directa.
 * Los 5 suites existentes del dominio cubren proveedores, el compilador de
 * plantillas, el validador fiscal y el enlace perfil↔plantilla dentro del
 * gateway, pero ninguno pasa por este servicio.
 */
describe('PrintFormatsService — contrato de lectura y persistencia del selector de formato', () => {
  const baseDefinition: PrintFormatDefinition = {
    paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 10, copies: 1 },
    sections: [],
  };

  function buildStorePrismaStub(overrides: {
    configs?: unknown[];
    findFirstConfig?: unknown;
  }) {
    return {
      store_print_format_configs: {
        findMany: jest.fn().mockResolvedValue(overrides.configs ?? []),
        findFirst: jest.fn().mockResolvedValue(overrides.findFirstConfig ?? null),
        create: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn().mockResolvedValue({ id: 1 }),
        delete: jest.fn().mockResolvedValue({ id: 1 }),
      },
    };
  }

  async function build(
    storePrismaStub: ReturnType<typeof buildStorePrismaStub>,
    gatewayExtras: Partial<Record<'isTemplateAssignable' | 'resolveBaseDefinition' | 'mergeDefinition', jest.Mock>> = {},
    fiscalValidator: unknown = { assertFiscalCompliance: jest.fn() },
  ): Promise<PrintFormatsService> {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrintFormatsService,
        { provide: StorePrismaService, useValue: storePrismaStub },
        { provide: OrganizationPrismaService, useValue: {} },
        { provide: TemplateVersionsService, useValue: {
            record: jest.fn().mockResolvedValue(undefined),
            captureOriginal: jest.fn().mockResolvedValue(undefined),
            forget: jest.fn().mockResolvedValue(undefined),
          } },
        {
          provide: TemplatesUsageService,
          useValue: { printTemplateUses: jest.fn().mockResolvedValue(new Map()), assertNotInUse: jest.fn() },
        },
        {
          provide: PrintGatewayService,
          useValue: {
            resolveEffectiveConfig: jest.fn().mockResolvedValue({
              definition: baseDefinition,
              is_active: true,
              gateway_enabled: false,
              is_customized: false,
            }),
            isTemplateAssignable: jest.fn().mockResolvedValue(true),
            ...gatewayExtras,
          },
        },
        { provide: PrintFiscalValidatorService, useValue: fiscalValidator },
        {
          provide: DocumentDataProviderRegistry,
          useValue: { getProvider: jest.fn().mockReturnValue({ getAvailableTokens: jest.fn().mockReturnValue([]) }) },
        },
        // [print-editor-dsk P7] — New constructor dependency: wired to the
        // real `FormatAdapterRegistryService` so the `availableRegions`
        // allowlist runs at runtime. The adapter table is in-memory only,
        // so the bare service (no Test double needed) covers every test.
        FormatAdapterRegistryService,
      ],
    }).compile();

    return module.get(PrintFormatsService);
  }

  describe('cash_session_close — formato siempre activo', () => {
    it('el listado lo reporta activo y always_active aunque la fila guardada diga false', async () => {
      const prisma = buildStorePrismaStub({
        configs: [
          {
            format_type: 'cash_session_close',
            is_active: false,
            gateway_enabled: true,
            template: null,
            overrides: null,
            updated_at: new Date('2026-08-20'),
          },
        ],
      });
      const service = await build(prisma);

      const formats = await service.listStoreFormats(10, 3);

      expect(formats.find((f) => f.format_type === 'cash_session_close')).toMatchObject({
        is_active: true,
        always_active: true,
      });
      expect(formats.find((f) => f.format_type === 'quotation')).toMatchObject({
        always_active: false,
      });
    });

    it('r4 H10 · los interruptores (activo, gateway) no escriben la «Original»; un cambio de contenido sí', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: null, overrides: null },
      });
      const service = await build(prisma);
      const versions = (service as unknown as { versions: { captureOriginal: jest.Mock } }).versions;
      versions.captureOriginal.mockRejectedValue(new Error('lock_timeout'));

      await service.updateStoreFormat(10, 3, 'quotation', { is_active: false });
      await service.activateGateway(10, 3, 'quotation');
      expect(versions.captureOriginal).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalledTimes(2);

      await expect(service.updateStoreFormat(10, 3, 'quotation', { template_id: null })).rejects.toThrow('lock_timeout');
      expect(versions.captureOriginal).toHaveBeenCalledTimes(1);
    });

    it('updateStoreFormat con is_active:false se rechaza con PRINT_CONFIG_VALIDATION_001', async () => {
      const prisma = buildStorePrismaStub({
        configs: [],
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: null, overrides: null },
      });
      const service = await build(prisma);

      await expect(
        service.updateStoreFormat(10, 3, 'cash_session_close', { is_active: false }),
      ).rejects.toMatchObject({ errorCode: 'PRINT_CONFIG_VALIDATION_001' });
    });
  });

  describe('QUI-1442 — «Aplicar a todos mis tickets»', () => {
    const roll = (format: string, extra: Partial<PrintFormatDefinition> = {}) =>
      ({ paper: { format, is_roll: true }, sections: [], ...extra }) as unknown as PrintFormatDefinition;

    async function buildTickets() {
      const service = await build(buildStorePrismaStub({}));
      const definitions: Record<string, PrintFormatDefinition> = {
        pos_sale_ticket: roll('thermal_80', { logo: { position: 'full', opacity: 80 } }),
        dispatch_ticket: roll('thermal_58'),
        cash_session_close: roll('thermal_80', { custom_template: '<p>{{store.name}}</p>' }),
        kitchen_ticket: roll('thermal_80'),
      };
      const gateway = (service as unknown as { gateway: { resolveEffectiveConfig: jest.Mock } }).gateway;
      gateway.resolveEffectiveConfig.mockImplementation(async (_store: number, type: string) => ({
        definition: definitions[type] ?? baseDefinition,
        is_active: type !== 'dispatch_ticket',
        gateway_enabled: false,
        is_customized: false,
      }));
      const save = jest.spyOn(service, 'updateStoreFormat').mockResolvedValue({} as never);
      return { service, save };
    }

    it('cambia los tickets en rollo, cada uno a la medida de su papel, y nada más', async () => {
      const { service, save } = await buildTickets();

      const result = await service.applyTicketLogoSize(10, 3, { preset: 'large' });

      expect(result.updated.map((row) => row.format_type).sort()).toEqual(['dispatch_ticket', 'pos_sale_ticket']);
      expect(result.failed).toEqual([]);
      // El de texto libre no cambia, y se dice cuál es.
      expect(result.skipped).toEqual([{ format_type: 'cash_session_close', name: expect.any(String) }]);
      const saved = Object.fromEntries(save.mock.calls.map(([, , type, dto]) => [type, dto]));
      expect(saved['pos_sale_ticket'].overrides?.logo).toEqual({
        position: 'center',
        opacity: 80,
        size_mm: 42,
        sizing: 'fit',
      });
      expect(saved['dispatch_ticket'].overrides?.logo).toEqual({ size_mm: 30, sizing: 'fit' });
      // Un ticket apagado sigue apagado.
      expect(saved['dispatch_ticket']).toMatchObject({ is_active: false, gateway_enabled: false });
    });

    it('acepta un tamaño con nombre o una medida, no los dos ni ninguno', () => {
      const messages = (body: object) =>
        validateSync(plainToInstance(ApplyTicketLogoSizeDto, body)).flatMap((e) => Object.values(e.constraints ?? {}));

      expect(messages({ preset: 'large' })).toEqual([]);
      expect(messages({ size_mm: 33 })).toEqual([]);
      expect(messages({ preset: 'large', size_mm: 33 })).toEqual([
        'Elige un tamaño con nombre o una medida en milímetros, no los dos.',
      ]);
      expect(messages({})).toEqual(['Elige un tamaño de logo: Pequeño, Mediano o Grande.']);
    });

    it('un ticket que no se puede guardar no detiene a los demás', async () => {
      const { service, save } = await buildTickets();
      save.mockRejectedValueOnce(new Error('db'));

      const result = await service.applyTicketLogoSize(10, 3, { size_mm: 33 });

      expect(result.failed).toEqual([
        expect.objectContaining({ format_type: 'pos_sale_ticket', message: expect.stringContaining('No se pudo guardar') }),
      ]);
      expect(result.updated).toHaveLength(1);
      expect(save.mock.calls[1][3].overrides?.logo).toMatchObject({ size_mm: 33 });
    });
  });

  describe('listStoreFormats — catálogo de 10 formatos con el estado real de la tienda', () => {
    it('sin configuración guardada, cada formato cae al default: activo, sin gateway, plantilla del sistema', async () => {
      const prisma = buildStorePrismaStub({ configs: [] });
      const service = await build(prisma);

      const formats = await service.listStoreFormats(10, 3);

      expect(formats).toHaveLength(ALL_FORMAT_TYPES.length);
      const invoiceFormat = formats.find((f) => f.format_type === 'fiscal_electronic_invoice');
      expect(invoiceFormat).toMatchObject({
        is_configured: false,
        is_active: true,
        gateway_enabled: false,
        template_name: 'Por defecto del sistema',
      });
    });

    it('con configuración guardada, expone la plantilla y el estado real de la tienda para ese formato', async () => {
      const prisma = buildStorePrismaStub({
        configs: [
          {
            format_type: 'fiscal_electronic_invoice',
            is_active: false,
            gateway_enabled: true,
            template: { name: 'Factura DIAN — Minimalista' },
            overrides: null,
            updated_at: new Date('2026-08-20'),
          },
        ],
      });
      const service = await build(prisma);

      const formats = await service.listStoreFormats(10, 3);
      const invoiceFormat = formats.find((f) => f.format_type === 'fiscal_electronic_invoice');

      expect(invoiceFormat).toMatchObject({
        is_configured: true,
        is_active: false,
        gateway_enabled: true,
        template_name: 'Factura DIAN — Minimalista',
      });

      // El resto de los 9 formatos no tiene fila propia: siguen en default.
      const untouched = formats.filter((f) => f.format_type !== 'fiscal_electronic_invoice');
      expect(untouched.every((f) => f.is_configured === false)).toBe(true);
    });

    it('overrides sin template asignado se anuncia como "Personalizado (Overrides)"', async () => {
      const prisma = buildStorePrismaStub({
        configs: [
          {
            format_type: 'quotation',
            is_active: true,
            gateway_enabled: true,
            template: null,
            overrides: { styles: { primary_color: '#000000' } },
            updated_at: new Date('2026-08-20'),
          },
        ],
      });
      const service = await build(prisma);

      const formats = await service.listStoreFormats(10, 3);
      const quotation = formats.find((f) => f.format_type === 'quotation');

      expect(quotation?.template_name).toBe('Personalizado (Overrides)');
      expect(quotation?.is_customized).toBe(true);
    });

    it('la fila que siembra la primera impresión (plantilla de sistema, sin overrides) sigue siendo de fábrica', async () => {
      const prisma = buildStorePrismaStub({
        configs: [
          {
            format_type: 'pos_sale_ticket',
            is_active: true,
            gateway_enabled: false,
            template_id: 7,
            template: { name: 'Ticket POS', is_system: true },
            overrides: null,
            updated_at: new Date('2026-08-20'),
          },
          {
            format_type: 'quotation',
            is_active: true,
            gateway_enabled: false,
            template_id: null,
            template: null,
            overrides: {},
            updated_at: new Date('2026-08-20'),
          },
          {
            format_type: 'fiscal_electronic_invoice',
            is_active: true,
            gateway_enabled: true,
            template_id: 55,
            template: { name: 'Factura de mi tienda', is_system: false },
            overrides: null,
            updated_at: new Date('2026-08-20'),
          },
        ],
      });
      const service = await build(prisma);

      const formats = await service.listStoreFormats(10, 3);
      const byType = (type: string) => formats.find((f) => f.format_type === type);

      expect(byType('pos_sale_ticket')?.is_customized).toBe(false);
      expect(byType('quotation')?.is_customized).toBe(false);
      expect(byType('fiscal_electronic_invoice')?.is_customized).toBe(true);
    });
  });

  describe('getStoreFormatDetail — el formato "por defecto de la tienda" que el selector precarga', () => {
    it('devuelve el template_id y template_name que la tienda tiene configurado', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: {
          template_id: 55,
          template: { name: 'Factura DIAN — Minimalista' },
          overrides: null,
        },
      });
      const service = await build(prisma);

      const detail = await service.getStoreFormatDetail(10, 'fiscal_electronic_invoice');

      expect(detail.format_type).toBe('fiscal_electronic_invoice');
      expect(detail.template_id).toBe(55);
      expect(detail.template_name).toBe('Factura DIAN — Minimalista');
    });

    it('sin configuración de tienda, el template_id es null: el selector debe leerlo como "plantilla del sistema"', async () => {
      const prisma = buildStorePrismaStub({ findFirstConfig: null });
      const service = await build(prisma);

      const detail = await service.getStoreFormatDetail(10, 'quotation');

      expect(detail.template_id).toBeNull();
      expect(detail.template_name).toBeNull();
      // r7 H23 (D108): looking at the format does not seed its row.
      const gateway = (service as unknown as { gateway: { resolveEffectiveConfig: jest.Mock } }).gateway;
      expect(gateway.resolveEffectiveConfig).toHaveBeenCalledWith(10, 'quotation', undefined, { seed: false });
    });
  });

  describe('updateStoreFormat — el template_id elegido se persiste en la fila de la tienda', () => {
    it('crea la fila de configuración con el template_id elegido cuando la tienda no tenía una', async () => {
      const prisma = buildStorePrismaStub({ findFirstConfig: null });
      const service = await build(prisma);

      await service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', { template_id: 55 });

      expect(prisma.store_print_format_configs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            store_id: 10,
            organization_id: 3,
            format_type: 'fiscal_electronic_invoice',
            template_id: 55,
          }),
        }),
      );
    });

    it('actualiza el template_id existente cuando la tienda ya tenía configuración para ese formato', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: 9, overrides: null },
      });
      const service = await build(prisma);

      await service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', { template_id: 77 });

      expect(prisma.store_print_format_configs.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 1 },
          data: expect.objectContaining({ template_id: 77 }),
        }),
      );
    });

    it('un template_id no enviado en el DTO conserva el que la tienda ya tenía, no lo borra', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: 9, overrides: null },
      });
      const service = await build(prisma);

      await service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', { is_active: false });

      expect(prisma.store_print_format_configs.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ template_id: 9, is_active: false }),
        }),
      );
    });
  });

  describe('QUI-1199 — validación del guardado', () => {
    it('E-P14: rechaza un template_id ajeno (otra organización o formato) sin persistir nada', async () => {
      const prisma = buildStorePrismaStub({ findFirstConfig: null });
      const isTemplateAssignable = jest.fn().mockResolvedValue(false);
      const service = await build(prisma, { isTemplateAssignable });

      await expect(
        service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', { template_id: 999 }),
      ).rejects.toMatchObject({ errorCode: 'PRINT_TEMPLATE_NOT_FOUND_001' });
      expect(isTemplateAssignable).toHaveBeenCalledWith(10, 'fiscal_electronic_invoice', 999);
      expect(prisma.store_print_format_configs.create).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.update).not.toHaveBeenCalled();
    });

    it('E-P14: reenviar el template_id ya asignado no vuelve a exigir pertenencia', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: 9, overrides: null },
      });
      const isTemplateAssignable = jest.fn().mockResolvedValue(false);
      const service = await build(prisma, { isTemplateAssignable });

      await service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', { template_id: 9, is_active: true });

      expect(isTemplateAssignable).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalled();
    });

    it('E-P14: template_id null (volver a la del sistema) no consulta pertenencia y se persiste', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: 9, overrides: null },
      });
      const isTemplateAssignable = jest.fn();
      const service = await build(prisma, { isTemplateAssignable });

      await service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', { template_id: null });

      expect(isTemplateAssignable).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ template_id: null }) }),
      );
    });

    it('E-P10: valida la fusión por id del render (mergeDefinition), no una fusión superficial', async () => {
      // Base del ticket POS con el pie y su leyenda no fiscal. El override
      // solo cambia la sección de ítems: con la fusión superficial de antes
      // `sections` del override reemplazaba TODAS las secciones, el pie
      // desaparecía y el guardado fallaba aunque lo impreso sí la lleva.
      const posBase: PrintFormatDefinition = {
        paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
        sections: [
          { id: 'sec_items', type: 'items_table', title: 'Ítems', enabled: true, order: 1 },
          {
            id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 2,
            fields: [{ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda', enabled: true }],
          },
        ],
      };
      const prisma = buildStorePrismaStub({ findFirstConfig: null });
      const resolveBaseDefinition = jest.fn().mockResolvedValue(posBase);
      // Fusión real del gateway (método de instancia sin dependencias).
      const realGateway = Object.create(PrintGatewayService.prototype) as PrintGatewayService;
      const mergeDefinition = jest.fn((b, o) => realGateway.mergeDefinition(b, o));
      const service = await build(
        prisma,
        { resolveBaseDefinition, mergeDefinition },
        new PrintFiscalValidatorService(),
      );

      await expect(
        service.updateStoreFormat(10, 3, 'pos_sale_ticket', {
          overrides: {
            v: 2,
            paper: { format: 'thermal_80', width_mm: 80 },
            sections: [{ id: 'sec_items', type: 'items_table', title: 'Productos', enabled: true, order: 1 }],
          },
        }),
      ).resolves.toBeDefined();
      expect(resolveBaseDefinition).toHaveBeenCalledWith(10, 'pos_sale_ticket', null);
      expect(prisma.store_print_format_configs.create).toHaveBeenCalled();
    });

    it('E-P10: la base validada es la de la plantilla que quedará asignada tras guardar', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: 9, overrides: null },
      });
      const resolveBaseDefinition = jest.fn().mockResolvedValue(baseDefinition);
      const mergeDefinition = jest.fn((b) => b);
      const assertSaveCompliance = jest.fn();
      const service = await build(
        prisma,
        { resolveBaseDefinition, mergeDefinition },
        { assertSaveCompliance },
      );

      await service.updateStoreFormat(10, 3, 'quotation', { overrides: { v: 2, paper: { format: 'letter' }, styles: { font_size_base_pt: 11 } } });

      expect(resolveBaseDefinition).toHaveBeenCalledWith(10, 'quotation', 9);
      expect(assertSaveCompliance).toHaveBeenCalledWith('quotation', baseDefinition);
    });
  });

  describe('r9 H5 · regla fiscal heredada: «no empeorar» compara reglas, no el texto', () => {
    const paper = { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 10, copies: 1 };
    const section = (type: string, enabled = true) => ({ id: `sec_${type}`, type, title: type, enabled, order: 1 });
    const invoiceBase = {
      v: 2,
      paper,
      sections: [
        section('fiscal_header'),
        section('fiscal_cufe_box'),
        section('fiscal_qr_section'),
        section('items_table'),
        section('totals_summary'),
      ],
    } as unknown as PrintFormatDefinition;
    // Stored before the rule: no QR and no totals.
    const storedOverrides = { v: 2, paper, sections: [section('fiscal_qr_section', false), section('totals_summary', false)] };

    async function buildInvoice() {
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: null, overrides: storedOverrides },
      });
      const realGateway = Object.create(PrintGatewayService.prototype) as PrintGatewayService;
      const service = await build(
        prisma,
        {
          resolveBaseDefinition: jest.fn().mockResolvedValue(invoiceBase),
          mergeDefinition: jest.fn((b, o) => realGateway.mergeDefinition(b, o)),
        },
        new PrintFiscalValidatorService(),
      );
      return { prisma, service };
    }

    it('arreglar una de las dos secciones que faltaban se guarda (el mensaje cambió, el formato mejoró)', async () => {
      const { prisma, service } = await buildInvoice();
      await expect(
        service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', {
          overrides: { v: 2, paper, sections: [section('fiscal_qr_section'), section('totals_summary', false)] },
        }),
      ).resolves.toBeDefined();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalled();
    });

    it('cambiar solo el tamaño de letra conserva lo heredado y se guarda', async () => {
      const { service } = await buildInvoice();
      await expect(
        service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', {
          overrides: { ...storedOverrides, styles: { font_size_base_pt: 11 } },
        }),
      ).resolves.toBeDefined();
    });

    it('quitar otra sección obligatoria sí responde 422 aunque ya faltaran otras', async () => {
      const { prisma, service } = await buildInvoice();
      await expect(
        service.updateStoreFormat(10, 3, 'fiscal_electronic_invoice', {
          overrides: { v: 2, paper, sections: [...storedOverrides.sections, section('items_table', false)] },
        }),
      ).rejects.toMatchObject({ errorCode: 'PRINT_FISCAL_STRUCTURE_VIOLATION_001' });
      expect(prisma.store_print_format_configs.update).not.toHaveBeenCalled();
    });
  });

  describe('r11 H4 · plantilla de biblioteca: «no empeorar» compara reglas, como un formato de tienda', () => {
    const paper = { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 10, copies: 1 };
    const section = (type: string, enabled = true, order = 1) => ({ id: `sec_${type}`, type, title: type, enabled, order });
    const definition = (qr: boolean, totals: boolean, items = true) => ({
      v: 2,
      paper,
      sections: [
        section('fiscal_header', true, 1),
        section('fiscal_cufe_box', true, 2),
        section('fiscal_qr_section', qr, 3),
        section('items_table', items, 4),
        section('totals_summary', totals, 5),
      ],
    });
    // Saved before the rule: no QR and no totals.
    const stored = definition(false, false);

    async function buildLibrary() {
      return build(buildStorePrismaStub({ findFirstConfig: null }), {}, new PrintFiscalValidatorService());
    }

    it('arreglar una de las dos reglas que ya faltaban se acepta (el mensaje cambió, la plantilla mejoró)', async () => {
      const service = await buildLibrary();
      const review = service.reviewTemplateDefinition('fiscal_electronic_invoice', definition(true, false), {
        baselineDefinition: stored,
      });
      expect(review).toMatchObject({ ok: true });
    });

    it('romper una regla nueva se rechaza aunque ya faltaran otras', async () => {
      const service = await buildLibrary();
      const review = service.reviewTemplateDefinition('fiscal_electronic_invoice', definition(false, false, false), {
        baselineDefinition: stored,
      });
      expect(review).toMatchObject({ ok: false, error_code: 'PRINT_FISCAL_STRUCTURE_VIOLATION_001' });
    });

    it('sin versión guardada, la regla fiscal se exige completa', async () => {
      const service = await buildLibrary();
      expect(service.reviewTemplateDefinition('fiscal_electronic_invoice', definition(true, false))).toMatchObject({ ok: false });
    });
  });

  describe('QUI-1199 (P3, D11) — variables del catálogo único al guardar', () => {
    const quotationOverrides = (custom_template: string, sections: unknown[] = []) => ({
      overrides: { v: 2, paper: { format: 'letter' }, sections, custom_template },
    });

    async function buildForSave() {
      const prisma = buildStorePrismaStub({ findFirstConfig: null });
      const service = await build(
        prisma,
        { resolveBaseDefinition: jest.fn().mockResolvedValue(baseDefinition), mergeDefinition: jest.fn((b) => b) },
        { assertSaveCompliance: jest.fn() },
      );
      return { prisma, service };
    }

    it('una plantilla personalizada con una variable que no existe responde 422 con la lista y no guarda', async () => {
      const { prisma, service } = await buildForSave();

      await expect(
        service.updateStoreFormat(10, 3, 'quotation', quotationOverrides('<p>{{document.number}} {{orden.numero_malo}}</p>')),
      ).rejects.toMatchObject({
        errorCode: 'TEMPLATE_VARIABLE_INVALID_001',
        response: {
          message: 'La variable «orden.numero_malo» no existe para este formato.',
          details: { issues: [expect.objectContaining({ key: 'orden.numero_malo', field: 'custom_template', index: 23 })] },
        },
      });
      expect(prisma.store_print_format_configs.create).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.update).not.toHaveBeenCalled();
    });

    it('D91 · restaurar una versión guardada con una variable fuera del catálogo la escribe; editarla sigue dando 422', async () => {
      const { prisma, service } = await buildForSave();
      const old = quotationOverrides('<p>{{document.number}} {{orden.numero_viejo}}</p>');

      await expect(service.updateStoreFormat(10, 3, 'quotation', old)).rejects.toMatchObject({
        errorCode: 'TEMPLATE_VARIABLE_INVALID_001',
      });
      expect(prisma.store_print_format_configs.create).not.toHaveBeenCalled();

      await service.updateStoreFormat(10, 3, 'quotation', old, { source: 'restore', skipVariableValidation: true });
      expect(prisma.store_print_format_configs.create).toHaveBeenCalledTimes(1);
    });

    it('r4 H1 · un {{#if}} sin cerrar responde 422 al guardar; el CSS con }} de un <style> guarda', async () => {
      const { prisma, service } = await buildForSave();
      await expect(
        service.updateStoreFormat(10, 3, 'quotation', quotationOverrides('<p>{{#if document.number}}N.{{document.number}}</p>')),
      ).rejects.toMatchObject({
        errorCode: 'TEMPLATE_VARIABLE_INVALID_001',
        response: { details: { issues: [expect.objectContaining({ field: 'custom_template', key: '{{#if document.number}}', index: 3 })] } },
      });
      expect(prisma.store_print_format_configs.create).not.toHaveBeenCalled();

      await service.updateStoreFormat(
        10,
        3,
        'quotation',
        quotationOverrides('<style>@media print{body{margin:0}}</style><p>{{document.number}}</p>'),
      );
      expect(prisma.store_print_format_configs.create).toHaveBeenCalledTimes(1);
    });

    it('también revisa el contenido libre de una sección', async () => {
      const { service } = await buildForSave();
      await expect(
        service.updateStoreFormat(
          10,
          3,
          'quotation',
          quotationOverrides('', [{ id: 'sec_notes', type: 'notes', title: 'Notas', enabled: true, order: 1, custom_content: '{{cliente.nombre}}' }]),
        ),
      ).rejects.toMatchObject({
        errorCode: 'TEMPLATE_VARIABLE_INVALID_001',
        response: { details: { issues: [expect.objectContaining({ field: 'sections[0].custom_content', key: 'cliente.nombre' })] } },
      });
    });

    it('guarda una plantilla que usa variables del catálogo, con espacios, ayudantes y filas', async () => {
      const { prisma, service } = await buildForSave();
      await service.updateStoreFormat(
        10,
        3,
        'quotation',
        quotationOverrides('{{ document.number }} {{money totals.grand_total}} {{#each items}}{{product_name}}{{/each}}'),
      );
      expect(prisma.store_print_format_configs.create).toHaveBeenCalled();
    });

    it('r5 H3 · con plantilla asignada, una variable heredada de ella no bloquea el guardado aunque los overrides guardados sean {}', async () => {
      const inheritedBase: PrintFormatDefinition = {
        ...baseDefinition,
        sections: [
          { id: 'sec_notes', type: 'notes', title: 'Notas', enabled: true, order: 1, custom_content: '{{orden.numero_viejo}}' },
        ],
      } as PrintFormatDefinition;
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: 9, overrides: {} },
      });
      const realGateway = Object.create(PrintGatewayService.prototype) as PrintGatewayService;
      const resolveBaseDefinition = jest.fn().mockResolvedValue(inheritedBase);
      const service = await build(
        prisma,
        { resolveBaseDefinition, mergeDefinition: jest.fn((b, o) => realGateway.mergeDefinition(b, o)) },
        { assertSaveCompliance: jest.fn() },
      );
      const section = (custom_content: string) => ({
        id: 'sec_notes', type: 'notes', title: 'Notas', enabled: true, order: 1, custom_content,
      });
      const save = (content: string) =>
        service.updateStoreFormat(10, 3, 'quotation', {
          overrides: { v: 2, paper: { format: 'letter' }, sections: [section(content)], styles: { font_size_base_pt: 11 } },
        });

      await expect(save('{{orden.numero_viejo}}')).resolves.toBeDefined();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalledTimes(1);

      // A variable the template did not have is still new and still blocks.
      await expect(save('{{orden.numero_viejo}} {{cliente.nombre}}')).rejects.toMatchObject({
        errorCode: 'TEMPLATE_VARIABLE_INVALID_001',
      });
      expect(prisma.store_print_format_configs.update).toHaveBeenCalledTimes(1);
    });

    it('r6 H16 · un id o una fuente que el formato ya tenía guardados no bloquean el guardado; uno nuevo sí', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: {
          id: 1, is_active: true, gateway_enabled: false, template_id: null,
          overrides: { v: 2, paper: { format: 'letter' }, styles: { font_family: 'Gótica, serif' } },
        },
      });
      const realGateway = Object.create(PrintGatewayService.prototype) as PrintGatewayService;
      const service = await build(
        prisma,
        {
          resolveBaseDefinition: jest.fn().mockResolvedValue(baseDefinition),
          mergeDefinition: jest.fn((b, o) => realGateway.mergeDefinition(b, o)),
        },
        { assertSaveCompliance: jest.fn() },
      );
      const save = (font_family: string) =>
        service.updateStoreFormat(10, 3, 'quotation', {
          overrides: { v: 2, paper: { format: 'letter' }, styles: { font_family, font_size_base_pt: 11 } },
        });

      await expect(save('Gótica, serif')).resolves.toBeDefined();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalledTimes(1);

      await expect(save('Arial; color: red')).rejects.toMatchObject({ errorCode: 'PRINT_CONFIG_VALIDATION_001' });
      expect(prisma.store_print_format_configs.update).toHaveBeenCalledTimes(1);
    });

    /**
     * r7 H6 · Historia: como dueño, duplico un ticket que imprime bien hace
     * años (un id de sección viejo, una sección que el formato ya no ofrece,
     * una variable que ya no existe, sin la leyenda) y obtengo la copia en
     * vez de un 422: la copia lleva lo mismo que su origen.
     */
    it('r7 H6 · duplicar una plantilla con contenido heredado crea la copia (el origen es la base)', async () => {
      const { VendixHttpException, ErrorCodes } = jest.requireActual('../../../../common/errors');
      const legacy = {
        v: 2,
        paper: { format: 'thermal_80', is_roll: true },
        custom_template: '<p>{{viejo.dato}}</p>',
        sections: [
          { id: 'sec vieja', type: 'custom_text', title: 'Nota', enabled: true, order: 1 },
          { id: 'sec-qr', type: 'qr_block', title: 'QR', enabled: true, order: 2 },
        ],
      };
      const fiscal = new VendixHttpException(ErrorCodes.PRINT_CONFIG_VALIDATION_001, 'Falta la leyenda «Documento no fiscal».');
      const prisma = {
        ...buildStorePrismaStub({}),
        withoutScope: () => ({
          print_templates: {
            findFirst: jest.fn().mockResolvedValue({ id: 70, format_type: 'pos_sale_ticket', name: 'Ticket viejo', description: null, definition: legacy }),
            create: jest.fn(({ data }) => Promise.resolve({ id: 71, ...data })),
          },
        }),
      };
      const service = await build(prisma as never, {}, {
        assertSaveCompliance: jest.fn(() => { throw fiscal; }),
        saveComplianceViolations: jest.fn(() => ['ticket_disclaimer']),
      });

      const copy = await service.duplicateLibraryTemplate(10, 3, 5, 70);
      expect(copy).toMatchObject({ id: 71 });

      // A new template with the same content is still checked in full.
      await expect(
        service.createStoreTemplate(10, 3, 5, { format_type: 'pos_sale_ticket', name: 'Nueva', definition: legacy } as never),
      ).rejects.toMatchObject({ errorCode: 'PRINT_CONFIG_VALIDATION_001' });
    });

    it('activar o desactivar sin overrides no revisa variables', async () => {
      const { prisma, service } = await buildForSave();
      await service.updateStoreFormat(10, 3, 'quotation', { is_active: false });
      expect(prisma.store_print_format_configs.create).toHaveBeenCalled();
    });

    it('el catálogo del formato es el modelo más las variables de su provider', async () => {
      const { service } = await buildForSave();
      const catalog = service.getVariableCatalog('quotation');
      const keys = catalog.groups.flatMap((group) => group.variables.map((variable) => variable.key));
      expect(catalog.format_type).toBe('quotation');
      expect(keys).toEqual(expect.arrayContaining(['document.number', 'customer.name', 'totals.grand_total_formatted']));
    });
  });

  // QUI-1199 P5 (D9, D10) · Como dueño, quiero que cada guardado del formato
  // quede en su Historial y que «Restaurar de fábrica» guarde antes lo que
  // tenía, para poder deshacer cualquiera de los dos.
  describe('QUI-1199 (P5) — versiones del formato', () => {
    const versionsOf = (service: PrintFormatsService) =>
      (service as unknown as { versions: { record: jest.Mock } }).versions;

    it('guardar escribe versión con lo que había y lo que queda (la primera vez queda como «Original»)', async () => {
      const prisma = buildStorePrismaStub({
        findFirstConfig: { id: 1, is_active: true, gateway_enabled: false, template_id: 9, overrides: {} },
      });
      prisma.store_print_format_configs.update.mockImplementation(async ({ data }) => ({ id: 1, ...data }));
      const service = await build(prisma, { resolveBaseDefinition: jest.fn().mockResolvedValue(baseDefinition), mergeDefinition: jest.fn((b) => b) }, { assertSaveCompliance: jest.fn() });
      const overrides = { paper: baseDefinition.paper, sections: [] };

      await service.updateStoreFormat(10, 3, 'quotation', { overrides }, { source: 'vex', label: 'Propuesta de Vex' });

      expect(versionsOf(service).record).toHaveBeenCalledWith({
        channel: 'print',
        ref: 'quotation',
        // `{}` overrides print the same as none: both are stored as null.
        before: { template_id: 9, overrides: null },
        after: { template_id: 9, overrides: expect.objectContaining({ paper: expect.any(Object) }) },
        source: 'vex',
        label: 'Propuesta de Vex',
      });
    });

    it('restaurar de fábrica vuelve el diseño al de sistema, conserva los interruptores y guarda versión «factory» con lo anterior', async () => {
      const previous = {
        id: 1,
        template_id: 9,
        overrides: { styles: { font_size: 11 } },
        is_active: false,
        gateway_enabled: true,
      };
      const prisma = buildStorePrismaStub({ findFirstConfig: previous });
      const service = await build(prisma);

      await service.resetStoreFormatToDefault(10, 'pos_sale_ticket');

      // r8 H7 · a format the store turned off stays off: only the design is reset.
      expect(prisma.store_print_format_configs.delete).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { template_id: null, overrides: Prisma.DbNull },
      });
      const data = prisma.store_print_format_configs.update.mock.calls[0][0].data;
      expect(data).not.toHaveProperty('is_active');
      expect(data).not.toHaveProperty('gateway_enabled');
      expect(versionsOf(service).record).toHaveBeenCalledWith({
        channel: 'print',
        ref: 'pos_sale_ticket',
        before: { template_id: 9, overrides: { styles: { font_size: 11 } } },
        after: { template_id: null, overrides: null },
        source: 'factory',
        label: 'Restaurado de fábrica',
      });
    });

    it('el listado marca D17: certificados y planilla «no editable aquí», formatos sin consumidor «sin uso actual»', async () => {
      const service = await build(buildStorePrismaStub({}));
      const list = await service.listStoreFormats(10, 3);
      const availability = Object.fromEntries(list.map((f) => [f.format_type, f.availability]));
      expect(availability).toMatchObject({
        pos_sale_ticket: 'editable',
        dispatch_route: 'not_editable_here',
        withholding_practiced: 'not_editable_here',
        sales_order_invoice: 'no_current_use',
        credit_note: 'no_current_use',
        transfer_note: 'no_current_use',
      });
      expect(list.every((f) => f.is_customized === false && f.template_id === null)).toBe(true);
    });
  });

  describe('r8 H34 · module listing of own templates', () => {
    it('reads only non-system templates visible to the store, without their definition', async () => {
      const service = await build(buildStorePrismaStub({}));
      const findMany = jest.fn().mockResolvedValue([]);
      (service as unknown as { orgPrisma: unknown }).orgPrisma = {
        withoutScope: () => ({ print_templates: { findMany } }),
      };

      await service.listOwnLibraryTemplateSummaries(3, 10);

      const args = findMany.mock.calls[0][0];
      expect(args.where).toEqual({ is_system: false, organization_id: 3, OR: [{ store_id: null }, { store_id: 10 }] });
      expect(args.select.definition).toBeUndefined();
      expect(args.select).toMatchObject({ id: true, store_id: true, is_shared: true, created_by: true });
    });
  });
  /**
   * pos-venta-completada R6.2 — emisión ≠ impresión: la FE POS no se puede
   * guardar con impresión automática si la tienda no la emite automáticamente.
   */
  describe('R6.2 — auto-impresión de la FE POS exige emisión automática', () => {
    const feBase: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [],
    };

    async function buildWithSettings(settings: unknown) {
      const prisma: any = buildStorePrismaStub({ findFirstConfig: null });
      const findSettings = jest.fn().mockResolvedValue(settings === undefined ? null : { settings });
      prisma.withoutScope = jest.fn(() => ({ store_settings: { findFirst: findSettings } }));
      const service = await build(
        prisma,
        {
          resolveBaseDefinition: jest.fn().mockResolvedValue(feBase),
          mergeDefinition: jest.fn((b, o) => ({ ...b, ...o, paper: { ...b.paper, ...o.paper } })),
        },
        { assertSaveCompliance: jest.fn() },
      );
      return { service, prisma, findSettings };
    }

    const autoPrintOverrides = (auto_print: boolean) => ({
      overrides: { v: 2, paper: { format: 'thermal_80', width_mm: 80, auto_print } },
    });

    it('rechaza con 400 guardar auto_print=true en la FE POS con auto_emit apagado, sin persistir', async () => {
      const { service, prisma, findSettings } = await buildWithSettings({ invoicing: { pos: { auto_emit: false } } });

      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', autoPrintOverrides(true) as any),
      ).rejects.toMatchObject({ errorCode: 'PRINT_AUTO_PRINT_REQUIRES_AUTO_EMIT_001' });
      expect(findSettings).toHaveBeenCalledWith(expect.objectContaining({ where: { store_id: 10 } }));
      expect(prisma.store_print_format_configs.create).not.toHaveBeenCalled();
      expect(prisma.store_print_format_configs.update).not.toHaveBeenCalled();
    });

    it('sin ajustes guardados (default: auto_emit apagado) también rechaza', async () => {
      const { service } = await buildWithSettings(undefined);
      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', autoPrintOverrides(true) as any),
      ).rejects.toMatchObject({ errorCode: 'PRINT_AUTO_PRINT_REQUIRES_AUTO_EMIT_001' });
    });

    it('con auto_emit encendido se puede guardar auto_print=true', async () => {
      const { service, prisma } = await buildWithSettings({ invoicing: { pos: { auto_emit: true } } });
      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', autoPrintOverrides(true) as any),
      ).resolves.toBeDefined();
      expect(prisma.store_print_format_configs.create).toHaveBeenCalled();
    });

    it('auto_print=false en la FE POS se guarda siempre (emite sin imprimir), sin leer ajustes', async () => {
      const { service, findSettings } = await buildWithSettings({ invoicing: { pos: { auto_emit: false } } });
      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', autoPrintOverrides(false) as any),
      ).resolves.toBeDefined();
      expect(findSettings).not.toHaveBeenCalled();
    });

    /**
     * Revisión H2: el flag que YA estaba en `true` (auto_emit apagado después,
     * o heredado de la plantilla base) no puede volver imposible de guardar el
     * formato: sólo se rechaza la transición a `true`.
     */
    async function buildWithStored(opts: {
      settings: unknown;
      existing: { template_id: number | null; overrides: unknown };
      bases?: Record<string, PrintFormatDefinition>;
    }) {
      const prisma: any = buildStorePrismaStub({ findFirstConfig: { id: 7, ...opts.existing } });
      const findSettings = jest.fn().mockResolvedValue({ settings: opts.settings });
      prisma.withoutScope = jest.fn(() => ({ store_settings: { findFirst: findSettings } }));
      const resolveBaseDefinition = jest.fn(async (_s: number, _f: string, templateId: number | null) =>
        opts.bases?.[String(templateId)] ?? feBase,
      );
      const service = await build(
        prisma,
        {
          isTemplateAssignable: jest.fn().mockResolvedValue(true),
          resolveBaseDefinition,
          mergeDefinition: jest.fn((b, o) => ({ ...b, ...o, paper: { ...b.paper, ...(o?.paper ?? {}) } })),
        },
        { assertSaveCompliance: jest.fn() },
      );
      return { service, prisma, findSettings };
    }

    const autoEmitOff = { invoicing: { pos: { auto_emit: false } } };

    it('H2: con el flag ya guardado en true y auto_emit apagado, otro cambio del formato se guarda', async () => {
      const { service, prisma } = await buildWithStored({
        settings: autoEmitOff,
        existing: { template_id: null, overrides: { v: 2, paper: { format: 'thermal_80', width_mm: 80, auto_print: true } } },
      });
      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', {
          overrides: { v: 2, paper: { format: 'thermal_80', width_mm: 80, auto_print: true, copies: 2 } },
        } as any),
      ).resolves.toBeDefined();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalled();
    });

    it('H2: con el flag heredado en true de la plantilla base, otro cambio del formato se guarda', async () => {
      const inherited = { ...feBase, paper: { ...feBase.paper, auto_print: true } } as PrintFormatDefinition;
      const { service, prisma } = await buildWithStored({
        settings: autoEmitOff,
        existing: { template_id: 55, overrides: null },
        bases: { '55': inherited },
      });
      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', {
          template_id: 55,
          overrides: { v: 2, paper: { format: 'thermal_80', width_mm: 80, copies: 2 } },
        } as any),
      ).resolves.toBeDefined();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalled();
    });

    it('H2: pasar el flag de false a true con auto_emit apagado sigue rechazándose', async () => {
      const { service, prisma } = await buildWithStored({
        settings: autoEmitOff,
        existing: { template_id: null, overrides: { v: 2, paper: { format: 'thermal_80', width_mm: 80, auto_print: false } } },
      });
      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', autoPrintOverrides(true) as any),
      ).rejects.toMatchObject({ errorCode: 'PRINT_AUTO_PRINT_REQUIRES_AUTO_EMIT_001' });
      expect(prisma.store_print_format_configs.update).not.toHaveBeenCalled();
    });

    it('H6: asignar sin overrides una plantilla con auto_print=true y auto_emit apagado se rechaza', async () => {
      const withAuto = { ...feBase, paper: { ...feBase.paper, auto_print: true } } as PrintFormatDefinition;
      const { service, prisma } = await buildWithStored({
        settings: autoEmitOff,
        existing: { template_id: null, overrides: null },
        bases: { '88': withAuto },
      });
      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', { template_id: 88 } as any),
      ).rejects.toMatchObject({ errorCode: 'PRINT_AUTO_PRINT_REQUIRES_AUTO_EMIT_001' });
      expect(prisma.store_print_format_configs.update).not.toHaveBeenCalled();
    });

    it('H6: asignar esa misma plantilla con auto_emit encendido se guarda', async () => {
      const withAuto = { ...feBase, paper: { ...feBase.paper, auto_print: true } } as PrintFormatDefinition;
      const { service, prisma } = await buildWithStored({
        settings: { invoicing: { pos: { auto_emit: true } } },
        existing: { template_id: null, overrides: null },
        bases: { '88': withAuto },
      });
      await expect(
        service.updateStoreFormat(10, 3, 'pos_electronic_invoice', { template_id: 88 } as any),
      ).resolves.toBeDefined();
      expect(prisma.store_print_format_configs.update).toHaveBeenCalled();
    });

    it('el ticket POS no depende de la emisión automática (R6.4)', async () => {
      const { service, findSettings } = await buildWithSettings({ invoicing: { pos: { auto_emit: false } } });
      await expect(
        service.updateStoreFormat(10, 3, 'pos_sale_ticket', autoPrintOverrides(true) as any),
      ).resolves.toBeDefined();
      expect(findSettings).not.toHaveBeenCalled();
    });
  });
});
