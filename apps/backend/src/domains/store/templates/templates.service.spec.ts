import { RequestContextService } from '@common/context/request-context.service';
import { TemplatesService } from './templates.service';

/**
 * QUI-1199 P5 · API de Configuración → Plantillas (fachada).
 *
 * Como dueño o administrador de una tienda en `https://<tienda>.vendix.com/admin`,
 * quiero un solo lugar que liste, active, duplique, elimine, versione y
 * restaure mis plantillas de impresión, correo y WhatsApp, para gestionarlas
 * sin buscarlas por toda la aplicación, sin que lo que imprimo o envío cambie
 * por sí solo.
 *
 * Pasos en pantalla: abrir Configuración → Plantillas; las pestañas que ves
 * dependen de tus permisos; en Impresión, abrir Historial del ticket POS y
 * pulsar Restaurar en una versión; en Correo, eliminar una plantilla asignada
 * (se bloquea con la lista de usos).
 */
const STORE = 10;
const ORG = 1;

function context(permissions: string[], extra: Record<string, unknown> = {}) {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    organization_id: ORG,
    user_id: 7,
    is_super_admin: false,
    is_owner: false,
    permissions,
    ...extra,
  } as never);
}

function build() {
  const print = {
    listStoreFormats: jest.fn().mockResolvedValue([
      { format_type: 'pos_sale_ticket', name: 'Ticket de Venta POS', category: 'Ventas POS', template_name: 'Por defecto del sistema', is_active: true },
      { format_type: 'quotation', name: 'Cotización Comercial', category: 'Comercial', template_name: 'Por defecto del sistema', is_active: true },
    ]),
    listOwnLibraryTemplateSummaries: jest.fn().mockResolvedValue([
      {
        id: 3,
        is_system: false,
        store_id: null,
        name: 'Ticket corporativo',
        description: null,
        format_type: 'pos_sale_ticket',
        is_shared: true,
        author: { first_name: 'Ana', last_name: 'Ruiz' },
        created_at: new Date(),
        updated_at: new Date(),
      },
      {
        id: 4,
        is_system: false,
        store_id: STORE,
        name: 'Cotización tienda',
        description: 'Con logo',
        format_type: 'quotation',
        is_shared: false,
        author: null,
        created_at: new Date(),
        updated_at: new Date(),
      },
    ]),
    canEditLibraryTemplate: jest.fn((template: { store_id: number | null }) => template.store_id === STORE),
    createStoreTemplate: jest.fn().mockResolvedValue({ id: 20 }),
    getStoreFormatDetail: jest.fn().mockResolvedValue({ name: 'Ticket de Venta POS', is_active: true }),
    getLibraryTemplate: jest.fn().mockResolvedValue({ id: 4 }),
    assertLibraryTemplateVisible: jest.fn().mockResolvedValue(undefined),
    updateStoreFormat: jest.fn().mockResolvedValue({ format_type: 'pos_sale_ticket' }),
    updateLibraryTemplate: jest.fn().mockResolvedValue({ id: 4 }),
    resetStoreFormatToDefault: jest.fn().mockResolvedValue({ success: true }),
    duplicateStoreFormat: jest.fn().mockResolvedValue({ id: 21 }),
    duplicateLibraryTemplate: jest.fn().mockResolvedValue({ id: 22 }),
    deleteLibraryTemplate: jest.fn().mockResolvedValue({ id: 4 }),
  };
  const email = {
    findAllWithUses: jest.fn().mockImplementation(async () => ({
      rows: [{ id: 5, name: 'Bienvenida', active_uses: 1 }],
      uses: await usage.emailUses([5]),
    })),
    snapshot: jest.fn().mockResolvedValue({ subject: 'Hola' }),
    assertExists: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue({ id: 5 }),
    duplicate: jest.fn().mockResolvedValue({ id: 6 }),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const whatsapp = {
    list: jest.fn().mockResolvedValue([{ id: 9, name: 'promo', language: 'es', is_active: true }]),
    get: jest.fn().mockResolvedValue({ id: 9, name: 'promo', language: 'es' }),
    assertExists: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue({ id: 9 }),
    setActive: jest.fn().mockResolvedValue({ id: 9, is_active: false }),
    duplicate: jest.fn().mockResolvedValue({ id: 10 }),
    remove: jest.fn().mockResolvedValue({ id: 9 }),
  };
  const versions = {
    list: jest.fn().mockResolvedValue([{ id: 2, version: 2 }]),
    get: jest.fn(),
    first: jest.fn().mockResolvedValue(null),
  };
  const usage = {
    printTemplateUses: jest.fn().mockResolvedValue(
      new Map([[3, [{ kind: 'print_format', ref: '11:pos_sale_ticket', label: 'x', active: true }]]]),
    ),
    emailUses: jest.fn().mockResolvedValue(
      new Map([
        [
          5,
          [
            { kind: 'automatic_email', ref: 'service_reminder', label: 'y', active: true },
            { kind: 'automatic_email', ref: 'customer_updated', label: 'z', active: true },
            // A campaign already sent does not make it «in use» nor counts as a use kind.
            { kind: 'campaign', ref: '3', label: 'w', active: false },
          ],
        ],
      ]),
    ),
    whatsappUses: jest.fn().mockResolvedValue(new Map()),
  };
  const service = new TemplatesService(
    print as never,
    email as never,
    whatsapp as never,
    versions as never,
    usage as never,
  );
  return { service, print, email, whatsapp, versions, usage };
}

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { errorCode?: string; message?: string; getStatus?: () => number };
  }
  throw new Error('expected a failure');
};

describe('TemplatesService (QUI-1199 P5)', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('listado agregado', () => {
    it('con el permiso del módulo lista los tres canales con su estado de uso', async () => {
      context(['store:templates:read']);
      const { service, print, usage } = build();

      const result = await service.list({});

      // r5 NIT · the uses of the e-mail templates are read once, not again after the listing.
      expect(usage.emailUses).toHaveBeenCalledTimes(1);
      expect(result.channels).toEqual(['print', 'email', 'whatsapp']);
      expect(print.listOwnLibraryTemplateSummaries).toHaveBeenCalledWith(ORG, STORE);
      expect(result.print?.formats.map((f) => f.ref)).toEqual(['pos_sale_ticket', 'quotation']);
      // System templates are the formats themselves, not a second card.
      expect(result.print?.templates.map((t) => [t.ref, t.origin, t.editable, t.in_use, t.format_name])).toEqual([
        ['lib:3', 'organization', false, true, 'Ticket de Venta POS'],
        ['lib:4', 'store', true, false, 'Cotización Comercial'],
      ]);
      expect(result.print?.templates.map((t) => t.use_kinds)).toEqual([['print_format'], []]);
      expect(result.email).toEqual([
        expect.objectContaining({
          id: 5,
          ref: '5',
          in_use: true,
          active_uses: 1,
          use_kinds: ['automatic_email'],
        }),
      ]);
      expect(result.whatsapp).toEqual([
        expect.objectContaining({ id: 9, ref: '9', in_use: false, use_kinds: [] }),
      ]);
    });

    it('un permiso viejo abre solo su canal (nadie ve más que antes)', async () => {
      context(['store:email_templates:read']);
      const { service, print, whatsapp } = build();

      const result = await service.list({});

      expect(result.channels).toEqual(['email']);
      expect(result).not.toHaveProperty('print');
      expect(result).not.toHaveProperty('whatsapp');
      expect(print.listStoreFormats).not.toHaveBeenCalled();
      expect(whatsapp.list).not.toHaveBeenCalled();
    });

    it('pedir un canal sin permiso responde 403', async () => {
      context(['store:email_templates:read']);
      const { service } = build();
      expect((await failure(service.list({ channel: 'print' }))).errorCode).toBe('AUTH_PERM_001');
    });

    it('la búsqueda filtra formatos y plantillas por nombre', async () => {
      context(['store:templates:read']);
      const { service, email } = build();

      const result = await service.list({ channel: 'print', search: 'cotiz' });

      expect(result.print?.formats.map((f) => f.ref)).toEqual(['quotation']);
      expect(result.print?.templates.map((t) => t.ref)).toEqual(['lib:4']);
      expect(email.findAllWithUses).not.toHaveBeenCalled();
    });
  });

  describe('permisos por canal', () => {
    it('ver no alcanza para escribir: 403 al duplicar con solo lectura', async () => {
      context(['store:templates:read']);
      const { service, email } = build();
      expect((await failure(service.duplicate('email', '5'))).errorCode).toBe('AUTH_PERM_001');
      expect(email.duplicate).not.toHaveBeenCalled();
    });

    it('gestionar un canal viejo no abre otro canal', async () => {
      context(['store:social_sales:manage']);
      const { service } = build();
      await expect(service.duplicate('whatsapp', '9')).resolves.toEqual({ id: 10 });
      expect((await failure(service.duplicate('email', '5'))).errorCode).toBe('AUTH_PERM_001');
    });

    it('el superadministrador entra a todo', async () => {
      context([], { is_super_admin: true });
      const { service } = build();
      await expect(service.duplicate('print', 'quotation')).resolves.toEqual({ id: 21 });
    });

    it('un canal o referencia imposible responde 404 TEMPLATE_NOT_FOUND_001', async () => {
      context(['store:templates:manage']);
      const { service } = build();
      for (const [channel, ref] of [
        ['sms', '1'],
        ['print', 'not_a_format'],
        ['print', 'lib:abc'],
        ['email', '0'],
        ['whatsapp', '-3'],
        ['email', '99999999999'],
      ]) {
        expect((await failure(service.usageOf(channel, ref))).errorCode).toBe('TEMPLATE_NOT_FOUND_001');
      }
    });
  });

  describe('acciones', () => {
    beforeEach(() => context(['store:templates:manage']));

    it('crear guarda una plantilla de impresión de la tienda', async () => {
      const { service, print } = build();
      const dto = { channel: 'print' as const, format_type: 'quotation' as never, name: 'Mía', definition: {} };
      await service.create(dto);
      expect(print.createStoreTemplate).toHaveBeenCalledWith(STORE, ORG, 7, dto);
    });

    it('activar o desactivar delega en el dueño de cada canal', async () => {
      const { service, print, email, whatsapp } = build();
      await service.setActive('print', 'quotation', false);
      await service.setActive('email', '5', false);
      await service.setActive('whatsapp', '9', false);
      expect(print.updateStoreFormat).toHaveBeenCalledWith(STORE, ORG, 'quotation', { is_active: false });
      expect(email.update).toHaveBeenCalledWith(5, { is_active: false });
      expect(whatsapp.setActive).toHaveBeenCalledWith(9, false);
      expect((await failure(service.setActive('print', 'lib:4', true))).errorCode).toBe(
        'TEMPLATE_ACTION_UNSUPPORTED_001',
      );
    });

    it('duplicar: formato → plantilla de la tienda; biblioteca, correo y WhatsApp → copia', async () => {
      const { service, print, email, whatsapp } = build();
      await service.duplicate('print', 'pos_sale_ticket');
      await service.duplicate('print', 'lib:3');
      await service.duplicate('email', '5');
      await service.duplicate('whatsapp', '9');
      // D91: a copy carries saved content, so it skips the strict variable check.
      expect(print.duplicateStoreFormat).toHaveBeenCalledWith(STORE, ORG, 7, 'pos_sale_ticket', {
        skipVariableValidation: true,
      });
      expect(print.duplicateLibraryTemplate).toHaveBeenCalledWith(STORE, ORG, 7, 3, {
        skipVariableValidation: true,
      });
      expect(email.duplicate).toHaveBeenCalledWith(5);
      expect(whatsapp.duplicate).toHaveBeenCalledWith(9);
    });

    it('eliminar: un formato no se elimina (se restaura de fábrica); el resto delega', async () => {
      const { service, print, email, whatsapp } = build();
      const error = await failure(service.remove('print', 'pos_sale_ticket'));
      expect(error.errorCode).toBe('TEMPLATE_ACTION_UNSUPPORTED_001');
      expect(error.message).toContain('Restaurar de fábrica');

      await expect(service.remove('email', '5')).resolves.toEqual({ id: 5 });
      await service.remove('print', 'lib:4');
      await service.remove('whatsapp', '9');
      expect(email.remove).toHaveBeenCalledWith(5);
      expect(print.deleteLibraryTemplate).toHaveBeenCalledWith(STORE, ORG, 4);
      expect(whatsapp.remove).toHaveBeenCalledWith(9);
    });

    it('usos: un formato está en uso si está activo; correo con sus asignaciones', async () => {
      const { service } = build();
      expect(await service.usageOf('print', 'pos_sale_ticket')).toEqual({
        uses: [
          { kind: 'print_format', ref: 'pos_sale_ticket', label: 'Formato de impresión: Ticket de Venta POS', active: true },
        ],
        in_use: true,
      });
      expect((await service.usageOf('email', '5')).in_use).toBe(true);
      expect((await service.usageOf('whatsapp', '9')).in_use).toBe(false);
    });
  });

  describe('versiones', () => {
    beforeEach(() => context(['store:templates:manage']));

    it('el historial se pide por la referencia de la plantilla, tras comprobar que es de la tienda', async () => {
      const { service, versions, print, usage } = build();
      await service.listVersions('print', 'lib:4');
      // r9 H21 · only its existence is checked: the uses are not computed.
      expect(print.assertLibraryTemplateVisible).toHaveBeenCalledWith(STORE, ORG, 4);
      expect(print.getLibraryTemplate).not.toHaveBeenCalled();
      expect(usage.printTemplateUses).not.toHaveBeenCalled();
      expect(versions.list).toHaveBeenCalledWith('print', 'lib:4', {});

      await service.listVersions('print', 'lib:4', { page: 2, limit: 10 });
      expect(versions.list).toHaveBeenLastCalledWith('print', 'lib:4', { page: 2, limit: 10 });
    });

    it('restaurar un formato vuelve a guardar su plantilla y ajustes como versión «restore»', async () => {
      const { service, versions, print } = build();
      versions.get.mockResolvedValue({
        version: 3,
        snapshot: { template_id: 4, overrides: { styles: { font_size: 11 } } },
      });

      await service.restoreVersion('print', 'pos_sale_ticket', 12);

      expect(versions.get).toHaveBeenCalledWith('print', 'pos_sale_ticket', 12);
      expect(print.updateStoreFormat).toHaveBeenCalledWith(
        STORE,
        ORG,
        'pos_sale_ticket',
        { template_id: 4, overrides: { styles: { font_size: 11 } } },
        { source: 'restore', label: 'Restaurada la versión 3', skipVariableValidation: true },
      );
    });

    it('restaurar la versión de fábrica del formato (sin personalizar) limpia los ajustes', async () => {
      const { service, versions, print } = build();
      versions.get.mockResolvedValue({ version: 1, snapshot: { template_id: null, overrides: null } });

      await service.restoreVersion('print', 'quotation', 1);

      expect(print.updateStoreFormat).toHaveBeenCalledWith(
        STORE,
        ORG,
        'quotation',
        { template_id: null, overrides: {} },
        expect.objectContaining({ source: 'restore' }),
      );
    });

    it('restaurar correo y WhatsApp devuelve su contenido al servicio de cada canal', async () => {
      const { service, versions, email, whatsapp } = build();
      versions.get.mockResolvedValueOnce({
        version: 2,
        snapshot: { name: 'Bienvenida', subject: 'Hola', body_html: '<p>x</p>', body_text: null, design_json: { mjml: '<mjml/>' } },
      });
      await service.restoreVersion('email', '5', 30);
      expect(email.update).toHaveBeenCalledWith(
        5,
        { name: 'Bienvenida', subject: 'Hola', body_html: '<p>x</p>', body_text: null, design_json: { mjml: '<mjml/>' }, preheader: null },
        { source: 'restore', label: 'Restaurada la versión 2', skipVariableValidation: true },
      );

      // QUI-1199 (P10): the preheader of the version comes back; an HTML
      // template with preheader stores it without MJML.
      versions.get.mockResolvedValueOnce({
        version: 3,
        snapshot: { name: 'Bienvenida', subject: 'Hola', body_html: '<p>y</p>', body_text: null, design_json: { preheader: 'Solo hoy' } },
      });
      await service.restoreVersion('email', '5', 32);
      expect(email.update).toHaveBeenLastCalledWith(
        5,
        { name: 'Bienvenida', subject: 'Hola', body_html: '<p>y</p>', body_text: null, design_json: null, preheader: 'Solo hoy' },
        { source: 'restore', label: 'Restaurada la versión 3', skipVariableValidation: true },
      );

      versions.get.mockResolvedValueOnce({
        version: 1,
        snapshot: { design: { name: 'promo' }, variable_bindings: { body: ['customer.first_name'] } },
      });
      await service.restoreVersion('whatsapp', '9', 31);
      expect(whatsapp.update).toHaveBeenCalledWith(
        9,
        { design: { name: 'promo' }, variable_bindings: { body: ['customer.first_name'] } },
        { source: 'restore', label: 'Restaurada la versión 1', skipVariableValidation: true },
      );
    });

    it('fábrica de un formato = plantilla de sistema (mismo efecto que el DELETE de siempre)', async () => {
      const { service, print, versions } = build();
      await service.restoreFactory('print', 'pos_sale_ticket');
      expect(print.resetStoreFormatToDefault).toHaveBeenCalledWith(STORE, 'pos_sale_ticket');
      expect(print.getStoreFormatDetail).toHaveBeenCalledWith(STORE, 'pos_sale_ticket');
      expect(versions.first).not.toHaveBeenCalled();
    });

    it('fábrica de correo = su primera versión; sin historial responde 409', async () => {
      const { service, versions, email } = build();
      expect((await failure(service.restoreFactory('email', '5'))).errorCode).toBe(
        'TEMPLATE_FACTORY_UNAVAILABLE_001',
      );

      versions.first.mockResolvedValue({
        version: 1,
        snapshot: { name: null, subject: 'Original', body_html: '<p>o</p>', body_text: 'o', design_json: null },
      });
      await service.restoreFactory('email', '5');
      expect(email.update).toHaveBeenCalledWith(
        5,
        { subject: 'Original', body_html: '<p>o</p>', body_text: 'o', design_json: null, preheader: null },
        { source: 'factory', label: 'Vuelta a la primera versión', skipVariableValidation: true },
      );
    });

    it('restaurar un correo sin diseño visual quita el diseño que la plantilla tenía (H9)', async () => {
      const { service, versions, email } = build();
      versions.get.mockResolvedValueOnce({
        version: 2,
        snapshot: { name: 'Bienvenida', subject: 'Hola', body_html: '<p>y</p>', body_text: null, design_json: null },
      });
      await service.restoreVersion('email', '5', 12);
      expect(email.update.mock.calls[0][1]).toMatchObject({ design_json: null });
    });

    it('fábrica de una plantilla de biblioteca = su primera versión', async () => {
      const { service, versions, print } = build();
      versions.first.mockResolvedValue({
        version: 1,
        snapshot: { name: 'Cotización tienda', description: null, definition: { paper: {} } },
      });
      await service.restoreFactory('print', 'lib:4');
      expect(print.updateLibraryTemplate).toHaveBeenCalledWith(
        STORE,
        ORG,
        4,
        { name: 'Cotización tienda', description: '', definition: { paper: {} } },
        { source: 'factory', label: 'Vuelta a la primera versión', skipVariableValidation: true },
      );
    });
  });
});
