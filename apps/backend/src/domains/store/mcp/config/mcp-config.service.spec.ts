import {
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Injectable,
  Param,
  ParseIntPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { MetadataScanner } from '@nestjs/core';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, MaxLength } from 'class-validator';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { DomainRegistrationGuard } from '../../../../common/services/rate-limit/domain-registration.guard';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { StoreDomainsController } from '../../domains/domains.controller';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { McpConfigService } from './mcp-config.service';
import { realPanel } from './mcp-config.testing';
import { McpPanelService, type PanelCall, type PanelRoute } from './mcp-panel.service';
import { SECCIONES } from './sections';

jest.setTimeout(600_000);

const PERSONA = {
  user_id: 11,
  store_id: 7,
  organization_id: 1,
  is_super_admin: false,
  is_owner: true,
  permissions: ['store:integrations:mcp'],
};
const as = <T>(work: () => Promise<T>, extra: object = {}) =>
  RequestContextService.runIsolated({ ...PERSONA, ...extra } as never, work);

/**
 * QUI-1550 · Como dueño de la tienda, quiero que mi IA lea la configuración y
 * me proponga cambios que se entienden, para aprobarlos sin sorpresas.
 */
describe('configuración de la tienda por MCP', () => {
  let store: Record<string, unknown>;
  let sent: { route: PanelRoute; call: PanelCall }[];
  let reads: PanelRoute[];
  let answer_of: unknown;
  let config: McpConfigService;
  let real: McpPanelService;

  beforeAll(() => {
    real = realPanel();
  });
  beforeEach(() => {
    sent = [];
    reads = [];
    answer_of = { id: 50 };
    store = {
      'GET store/settings': {
        pos: { allow_discount: true, tips: { enabled: false }, secreto_interno: 'x' },
        cash_register: { enabled: true },
      },
      'GET store/users/management': [{ id: 5, first_name: 'Ana', last_name: 'Ruiz' }],
      'GET store/roles': [
        { id: 3, name: 'cajero', is_system_role: false },
        { id: 4, name: 'owner', is_system_role: true },
      ],
      'GET store/inventory/suppliers/:id': {
        id: 9,
        name: 'Prov',
        code: 'P9',
        state: 'inactive',
        addresses: { address_line1: 'Calle 1', city: 'Cali' },
      },
    };
    // Datos de mentira, con las formas y las reglas de las rutas de verdad.
    const panel = {
      permissions: () => [],
      bodyType: (route: PanelRoute) => real.bodyType(route),
      queryFields: (route: PanelRoute) => real.queryFields(route),
      check: async () => undefined,
      read: async (route: PanelRoute) => {
        reads.push(route);
        const key = route in store ? route : route.replace('/:id', '');
        const data = store[key];
        return { data: Array.isArray(data) && key !== route ? data[0] : data };
      },
      call: async (route: PanelRoute, call: PanelCall) => {
        sent.push({ route, call });
        return answer_of;
      },
    };
    config = new McpConfigService(panel as never, {} as never, { emit: jest.fn() } as never);
  });

  const read = async (seccion: string, args: object = {}) =>
    JSON.parse(
      (await as(async () =>
        config.registry.get(`read_settings_${seccion}`)!.handler!(args as never, {} as never),
      )) as string,
    );
  const preview = (seccion: string, args: object, extra: object = {}) =>
    as(
      async () => config.registry.get(`change_settings_${seccion}`)!.preview!(args as never, {} as never),
      extra,
    );
  const apply = async (seccion: string, args: object) =>
    JSON.parse(
      (await as(async () =>
        config.registry.get(`change_settings_${seccion}`)!.handler!(args as never, {} as never),
      )) as string,
    );

  it('hay una lectura y un cambio por cada una de las 16 secciones del panel', () => {
    expect(SECCIONES.map(({ id }) => id)).toEqual([
      'negocio', 'equipo', 'seguridad', 'notificaciones', 'ventas', 'caja', 'pagos', 'facturacion',
      'inventario', 'comercio', 'industria', 'conectores', 'plantillas', 'ia', 'datos', 'legal',
    ]);
    for (const { id, ajustes } of SECCIONES) {
      expect(config.registry.get(`read_settings_${id}`)).toBeDefined();
      expect(config.registry.get(`change_settings_${id}`)).toBeDefined();
      // Ningún cambio queda sin su lectura.
      for (const { lee } of Object.values(ajustes)) expect(lee).toMatch(/^GET /);
    }
  });

  it('sin decir qué ajuste, cuenta qué se puede y qué solo se hace en el panel', async () => {
    const { ajustes, solo_en_el_panel } = await read('facturacion');
    expect(ajustes).toContainEqual(expect.objectContaining({ ajuste: 'numeraciones' }));
    expect(JSON.stringify(solo_en_el_panel)).toContain('Son secretos');
  });

  it('lee solo lo que declara la ficha', async () => {
    const answer = await read('ventas', { ajuste: 'propinas' });
    expect(answer.actual).toEqual({ tips: { enabled: false } });
    expect(JSON.stringify(answer)).not.toContain('secreto_interno');
  });

  it('muestra el antes y el después, y guarda la sección sin perder lo demás', async () => {
    const args = { ajuste: 'propinas', operacion: 'editar', datos: { tips: { enabled: true } } };
    const proposal = await preview('ventas', args);
    expect(proposal).toMatchObject({ status: 'ok', changes: [{ from: 'no', to: 'sí' }] });
    expect(config.summary(proposal as never)).toMatch(/: no → sí$/m);
    expect(sent).toEqual([]);

    await apply('ventas', args);
    expect(sent).toEqual([
      {
        route: 'PATCH store/settings',
        call: expect.objectContaining({
          body: {
            pos: { allow_discount: true, tips: { enabled: true }, secreto_interno: 'x' },
          },
        }),
      },
    ]);
  });

  it.each([
    ['ya está así', { datos: { tips: { enabled: false } } }, /Ya está así/],
    ['«false» en texto', { datos: { tips: { enabled: 'false' } } }, /solo recibe true o false/],
    ['un dato que no es de ahí', { datos: { password: 'x' } }, /No se puede cambiar por aquí: password/],
    ['sin datos', { datos: {} }, /Falta qué cambiar/],
    ['un dato tapado en la lectura', { datos: { tips: { enabled: '[oculto]' } } }, /viene tapado/],
  ])('no propone: %s', async (_label, extra, message) => {
    const answer = await preview('ventas', { ajuste: 'propinas', operacion: 'editar', ...extra });
    expect(answer).toMatchObject({ status: 'error', message: expect.stringMatching(message) });
  });

  it('dice por su nombre lo que falta', async () => {
    const answer = await preview('equipo', {
      ajuste: 'usuarios',
      operacion: 'crear',
      datos: { first_name: 'Ana', role_id: 3 },
    });
    expect(answer).toMatchObject({
      status: 'error',
      message: 'Falta: Apellidos (`last_name`), Correo (`email`).',
    });
  });

  describe('usuarios y roles', () => {
    const crear = {
      ajuste: 'usuarios',
      operacion: 'crear',
      datos: { first_name: 'Ana', last_name: 'Ruiz', email: 'ana@x.co', role_id: 3 },
    };

    it('solo los propone la conexión del dueño', async () => {
      expect(await preview('equipo', crear, { is_owner: false, roles: ['admin'] })).toMatchObject({
        status: 'error',
        message: expect.stringContaining('Solo el dueño'),
      });
    });

    it('la contraseña la pone Vendix al aplicar y nadie la ve', async () => {
      const proposal = await preview('equipo', crear);
      expect(proposal).toMatchObject({ status: 'ok' });
      expect(config.summary(proposal as never)).toContain('• Rol: cajero');
      const answer = await apply('equipo', crear);
      const { password } = sent[0].call.body as { password: string };
      expect(password.length).toBeGreaterThan(16);
      expect(JSON.stringify([proposal, answer])).not.toContain(password);
    });

    it('un rol de Vendix no se cambia', async () => {
      store['GET store/roles/:id'] = { id: 4, name: 'owner', is_system_role: true };
      expect(
        await preview('equipo', { ajuste: 'roles', operacion: 'editar', id: 4, datos: { description: 'x' } }),
      ).toMatchObject({ status: 'error', message: expect.stringContaining('Es un rol de Vendix') });
    });

    it('sus datos son personales; los de otros ajustes no', () => {
      expect(McpConfigService.isPersonal('change_settings_equipo', { ajuste: 'usuarios' })).toBe(true);
      expect(McpConfigService.isPersonal('change_settings_ventas', { ajuste: 'propinas' })).toBe(false);
      expect(McpConfigService.isPersonal('change_settings_ventas', {})).toBe(true);
    });
  });

  it('cambiar un dato no reinicia otro: el proveedor inactivo sigue inactivo', async () => {
    await apply('inventario', { ajuste: 'proveedores', operacion: 'editar', id: 9, datos: { name: 'Nuevo' } });
    expect(sent[0].call.body).toMatchObject({ name: 'Nuevo', state: 'inactive' });
    expect(sent[0].call.body).not.toHaveProperty('address');
  });

  it('un grupo que se reemplaza entero viaja con lo que ya tenía', async () => {
    await apply('inventario', {
      ajuste: 'proveedores', operacion: 'editar', id: 9, datos: { 'address.city': 'Bogotá' },
    });
    expect(sent[0].call.body).toMatchObject({ address: { address_line1: 'Calle 1', city: 'Bogotá' } });
  });

  it('un salto de línea de la IA no parece otro dato', async () => {
    const proposal = await preview('inventario', {
      ajuste: 'proveedores', operacion: 'editar', id: 9, datos: { name: 'X\n• Estado: activo' },
    });
    expect(config.summary(proposal as never).split('\n')).toHaveLength(2);
  });

  it('lo que lleva un secreto se manda al panel', async () => {
    expect(
      await preview('facturacion', {
        ajuste: 'numeraciones',
        operacion: 'crear',
        datos: {
          document_type: 'sales_invoice', resolution_number: '1', resolution_date: '2026-01-01', prefix: 'FE',
          range_from: 1, range_to: 9, valid_from: '2026-01-01', valid_to: '2028-01-01',
        },
      }),
    ).toMatchObject({ status: 'error', message: expect.stringContaining('es un secreto') });
  });

  it('borrar para siempre pide la palabra a la persona', async () => {
    store['GET store/trash'] = { items: [{ id: 1, type: 'taxes', name: 'IVA' }] };
    const args = { ajuste: 'papelera', operacion: 'borrar', id: 1, datos: { type: 'taxes' } };
    expect(await preview('datos', args)).toMatchObject({
      status: 'error', message: expect.stringContaining('ELIMINAR'),
    });
    expect(
      await preview('datos', { ...args, datos: { type: 'taxes', confirmacion: 'ELIMINAR' } }),
    ).toMatchObject({ status: 'ok' });
  });

  it('vaciar la papelera dice qué y cuánto se borra', async () => {
    const args = { ajuste: 'papelera', operacion: 'vaciar', datos: { confirmacion: 'ELIMINAR' } };
    store['GET store/trash'] = {
      items: [],
      types: [
        { label: 'Producto', count: 3, always_kept: false },
        { label: 'Foto o video', count: 9, always_kept: true },
      ],
    };
    const { message } = (await preview('datos', args)) as { message: string };
    expect(message).toContain('Producto (3)');
    expect(message).not.toContain('Foto o video');
    store['GET store/trash'] = { items: [], types: [] };
    expect(await preview('datos', args)).toMatchObject({
      status: 'error', message: expect.stringContaining('no hay nada'),
    });
  });

  it('solo reintenta una carga que falló', async () => {
    store['GET store/bulk-uploads'] = [
      { id: 1, file_name: 'a.xlsx', status: 'completed' },
      { id: 2, file_name: 'b.xlsx', status: 'failed' },
    ];
    const args = { ajuste: 'cargas', operacion: 'reintentar' };
    expect(await preview('datos', { ...args, id: 1 })).toMatchObject({ status: 'error' });
    expect(await preview('datos', { ...args, id: 2 })).toMatchObject({ status: 'ok' });
  });

  describe('tarifas de retención y de nómina, en porcentaje', () => {
    const editar = (rate: unknown) => ({
      ajuste: 'retenciones', operacion: 'editar', id: 1, datos: { rate },
    });
    beforeEach(() => {
      store['GET store/withholding-tax/concepts'] = [
        { id: 1, code: 'T', name: 'Transporte', rate: '0.025000', applies_to: 'service' },
      ];
      store['GET store/payroll/rules/:year'] = { severance_interest_rate: 0.12, minimum_wage: 1750905 };
    });

    it('«1» es 1 %: así se lee, se aprueba y se guarda', async () => {
      const { actual, cambios } = await read('facturacion', { ajuste: 'retenciones' });
      expect(actual[0].rate).toBe(2.5);
      expect(cambios.editar.datos).toContainEqual(
        expect.objectContaining({ dato: 'rate', nombre: 'Tarifa (%)', unidad: expect.stringContaining('porcentaje') }),
      );
      expect(config.summary((await preview('facturacion', editar(1))) as never)).toContain('• Tarifa (%): 2,5 → 1');
      await apply('facturacion', editar(1));
      expect(sent[0].call.body).toMatchObject({ rate: 0.01 });
    });

    it.each([[0.966, 0.00966], ['11', 0.11], [0, 0], [100, 1]])('%s %% viaja como %s', async (value, rate) => {
      await apply('facturacion', editar(value));
      expect(sent[0].call.body).toMatchObject({ rate });
    });

    it.each([101, -1, 1.23456, 'mucho', null])('%s no es un porcentaje', async (value) => {
      expect(await preview('facturacion', editar(value))).toMatchObject({
        status: 'error', message: expect.stringContaining('va en porcentaje'),
      });
    });

    it('la misma tarifa no es un cambio', async () => {
      expect(await preview('facturacion', editar(2.5))).toMatchObject({ message: expect.stringContaining('Ya está así') });
    });

    it('en nómina también', async () => {
      const args = { ajuste: 'parametros_nomina', operacion: 'editar', id: 2026, datos: { severance_interest_rate: 1 } };
      expect(config.summary((await preview('facturacion', args)) as never)).toContain('• Intereses de cesantías (%): 12 → 1');
      await apply('facturacion', args);
      expect(sent[0].call.body).toEqual({ severance_interest_rate: 0.01 });
    });
  });

  describe('módulos que la tienda no puede tener', () => {
    const activar = (key: string) => ({
      ajuste: 'modulos', operacion: 'editar', datos: { [`STORE_ADMIN.${key}`]: true },
    });
    const tienda = (general: object, extra: object = {}) => {
      store['GET store/settings'] = { general, panel_ui: { STORE_ADMIN: { hospitality: false } }, ...extra };
    };

    it('dice cuál y para qué tipo de negocio es', async () => {
      tienda({ industries: ['retail'], store_type: 'physical' });
      expect(await preview('equipo', activar('hospitality'))).toMatchObject({
        status: 'error', message: expect.stringMatching(/Hotelería es para otro tipo de negocio \(hotel\)/),
      });
      expect(await preview('equipo', activar('ecommerce'))).toMatchObject({
        status: 'error', message: expect.stringContaining('tienda de tipo «física»'),
      });
      expect(await preview('equipo', activar('customers'))).toMatchObject({ status: 'ok' });
    });

    it('un hotel sí la activa, y apagar siempre se puede', async () => {
      tienda({ industries: ['hospitality'], store_type: 'hybrid' });
      expect(await preview('equipo', activar('hospitality'))).toMatchObject({ status: 'ok' });
      tienda({ industries: ['retail'] }, { panel_ui: { STORE_ADMIN: { hospitality: true } } });
      expect(
        await preview('equipo', { ...activar('x'), datos: { 'STORE_ADMIN.hospitality': false } }),
      ).toMatchObject({ status: 'ok' });
    });

    it('con cocina física no van las comandas en pantalla', async () => {
      tienda({ industries: ['restaurant'] }, { restaurant: { kitchen_mode: 'physical' } });
      expect(await preview('equipo', activar('restaurant_ops_kds'))).toMatchObject({
        status: 'error', message: expect.stringContaining('cocina física'),
      });
    });
  });

  describe('datos fiscales', () => {
    const editar = (datos: object) => ({ ajuste: 'datos_fiscales', operacion: 'editar', datos });
    const dian = (enablement_status: string) => {
      store['GET store/invoicing/dian-config'] = [{ id: 1, environment: 'production', enablement_status }];
    };
    beforeEach(() => {
      store['GET store/settings/fiscal-data'] = { fiscal_data: { nit: '900123456', vat_periodicity: 'bimonthly' } };
      store['GET store/fiscal/calendar-reminders/preview'] = { pending_obligations: 2, pending_reminders: 4 };
      dian('enabled');
    });

    it('avisa antes de aprobar un NIT nuevo con la DIAN activa', async () => {
      expect(await preview('facturacion', editar({ nit: '901999888' }))).toMatchObject({
        status: 'ok', message: expect.stringContaining('son del NIT anterior'),
      });
      dian('not_started');
      const { message } = (await preview('facturacion', editar({ nit: '901999888' }))) as { message: string };
      expect(message).not.toContain('NIT anterior');
    });

    it('al cambiar la periodicidad del IVA pregunta qué hacer con lo anterior', async () => {
      const cambio = { vat_periodicity: 'four_monthly' };
      expect(await preview('facturacion', editar(cambio))).toMatchObject({
        status: 'error', message: expect.stringContaining('`vat_calendar_change`'),
      });
      const decidido = editar({ ...cambio, vat_calendar_change: 'replace' });
      const proposal = await preview('facturacion', decidido);
      expect(proposal).toMatchObject({ status: 'ok', message: expect.stringContaining('Se retiran') });
      expect(config.summary(proposal as never)).toContain('calendario de IVA anterior: reemplazarlos por los nuevos');
      await apply('facturacion', decidido);
      expect(sent[0].call.body).toMatchObject({ vat_calendar_change: 'replace' });
      expect(await preview('facturacion', editar({ vat_calendar_change: 'keep' }))).toMatchObject({ status: 'error' });
    });

    it('sin nada pendiente no pregunta', async () => {
      store['GET store/fiscal/calendar-reminders/preview'] = { pending_obligations: 0, pending_reminders: 0 };
      expect(await preview('facturacion', editar({ vat_periodicity: 'four_monthly' }))).toMatchObject({ status: 'ok' });
      delete store['GET store/fiscal/calendar-reminders/preview'];
      expect(await preview('facturacion', editar({ vat_periodicity: 'four_monthly' }))).toMatchObject({
        status: 'ok', message: expect.stringContaining('se conservan'),
      });
    });

    it('cuenta los avisos que devuelve Vendix al guardar', async () => {
      answer_of = { fiscal_calendar: { message: 'Creamos 3 recordatorios.' }, warnings: [{ message: 'Revisa Config DIAN.' }] };
      const { resumen } = await apply('facturacion', editar({ nit: '901999888' }));
      expect(resumen).toMatch(/listo\. Creamos 3 recordatorios\. Revisa Config DIAN\./);
    });
  });

  describe('dirección web', () => {
    const editar = (slug: unknown) => ({ ajuste: 'direccion_web', operacion: 'editar', datos: { slug } });
    beforeEach(() => {
      // Como la entrega `getSettings()`: fuera de `general`.
      store['GET store/settings'] = { store_slug: 'tienda-vieja', general: { name: 'Tienda', currency: 'COP' } };
      store['GET store/settings/slug-availability'] = { available: true };
    });

    it('se lee, muestra la de antes y avisa lo que deja de servir', async () => {
      expect((await read('negocio', { ajuste: 'direccion_web' })).actual).toEqual({ slug: 'tienda-vieja' });
      const proposal = await preview('negocio', editar('tienda-nueva'), { roles: ['admin'] });
      expect(proposal).toMatchObject({ status: 'ok', changes: [{ from: 'tienda-vieja', to: 'tienda-nueva' }] });
      expect(config.summary(proposal as never)).toMatch(/«tienda-vieja» deja de servir.*QR impresos/);
    });

    it('guarda la sección sin perder lo demás', async () => {
      await as(
        () => config.registry.get('change_settings_negocio')!.handler!(editar('tienda-nueva') as never, {} as never) as never,
        { roles: ['owner'] },
      );
      expect(sent[0].call.body).toEqual({ general: { name: 'Tienda', currency: 'COP', slug: 'tienda-nueva' } });
    });

    it.each([
      ['la misma', 'tienda-vieja', { available: true }, /Ya está así/],
      ['una en uso', 'ocupada', { available: false, reason: 'taken' }, /ya la usa otra tienda/],
      ['mal escrita', 'Mi Tienda', { available: false, reason: 'invalid' }, /solo minúsculas/],
      ['vacía', null, { available: true }, /solo minúsculas/],
    ])('no propone %s', async (_label, slug, available, message) => {
      store['GET store/settings/slug-availability'] = available;
      expect(await preview('negocio', editar(slug), { roles: ['owner'] })).toMatchObject({
        status: 'error', message: expect.stringMatching(message),
      });
    });

    it('solo el dueño o un administrador, antes de proponer', async () => {
      expect(await preview('negocio', editar('tienda-nueva'), { is_owner: false, roles: ['manager'] })).toMatchObject({
        status: 'error', message: expect.stringContaining('dueño o un administrador'),
      });
    });
  });

  it.each([
    ['facturacion', { ajuste: 'conexion_dian', operacion: 'probar', id: 1 }, { success: false, message: 'No se pudo conectar' }, 'No se pudo conectar'],
    ['legal', { ajuste: 'dominios', operacion: 'verificar', id: 1 }, { verified: false }, 'no quedó verificado'],
    ['industria', { ajuste: 'calendarios_externos', operacion: 'leer_ahora', id: 1 }, { last_sync_status: 'error', last_sync_message: 'El enlace no abre' }, 'El enlace no abre'],
  ])('una comprobación que sale mal no dice «listo»: %s', async (seccion, args, answer, message) => {
    store['GET store/invoicing/dian-config/:id'] = { id: 1, name: 'DIAN' };
    store['GET store/domains/:id'] = { id: 1, hostname: 'x.co' };
    store['GET store/hospitality/channels/ical/imports'] = [{ id: 1, name: 'Airbnb' }];
    answer_of = answer;
    expect(await apply(seccion, args)).toEqual({
      error: expect.stringContaining(message), error_code: 'NOT_APPLIED',
    });
  });

  it.each([
    ['facturacion', 'emision', { pos: { on_failure: 'ignore' } }, 'nadie se entera'],
    ['pagos', 'transferencias', { on_charge: 'wait' }, 'queda pendiente'],
    ['inventario', 'costeo', { costing_method: 'fifo' }, 'Consulta a tu contador'],
  ])('avisa lo mismo que el panel: %s › %s', async (seccion, ajuste, datos, message) => {
    store['GET store/settings'] = {};
    expect(await preview(seccion, { ajuste, operacion: 'editar', datos })).toMatchObject({
      status: 'ok', message: expect.stringContaining(message),
    });
  });

  it('un dato personal en el cambio lo vuelve personal, y la placa no sale en el título', () => {
    const personal = (seccion: string, ajuste: string, datos: object) =>
      McpConfigService.isPersonal(`change_settings_${seccion}`, { ajuste, operacion: 'editar', datos });
    expect(personal('negocio', 'direccion', { local_address: { city: 'Cali' } })).toBe(true);
    expect(personal('inventario', 'bodegas', { 'address.city': null })).toBe(true);
    expect(personal('inventario', 'bodegas', { name: 'Norte' })).toBe(false);
    expect(personal('comercio', 'metodos_envio', { origin_latitude: 3.4 })).toBe(true);
    expect(personal('equipo', 'asistencia', { longitude: -76.5 })).toBe(true);
    expect(personal('industria', 'vehiculos', { capacity: 1 })).toBe(true);
    const title = (ajuste: string) =>
      McpConfigService.titleWithoutName('change_settings_industria', { ajuste, operacion: 'editar' });
    expect(title('vehiculos')).toBe('Cambiar el vehículo');
    expect(title('domiciliarios')).toBeUndefined();
  });

  it('Vex, Vexi, la voz y el panel principal: dueño o administrador, antes de proponer', async () => {
    store['GET store/settings'] = { vex: { enabled: false } };
    const args = { ajuste: 'vex', operacion: 'editar', datos: { enabled: true } };
    expect(await preview('ia', args, { is_owner: false, roles: ['manager'] })).toMatchObject({
      status: 'error', message: expect.stringContaining('dueño o un administrador'),
    });
    expect(await preview('ia', args, { is_owner: false, roles: ['admin'] })).toMatchObject({ status: 'ok' });
  });

  it('muchos permisos se nombran con una sola lectura de la lista', async () => {
    store['GET store/roles/:id'] = { id: 3, name: 'cajero', is_system_role: false };
    store['GET store/roles/permissions/available'] = Array.from({ length: 40 }, (_, index) => ({
      id: index + 1, name: `permiso:${index + 1}`,
    }));
    const permission_ids = Array.from({ length: 40 }, (_, index) => index + 1);
    expect(
      await preview('equipo', { ajuste: 'roles', operacion: 'agregar_permisos', id: 3, datos: { permission_ids } }),
    ).toMatchObject({ status: 'ok' });
    expect(reads.filter((route) => route === 'GET store/roles/permissions/available')).toHaveLength(1);
  });

  it('busca también donde la ruta no sabe buscar, sin importar las tildes', async () => {
    store['GET store/roles/permissions/available'] = [
      { id: 1, name: 'a', description: 'Ver nómina' }, { id: 2, name: 'b', description: 'Ver caja' },
    ];
    const { actual } = await read('equipo', { ajuste: 'permisos', buscar: 'NOMINA' });
    expect(actual.map(({ id }: { id: number }) => id)).toEqual([1]);
  });
});

describe('las rutas del panel, a nombre de la persona', () => {
  class CambioDto {
    @IsString() @MaxLength(5) name!: string;
    @IsOptional() @IsInt() @Type(() => Number) orden?: number;
  }
  const allowed = { value: true };
  @Injectable()
  class Guardia {
    canActivate(context: { switchToHttp(): { getRequest(): { user: { id: number } } } }) {
      if (context.switchToHttp().getRequest().user.id !== 11) throw new ForbiddenException();
      return allowed.value;
    }
  }
  @Controller('store/cosas')
  @UseGuards(Guardia as never)
  class Cosas {
    @Get()
    lista(@Query('page') page?: string) {
      return { success: true, data: [{ at: new Date(0), page }], meta: { total: 9 } };
    }
    @Patch(':id')
    @Permissions('cosas:editar')
    editar(@Param('id', ParseIntPipe) id: number, @Body() dto: CambioDto) {
      return { success: true, data: { id, ...dto } };
    }
    @Delete(':id')
    borrar() {
      return null;
    }
  }
  /** El controlador real devuelve sus errores en vez de lanzarlos. */
  it('un error que el controlador devuelve no se cuenta como hecho', async () => {
    const domain = { id: 4, hostname: 'x.co', is_primary: false, status: 'active', ownership: 'custom_domain' };
    const remove = jest.fn(async () => {
      throw new ConflictException('Cannot delete primary domain');
    });
    const findOne = jest.fn(async () => domain);
    const pass = { instance: { canActivate: () => true } };
    const real = new McpPanelService(
      {
        getControllers: () => [
          {
            instance: new StoreDomainsController({ remove, findOne } as never, new ResponseService()),
            metatype: StoreDomainsController,
            host: {
              injectables: new Map<unknown, unknown>([
                [PermissionsGuard, pass],
                [DomainRegistrationGuard, pass],
                [ParseIntPipe, { instance: new ParseIntPipe() }],
              ]),
              providers: new Map(),
            },
          },
        ],
      } as never,
      new MetadataScanner(),
    );
    await expect(
      as(() => real.call('DELETE store/domains/:id', { params: { id: 4 } })),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Cannot delete primary domain') });

    const service = new McpConfigService(real, {} as never, { emit: jest.fn() } as never);
    const eliminar = () =>
      as(async () =>
        service.registry.get('change_settings_legal')!.handler!(
          { ajuste: 'dominios', operacion: 'eliminar', id: 4 } as never,
          {} as never,
        ),
      );
    const answer = JSON.parse((await eliminar()) as string);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(answer).toEqual({
      error: 'Error al eliminar el dominio: Cannot delete primary domain', error_code: 'NOT_APPLIED',
    });

    findOne.mockRejectedValue(new ConflictException('sin lectura'));
    await expect(as(() => real.read('GET store/domains/:id', { params: { id: 4 } }))).rejects.toThrow('sin lectura');
  });

  const guard = new Guardia();
  const panel = new McpPanelService(
    {
      getControllers: () => [
        {
          instance: new Cosas(),
          metatype: Cosas,
          host: { injectables: new Map<unknown, unknown>([
              [Guardia, { instance: guard }],
              [ParseIntPipe, { instance: new ParseIntPipe() }],
            ]), providers: new Map() },
        },
      ],
    } as never,
    new MetadataScanner(),
  );
  beforeEach(() => (allowed.value = true));

  it('lee como la pantalla: los datos, en JSON, y el total', async () => {
    expect(await as(() => panel.read('GET store/cosas', { query: { page: 2 } }))).toEqual({
      data: [{ at: '1970-01-01T00:00:00.000Z', page: '2' }],
      total: 9,
    });
  });

  it('valida y convierte como la pantalla, y rechaza un dato de más', async () => {
    const edit = (body: object, id: unknown = '4') =>
      as(() => panel.call('PATCH store/cosas/:id', { params: { id: id as string }, body: body as never }));
    expect(await edit({ name: 'Uno', orden: '3' })).toMatchObject({ id: 4, name: 'Uno', orden: 3 });
    await expect(edit({ name: 'Muy largo' })).rejects.toThrow();
    await expect(edit({ name: 'Uno', store_id: 99 })).rejects.toThrow();
    await expect(edit({ name: 'Uno' }, 'x')).rejects.toThrow();
  });

  it('corre los guards reales; sin persona no pasa nada', async () => {
    allowed.value = false;
    await expect(as(() => panel.check('GET store/cosas'))).rejects.toThrow();
    allowed.value = true;
    await expect(as(() => panel.check('GET store/cosas'), { user_id: 12 })).rejects.toThrow();
    await expect(as(() => panel.check('GET store/cosas'), { store_id: undefined })).rejects.toThrow();
  });

  it('dice qué permiso pide y no inventa rutas', () => {
    expect(panel.permissions('PATCH store/cosas/:id')).toEqual(['cosas:editar']);
    expect(panel.has('POST store/cosas')).toBe(false);
  });
});
