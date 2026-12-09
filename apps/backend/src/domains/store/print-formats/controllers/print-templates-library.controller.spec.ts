import { Test } from '@nestjs/testing';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { PrintTemplatesLibraryController } from './print-templates-library.controller';
import { PrintFormatsService } from '../services/print-formats.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { PrintGatewayService } from '../services/print-gateway.service';
import { PrintFiscalValidatorService } from '../services/print-fiscal-validator.service';
import { TemplateVersionsService } from '../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../templates/core/templates-usage.service';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { FormatAdapterRegistryService } from '../services/format-adapter-registry.service';

/**
 * QUI-1199 P5 (E-P16, D5, D7) · Biblioteca de impresión.
 *
 * Como dueño de una tienda en Configuración → Plantillas → Formatos de
 * impresión, quiero renombrar, rediseñar, duplicar y eliminar mis plantillas
 * de impresión, para mantener la biblioteca ordenada sin tocar las de otras
 * tiendas ni romper lo que ya imprimo.
 *
 * Pasos en pantalla: en una plantilla propia, Más → Renombrar y Guardar (queda
 * versión); Duplicar una de sistema (queda «(copia)» en tu tienda); Eliminar una
 * que usa otra tienda (aparece «La plantilla está en uso» con la lista).
 */
const STORE = 10;
const ORG = 1;
const USER = 7;

const DEFINITION = {
  paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 10, copies: 1 },
  sections: [],
};

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 4,
    organization_id: ORG,
    store_id: STORE,
    format_type: 'quotation',
    name: 'Cotización tienda',
    description: null,
    definition: DEFINITION,
    is_system: false,
    is_shared: false,
    created_by: USER,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

/** Minimal evaluation of the `where` the service sends, so a dropped scope filter fails a test. */
function matchesWhere(candidate: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) =>
    key === 'OR'
      ? (condition as Record<string, unknown>[]).some((branch) => matchesWhere(candidate, branch))
      : candidate[key] === condition,
  );
}

async function build(found: ReturnType<typeof row> | null, uses: unknown[] = [], honorWhere = false) {
  const printTemplates = {
    findFirst: honorWhere
      ? jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
          found && matchesWhere(found, where) ? found : null,
        )
      : jest.fn().mockResolvedValue(found),
    create: jest.fn(async ({ data }) => row({ ...data, id: 30 })),
    update: jest.fn(async ({ data }) => ({ ...found, ...data })),
    delete: jest.fn().mockResolvedValue(found),
  };
  const orgPrintTemplates = {
    findMany: jest.fn().mockResolvedValue([]),
    update: jest.fn(async ({ data }) => ({ ...found, ...data })),
  };
  const storePrisma = {
    withoutScope: jest.fn(() => ({ print_templates: printTemplates })),
    store_print_format_configs: { findFirst: jest.fn().mockResolvedValue(null) },
    // r9 H11: deleting counts the uses with the row locked inside a transaction.
    $transaction: jest.fn(async (run: (tx: unknown) => Promise<unknown>) =>
      run({ $queryRaw: jest.fn().mockResolvedValue(found ? [{ id: found.id }] : []), print_templates: printTemplates }),
    ),
  };
  const versions = {
    record: jest.fn().mockResolvedValue(undefined),
    captureOriginal: jest.fn().mockResolvedValue(undefined),
    forget: jest.fn().mockResolvedValue(undefined),
  };
  const usage = {
    printTemplateUses: jest.fn().mockResolvedValue(new Map([[4, uses]])),
    assertNotInUse: new TemplatesUsageService({} as never).assertNotInUse,
  };
  const module = await Test.createTestingModule({
    controllers: [PrintTemplatesLibraryController],
    providers: [
      PrintFormatsService,
      ResponseService,
      { provide: StorePrismaService, useValue: storePrisma },
      { provide: OrganizationPrismaService, useValue: {
          withoutScope: () => ({ print_templates: orgPrintTemplates }),
          print_templates: orgPrintTemplates,
        },
      },
      {
        provide: PrintGatewayService,
        useValue: { resolveEffectiveConfig: jest.fn().mockResolvedValue({ definition: DEFINITION }) },
      },
      { provide: PrintFiscalValidatorService, useValue: { assertSaveCompliance: jest.fn() } },
      { provide: TemplateVersionsService, useValue: versions },
      { provide: TemplatesUsageService, useValue: usage },
      {
        provide: DocumentDataProviderRegistry,
        useValue: { getProvider: jest.fn().mockReturnValue({ getAvailableTokens: jest.fn().mockReturnValue([]) }) },
      },
      FormatAdapterRegistryService,
    ],
  }).compile();
  return {
    controller: module.get(PrintTemplatesLibraryController),
    printTemplates,
    orgPrintTemplates,
    versions,
    usage,
  };
}

function context(permissions: string[] = ['store:templates:manage']) {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    organization_id: ORG,
    user_id: USER,
    is_super_admin: false,
    permissions,
  } as never);
}

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { errorCode?: string; getStatus?: () => number; getResponse?: () => unknown };
  }
  throw new Error('expected a failure');
};

describe('PrintTemplatesLibraryController (QUI-1199 P5)', () => {
  beforeEach(() => context());
  afterEach(() => jest.restoreAllMocks());

  it('el listado de la tienda incluye la biblioteca y lo propio, nunca lo de otra tienda', async () => {
    const { controller, orgPrintTemplates } = await build(row());
    await controller.listTemplates(undefined);
    expect(orgPrintTemplates.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { is_system: true },
            { organization_id: ORG, OR: [{ store_id: null }, { store_id: STORE }] },
          ],
        },
      }),
    );
  });

  describe('abrir en el editor (GET :id, P9)', () => {
    it('devuelve la plantilla de la tienda como editable', async () => {
      const { controller, printTemplates } = await build(row());
      const response = (await controller.getTemplate(4)) as { data: { id: number; editable: boolean } };
      expect(response.data).toMatchObject({ id: 4, editable: true });
      expect(printTemplates.findFirst).toHaveBeenCalledWith({
        where: {
          id: 4,
          OR: [
            { is_system: true },
            { organization_id: ORG, OR: [{ store_id: null }, { store_id: STORE }] },
          ],
        },
      });
    });

    it.each([
      ['de sistema', row({ is_system: true, store_id: null, organization_id: null })],
      ['de la organización creada por otra persona', row({ store_id: null, created_by: 99 })],
    ])('abre la plantilla %s solo para usar o duplicar (editable: false)', async (_label, found) => {
      context(['store:templates:manage']);
      const { controller } = await build(found);
      const response = (await controller.getTemplate(4)) as { data: { editable: boolean } };
      expect(response.data.editable).toBe(false);
    });

    it('una plantilla que la tienda no ve responde 404 PRINT_TEMPLATE_NOT_FOUND_001', async () => {
      const { controller } = await build(null);
      const error = await failure(controller.getTemplate(4));
      expect(error.errorCode).toBe('PRINT_TEMPLATE_NOT_FOUND_001');
    });
  });

  describe('editar (PATCH :id)', () => {
    it('renombra una plantilla de la tienda y deja versión con lo anterior', async () => {
      const { controller, printTemplates, versions } = await build(row());

      await controller.updateTemplate(4, { name: '  Cotización 2027  ' });

      expect(printTemplates.findFirst).toHaveBeenCalledWith({
        where: {
          id: 4,
          OR: [
            { is_system: true },
            { organization_id: ORG, OR: [{ store_id: null }, { store_id: STORE }] },
          ],
        },
      });
      expect(printTemplates.update).toHaveBeenCalledWith({
        where: { id: 4 },
        data: expect.objectContaining({ name: 'Cotización 2027' }),
      });
      expect(versions.record).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: 'print',
          ref: 'lib:4',
          before: expect.objectContaining({ name: 'Cotización tienda' }),
          after: expect.objectContaining({ name: 'Cotización 2027' }),
        }),
      );
    });

    it('una propuesta de Vex aplicada (?version_source=vex) queda como versión «vex» (D14)', async () => {
      const { controller, versions } = await build(row());

      await controller.updateTemplate(4, { name: 'Con Vex' }, { version_source: 'vex' });

      expect(versions.record).toHaveBeenCalledWith(
        expect.objectContaining({ ref: 'lib:4', source: 'vex', label: 'Propuesta de Vex' }),
      );
    });

    it('sin version_source el guardado no declara origen (queda manual)', async () => {
      const { controller, versions } = await build(row());

      await controller.updateTemplate(4, { name: 'A mano' });

      const [input] = versions.record.mock.calls[0];
      expect(input.source).toBeUndefined();
    });

    it('valida la definición nueva igual que al crear (variable inexistente → 422)', async () => {
      const { controller, printTemplates } = await build(row());
      const error = await failure(
        controller.updateTemplate(4, {
          definition: { ...DEFINITION, custom_template: '<p>{{orden.numero_malo}}</p>' },
        }),
      );
      expect(error.errorCode).toBe('TEMPLATE_VARIABLE_INVALID_001');
      expect(printTemplates.update).not.toHaveBeenCalled();
    });

    it('una de sistema está protegida', async () => {
      const { controller } = await build(row({ is_system: true, store_id: null, organization_id: null }));
      expect((await failure(controller.updateTemplate(4, { name: 'x' }))).errorCode).toBe(
        'PRINT_TEMPLATE_SYSTEM_PROTECTED_001',
      );
    });

    it('una de la organización que no creaste y sin permiso de organización → 403 (duplícala)', async () => {
      const { controller } = await build(row({ store_id: null, created_by: 99 }));
      const error = await failure(controller.updateTemplate(4, { name: 'x' }));
      expect(error.errorCode).toBe('PRINT_TEMPLATE_NOT_EDITABLE_001');
      expect(error.getStatus?.()).toBe(403);
    });

    it('r5 H22 · una de la organización que creaste con permiso de tienda ya no se edita; con permiso de organización sí', async () => {
      const mine = await build(row({ store_id: null, created_by: USER }));
      expect((await failure(mine.controller.updateTemplate(4, { name: 'x' }))).errorCode).toBe(
        'PRINT_TEMPLATE_NOT_EDITABLE_001',
      );

      context(['store:templates:manage', 'organization:settings:update']);
      const org = await build(row({ store_id: null, created_by: 99 }));
      await expect(org.controller.updateTemplate(4, { name: 'x' })).resolves.toBeDefined();
    });

    it('una de otra tienda no existe para esta (404)', async () => {
      // The fake honours the `where`: the row belongs to another store, so only
      // the `store_id` scope of the query can hide it (H23).
      const { controller, printTemplates, printTemplates: { update } } = await build(
        row({ store_id: STORE + 1 }),
        [],
        true,
      );
      expect((await failure(controller.updateTemplate(4, { name: 'x' }))).errorCode).toBe(
        'PRINT_TEMPLATE_NOT_FOUND_001',
      );
      expect(printTemplates.findFirst).toHaveBeenCalledWith({
        where: {
          id: 4,
          OR: [
            { is_system: true },
            { organization_id: ORG, OR: [{ store_id: null }, { store_id: STORE }] },
          ],
        },
      });
      expect(update).not.toHaveBeenCalled();
    });
  });

  describe('crear (POST, r5 H22)', () => {
    const dto = { format_type: 'quotation', name: 'Mi diseño', definition: DEFINITION } as never;

    it('con permiso de tienda la plantilla se crea de la tienda, privada y no de la organización', async () => {
      const { controller, printTemplates, orgPrintTemplates } = await build(null);
      await controller.createTemplate(dto);
      expect(printTemplates.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ organization_id: ORG, store_id: STORE, is_shared: false }),
      });
      expect(orgPrintTemplates.update).not.toHaveBeenCalled();
    });

    it('con permiso de organización se crea de la organización, sin tienda', async () => {
      context(['store:templates:manage', 'organization:settings:update']);
      const { controller, printTemplates } = await build(null);
      // Creating at organization scope goes through the organization client.
      const orgCreate = jest.fn(async ({ data }) => row({ ...data, id: 31 }));
      (controller as unknown as { printFormatsService: { orgPrisma: { print_templates: unknown } } }).printFormatsService.orgPrisma = {
        print_templates: { create: orgCreate },
      } as never;
      await controller.createTemplate(dto);
      expect(orgCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ organization_id: ORG, is_shared: true }) });
      expect(orgCreate.mock.calls[0][0].data.store_id).toBeUndefined();
      expect(printTemplates.create).not.toHaveBeenCalled();
    });
  });

  describe('compartir (PUT :id/share, r2 H10)', () => {
    it('una plantilla privada de otra tienda de la organización no existe para esta (404) y no se toca', async () => {
      const { controller, orgPrintTemplates } = await build(row({ store_id: STORE + 1 }), [], true);
      const error = await failure(controller.updateShare(4, { is_shared: true }));
      expect(error.errorCode).toBe('PRINT_TEMPLATE_NOT_FOUND_001');
      expect(orgPrintTemplates.update).not.toHaveBeenCalled();
    });

    it('una plantilla privada de la propia tienda no se comparte (error claro, sin escribir)', async () => {
      const { controller, orgPrintTemplates } = await build(row(), [], true);
      const error = await failure(controller.updateShare(4, { is_shared: true }));
      expect(error.errorCode).toBe('SYS_VALIDATION_001');
      expect(JSON.stringify(error.getResponse?.())).toContain('privada');
      expect(orgPrintTemplates.update).not.toHaveBeenCalled();
    });

    it('una de sistema sigue protegida', async () => {
      const { controller, orgPrintTemplates } = await build(
        row({ is_system: true, store_id: null, organization_id: null }),
        [],
        true,
      );
      expect((await failure(controller.updateShare(4, { is_shared: false }))).errorCode).toBe(
        'PRINT_TEMPLATE_SYSTEM_PROTECTED_001',
      );
      expect(orgPrintTemplates.update).not.toHaveBeenCalled();
    });

    it('r5 H22 · una de la organización se comparte y se deja de compartir solo con permiso de organización', async () => {
      const denied = await build(row({ store_id: null, created_by: USER }), [], true);
      expect((await failure(denied.controller.updateShare(4, { is_shared: true }))).errorCode).toBe(
        'PRINT_TEMPLATE_NOT_EDITABLE_001',
      );
      context(['store:templates:manage', 'organization:settings:update']);
      const { controller, orgPrintTemplates } = await build(row({ store_id: null, created_by: USER }), [], true);
      await controller.updateShare(4, { is_shared: true });
      expect(orgPrintTemplates.update).toHaveBeenCalledWith({
        where: { id: 4 },
        data: expect.objectContaining({ is_shared: true }),
      });
    });

    it('r7 H10 · con permiso de organización se comparte sin tienda (consola de organización, como antes)', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: ORG,
        user_id: USER,
        is_super_admin: false,
        permissions: ['organization:settings:update'],
      } as never);
      const { controller, orgPrintTemplates } = await build(row({ store_id: null }), [], true);
      await controller.updateShare(4, { is_shared: false });
      expect(orgPrintTemplates.update).toHaveBeenCalledWith({
        where: { id: 4 },
        data: expect.objectContaining({ is_shared: false }),
      });

      // Without a store, a store template is not visible: 404, nothing written.
      const other = await build(row({ store_id: STORE }), [], true);
      expect((await failure(other.controller.updateShare(4, { is_shared: true }))).errorCode).toBe('PRINT_TEMPLATE_NOT_FOUND_001');
      expect(other.orgPrintTemplates.update).not.toHaveBeenCalled();
    });

    it('r7 H10 · sin tienda y sin permiso de organización sigue pidiendo la tienda', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        organization_id: ORG,
        user_id: USER,
        is_super_admin: false,
        permissions: ['store:templates:manage'],
      } as never);
      const { controller, orgPrintTemplates } = await build(row({ store_id: null }), [], true);
      expect((await failure(controller.updateShare(4, { is_shared: true }))).errorCode).toBe('ROLE_SCOPE_003');
      expect(orgPrintTemplates.update).not.toHaveBeenCalled();
    });

    it('una de la organización que no creaste y sin permiso de organización → 403', async () => {
      const { controller, orgPrintTemplates } = await build(row({ store_id: null, created_by: 99 }), [], true);
      expect((await failure(controller.updateShare(4, { is_shared: true }))).errorCode).toBe(
        'PRINT_TEMPLATE_NOT_EDITABLE_001',
      );
      expect(orgPrintTemplates.update).not.toHaveBeenCalled();
    });
  });

  describe('aplicar a la tienda (POST :id/clone, r2 H10)', () => {
    const spyFormatWrites = () => ({
      update: jest.spyOn(PrintFormatsService.prototype, 'updateStoreFormat').mockResolvedValue({} as never),
      detail: jest.spyOn(PrintFormatsService.prototype, 'getStoreFormatDetail').mockResolvedValue({} as never),
    });

    it('una plantilla privada de otra tienda no existe para esta (404) y no se aplica', async () => {
      const { controller } = await build(row({ store_id: STORE + 1 }), [], true);
      const spies = spyFormatWrites();
      expect((await failure(controller.cloneTemplate(4))).errorCode).toBe('PRINT_TEMPLATE_NOT_FOUND_001');
      expect(spies.update).not.toHaveBeenCalled();
    });

    it('una de la organización o de la propia tienda se aplica al formato', async () => {
      for (const found of [row({ store_id: null }), row()]) {
        const { controller } = await build(found, [], true);
        const spies = spyFormatWrites();
        await controller.cloneTemplate(4);
        expect(spies.update).toHaveBeenCalledWith(
          STORE,
          ORG,
          'quotation',
          expect.objectContaining({ template_id: 4 }),
        );
        jest.restoreAllMocks();
        context();
      }
    });
  });

  describe('eliminar (DELETE :id)', () => {
    it('sin usos se elimina', async () => {
      const { controller, printTemplates, usage } = await build(row());
      await controller.deleteTemplate(4);
      expect(usage.printTemplateUses).toHaveBeenCalledWith(ORG, [4], STORE);
      expect(printTemplates.delete).toHaveBeenCalledWith({ where: { id: 4 } });
    });

    it('en uso por un formato o un perfil de facturación → 409 con la lista y no se borra', async () => {
      const { controller, printTemplates } = await build(row(), [
        { kind: 'invoice_profile', ref: '2', label: 'Perfil de facturación: POS', active: true },
      ]);
      const error = await failure(controller.deleteTemplate(4));
      expect(error.errorCode).toBe('TEMPLATE_IN_USE_001');
      expect(JSON.stringify(error.getResponse?.())).toContain('Perfil de facturación: POS');
      expect(printTemplates.delete).not.toHaveBeenCalled();
    });
  });

  describe('duplicar (POST :id/duplicate)', () => {
    it('copia cualquier plantilla visible (también de sistema) como plantilla de la tienda', async () => {
      const { controller, printTemplates, versions } = await build(
        row({ is_system: true, store_id: null, organization_id: null, name: 'Cotización Vendix' }),
      );

      await controller.duplicateTemplate(4);

      expect(printTemplates.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organization_id: ORG,
          store_id: STORE,
          created_by: USER,
          format_type: 'quotation',
          name: 'Cotización Vendix (copia)',
          is_system: false,
          is_shared: false,
        }),
      });
      expect(versions.record).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'print', ref: 'lib:30', label: 'Creada' }),
      );
    });

    it('el nombre de la copia respeta el tope de 120 caracteres', async () => {
      const { controller, printTemplates } = await build(row({ name: 'x'.repeat(120) }));
      await controller.duplicateTemplate(4);
      const name = printTemplates.create.mock.calls[0][0].data.name as string;
      expect(name).toHaveLength(120);
      expect(name.endsWith(' (copia)')).toBe(true);
    });
  });
});
