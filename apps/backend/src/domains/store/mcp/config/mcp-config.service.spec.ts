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
  ValidationPipe,
} from '@nestjs/common';
import { MetadataScanner } from '@nestjs/core';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, MaxLength } from 'class-validator';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { DomainRegistrationGuard } from '../../../../common/services/rate-limit/domain-registration.guard';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { StoreDomainsController } from '../../domains/domains.controller';
import { StoreLegalDocumentsService } from '../../legal-documents/services/store-legal-documents.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { canonicalMappingKey } from '../../../../common/services/data/default-account-mappings.data';
import { mappingConceptLabel } from '../../accounting/account-mappings/account-mapping.service';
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

/** Quién maneja lo fiscal: la tienda o la empresa. */
const fiscal: { scope: string; getFiscalScope: () => Promise<string> } = {
  scope: 'STORE',
  getFiscalScope: async () => fiscal.scope,
};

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
    fiscal.scope = 'STORE';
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
        addresses: { address_line1: 'Calle 1', city: 'Cali', postal_code: '760001' },
      },
    };
    // Datos de mentira, con las formas y las reglas de las rutas de verdad.
    const panel = {
      permissions: () => [],
      bodyType: (route: PanelRoute) => real.bodyType(route),
      queryFields: (route: PanelRoute) => real.queryFields(route),
      check: async () => undefined,
      read: async (route: PanelRoute, { query }: PanelCall = {}) => {
        reads.push(route);
        const answer = store[route];
        if (typeof answer === 'function') return { data: answer(query) };
        const key = route in store ? route : route.replace('/:id', '');
        const data = store[key];
        return { data: Array.isArray(data) && key !== route ? data[0] : data };
      },
      call: async (route: PanelRoute, call: PanelCall) => {
        sent.push({ route, call });
        return answer_of;
      },
    };
    config = new McpConfigService(panel as never, {} as never, { emit: jest.fn() } as never, fiscal as never);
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
    // Sin el código postal, el documento soporte del proveedor se rechaza.
    expect(sent[0].call.body).toMatchObject({
      address: { address_line1: 'Calle 1', city: 'Bogotá', postal_code: '760001' },
    });
  });

  it('el código postal del proveedor se lee y se cambia', async () => {
    const { actual } = await read('inventario', { ajuste: 'proveedores', id: 9 });
    expect(actual.address).toMatchObject({ postal_code: '760001' });
    expect(
      await preview('inventario', {
        ajuste: 'proveedores', operacion: 'editar', id: 9, datos: { address: { postal_code: '110111' } },
      }),
    ).toMatchObject({ status: 'ok', changes: [{ label: 'Código postal', from: '760001', to: '110111' }] });
  });

  it('cambiar los adultos de un tipo de habitación no cambia su tope de personas', async () => {
    store['GET store/hospitality/unit-types/:id'] = {
      id: 2, name: 'Doble', max_adults: 2, max_children: 2, max_occupancy: 3,
    };
    const editar = (datos: object) =>
      apply('industria', { ajuste: 'tipos_habitacion', operacion: 'editar', id: 2, datos });
    expect(
      await preview('industria', {
        ajuste: 'tipos_habitacion', operacion: 'editar', id: 2, datos: { max_adults: 3 },
      }),
    ).toMatchObject({ status: 'ok', message: 'El máximo de personas sigue en 3.' });
    await editar({ max_adults: 3 });
    await editar({ max_adults: 3, max_occupancy: 4 });
    await editar({ name: 'Doble estándar' });
    expect(sent.map(({ call }) => call.body)).toEqual([
      { max_adults: 3, max_children: 2, max_occupancy: 3 },
      { max_adults: 3, max_children: 2, max_occupancy: 4 },
      { name: 'Doble estándar' },
    ]);
  });

  it.each([
    ['facturacion', { ajuste: 'datos_fiscales', operacion: 'editar', datos: { ciiu: '5611' } }],
    ['facturacion', { ajuste: 'nomina', operacion: 'editar', datos: { withholding_enabled: true } }],
    ['facturacion', { ajuste: 'impuestos', operacion: 'crear', datos: { name: 'IVA', tax_type: 'iva', rate: 5 } }],
    ['facturacion', { ajuste: 'impuestos', operacion: 'editar', id: 1, datos: { rate: 5 } }],
    ['facturacion', { ajuste: 'impuestos', operacion: 'eliminar', id: 1 }],
    ['facturacion', { ajuste: 'conexion_dian', operacion: 'predeterminar', id: 1 }],
    ['facturacion', { ajuste: 'conexion_dian', operacion: 'probar', id: 1 }],
    ['facturacion', { ajuste: 'conexion_dian', operacion: 'pasar_a_produccion', id: 1 }],
    ['facturacion', { ajuste: 'numeraciones', operacion: 'crear', datos: { document_type: 'credit_note' } }],
    ['facturacion', { ajuste: 'numeraciones', operacion: 'editar', id: 1, datos: { range_to: 900 } }],
    ['facturacion', { ajuste: 'numeraciones', operacion: 'archivar', id: 1 }],
    ['facturacion', { ajuste: 'exogena', operacion: 'agregar_formato', id: 2025, datos: { format_code: '1003' } }],
    ['datos', { ajuste: 'impuestos_eliminados', operacion: 'recuperar', id: 1 }],
  ])('si la empresa maneja lo fiscal, no se propone: %s %j', async (seccion, args) => {
    fiscal.scope = 'ORGANIZATION';
    expect(await preview(seccion, args)).toMatchObject({
      status: 'error', message: expect.stringContaining('lo maneja tu empresa para todas las tiendas'),
    });
  });

  it('la conexión con la DIAN de la empresa no se pasa a producción desde una tienda', async () => {
    const pasar = () =>
      preview('facturacion', { ajuste: 'conexion_dian', operacion: 'pasar_a_produccion', id: 1 });
    store['GET store/invoicing/dian-config/:id'] = { id: 1, name: 'DIAN', store_id: null };
    expect(await pasar()).toMatchObject({
      status: 'error', message: expect.stringContaining('es de tu empresa'),
    });
    store['GET store/invoicing/dian-config/:id'] = { id: 1, name: 'DIAN', store_id: 7 };
    expect(await pasar()).toMatchObject({ status: 'ok' });
  });

  it('enviar los pedidos solos a cocina dice que mesas y QR van aparte', async () => {
    const cambiar = async (enabled: boolean, restaurant: object, otros: object = {}) => {
      store['GET store/settings'] = { restaurant };
      return preview('industria', {
        ajuste: 'cocina', operacion: 'editar', datos: { 'kitchen_auto_fire.enabled': enabled, ...otros },
      });
    };
    const apagado = { kitchen_auto_fire: { enabled: false } };
    expect(await cambiar(true, apagado)).toMatchObject({
      status: 'ok', message: expect.stringMatching(/no toca los de las mesas ni los del QR.*alguien los sigue/),
    });
    const mesas = (await cambiar(true, apagado, { tables_auto_fire_on_add: true })).message;
    expect(mesas).toContain('no toca los del QR');
    expect(
      (await cambiar(true, { ...apagado, tables_auto_fire_on_add: true, qr_auto_fire: true })).message,
    ).toBeUndefined();
    expect(
      await cambiar(false, { kitchen_auto_fire: { enabled: true }, tables_auto_fire_on_add: true }),
    ).toMatchObject({ status: 'ok', message: expect.stringMatching(/no toca los de las mesas: mantienen/) });
  });

  it('una tarifa con unidades y que «no es paquete» no se propone', async () => {
    const crear = (datos: object) =>
      preview('ventas', { ajuste: 'tarifas', operacion: 'crear', datos: { name: 'Caja', ...datos } });
    expect(await crear({ is_package_unit: false, units_per_package: 6 })).toMatchObject({
      status: 'error', message: expect.stringContaining('la tarifa es un paquete'),
    });
    expect(await crear({ is_package_unit: true, units_per_package: 6 })).toMatchObject({ status: 'ok' });
  });

  describe('una tarifa cobra con un solo dato', () => {
    const editar = (datos: object) =>
      preview('ventas', { ajuste: 'tarifas', operacion: 'editar', id: 1, datos });
    beforeEach(() => {
      store['GET store/price-tiers/:id'] = {
        id: 1, name: 'Mayorista', adjustment_type: 'fixed_price', adjustment_value: '5000',
        discount_percentage: '0', is_default: false,
      };
    });

    it('un descuento en una tarifa de precio fijo no se propone', async () => {
      expect(await editar({ discount_percentage: 10 })).toMatchObject({
        status: 'error', message: expect.stringContaining('es de precio fijo y el descuento'),
      });
      expect(
        await preview('ventas', {
          ajuste: 'tarifas', operacion: 'crear',
          datos: { name: 'X', adjustment_type: 'percent_surcharge', adjustment_value: 5, discount_percentage: 10 },
        }),
      ).toMatchObject({ status: 'error' });
    });

    it('un valor de ajuste en una tarifa por descuento tampoco', async () => {
      store['GET store/price-tiers/:id'] = { id: 1, name: 'Mayorista', adjustment_type: 'percent_discount' };
      expect(await editar({ adjustment_value: 10 })).toMatchObject({
        status: 'error', message: expect.stringContaining('`discount_percentage`'),
      });
      expect(await editar({ discount_percentage: 10 })).toMatchObject({ status: 'ok' });
    });

    it('al cambiar de tipo dice qué se borra y qué queda', async () => {
      expect(await editar({ adjustment_type: 'percent_discount', discount_percentage: 10 })).toMatchObject({
        status: 'ok', message: 'Se borra el valor del ajuste que había: 5.000.',
      });
      expect(await editar({ adjustment_type: 'percent_discount' })).toMatchObject({
        status: 'ok', message: expect.stringContaining('El descuento queda en 0 %.'),
      });
      expect(await editar({ adjustment_type: 'fixed_amount_discount' })).toMatchObject({
        status: 'ok', message: 'El valor del ajuste sigue en 5.000.',
      });
    });

    it('la predeterminada no se elimina', async () => {
      const eliminar = () => preview('ventas', { ajuste: 'tarifas', operacion: 'eliminar', id: 1 });
      expect(await eliminar()).toMatchObject({ status: 'ok', message: expect.stringContaining('no se borra') });
      store['GET store/price-tiers/:id'] = { id: 1, name: 'General', is_default: true };
      expect(await eliminar()).toMatchObject({
        status: 'error', message: expect.stringContaining('Deja otra como predeterminada'),
      });
    });
  });

  describe('dominios: qué dirección deja de abrir', () => {
    const proponer = (operacion: string) =>
      preview('legal', { ajuste: 'dominios', operacion, id: 2 });
    let query: unknown;
    const dominio = (datos: object, otros: string[] = ['mi-tienda.vendix.online']) => {
      store['GET store/domains/:id'] = {
        id: 2, hostname: 'mitienda.com', app_type: 'STORE_ECOMMERCE', ownership: 'custom_domain', ...datos,
      };
      store['GET store/domains'] = (asked: unknown) => {
        query = asked;
        return [{ id: 2, hostname: 'mitienda.com' }, ...otros.map((hostname, index) => ({ id: 10 + index, hostname }))];
      };
    };

    it('dejar uno como principal apaga el anterior', async () => {
      dominio({ status: 'active' });
      expect(await proponer('dejar_principal')).toMatchObject({
        status: 'ok',
        message: expect.stringContaining('mi-tienda.vendix.online: esa dirección dejará de funcionar'),
      });
      expect(query).toMatchObject({ app_type: 'STORE_ECOMMERCE', status: 'active' });
      dominio({ status: 'active' }, []);
      expect(await proponer('dejar_principal')).toMatchObject({
        message: 'Los enlaces de la tienda usarán esta dirección.',
      });
    });

    it('una app sigue abriendo en todas sus direcciones', async () => {
      dominio({ status: 'active', app_type: 'STORE_BOOKING' });
      expect(await proponer('dejar_principal')).toMatchObject({
        message: 'Los enlaces de la tienda usarán esta dirección.',
      });
    });

    it('conectar un subdominio propio apaga el anterior; un dominio propio, no', async () => {
      dominio({ status: 'propagating', ownership: 'custom_subdomain' });
      expect(await proponer('conectar')).toMatchObject({
        message: expect.stringContaining('esa dirección dejará de funcionar'),
      });
      dominio({ status: 'propagating' });
      expect(await proponer('conectar')).toMatchObject({
        message: 'La tienda sigue abriendo también en mi-tienda.vendix.online, hasta que dejes este como principal.',
      });
    });

    it('agregar uno exige decir de quién es: sin eso quedaría activo sin verificar', async () => {
      const agregar = (datos: object) => ({
        ajuste: 'dominios', operacion: 'agregar',
        datos: { hostname: 'mitienda.com', app_type: 'STORE_ECOMMERCE', ...datos },
      });
      expect(await preview('legal', agregar({}))).toMatchObject({
        status: 'error', message: expect.stringContaining('De quién es'),
      });
      expect(await preview('legal', agregar({ ownership: 'vendix_core' }))).toMatchObject({ status: 'error' });
      await apply('legal', agregar({ ownership: 'custom_domain' }));
      expect(sent[0].call.body).toMatchObject({ hostname: 'mitienda.com', ownership: 'custom_domain' });
    });
  });

  it('el valor que se le paga al conductor no se propone sin la forma de pago', async () => {
    store['GET store/vehicles/:id'] = { id: 1, plate: 'ABC123', settlement_type: 'none' };
    store['GET store/users/management'] = [{ id: 5, first_name: 'Ana', last_name: 'Ruiz' }];
    const editar = (datos: object) =>
      preview('industria', { ajuste: 'vehiculos', operacion: 'editar', id: 1, datos });
    const falta = { status: 'error', message: expect.stringContaining('Falta cómo se le paga') };
    expect(await editar({ settlement_rate: 8000 })).toMatchObject(falta);
    expect(
      await preview('industria', {
        ajuste: 'vehiculos', operacion: 'crear',
        datos: { plate: 'XYZ987', type: 'motorcycle', brand: 'AKT', model_name: 'NKD', capacity_kg: 50, primary_driver_id: 5, settlement_rate: 8000 },
      }),
    ).toMatchObject(falta);
    expect(await editar({ settlement_rate: 8000, settlement_type: 'per_delivery' })).toMatchObject({ status: 'ok' });
  });

  it('un rol de la empresa no se cambia desde la tienda, ni se elimina uno con personas', async () => {
    store['GET store/roles/:id'] = { id: 8, name: 'supervisor', is_system_role: false, scope: 'organization' };
    expect(
      await preview('equipo', { ajuste: 'roles', operacion: 'editar', id: 8, datos: { description: 'x' } }),
    ).toMatchObject({ status: 'error', message: expect.stringContaining('Es un rol de tu empresa') });
    const eliminar = () => preview('equipo', { ajuste: 'roles', operacion: 'eliminar', id: 3 });
    store['GET store/roles/:id'] = { id: 3, name: 'cajero', scope: 'store', _count: { user_roles: 2 } };
    expect(await eliminar()).toMatchObject({
      status: 'error', message: expect.stringContaining('Hay personas con ese rol'),
    });
    store['GET store/roles/:id'] = { id: 3, name: 'cajero', scope: 'store', _count: { user_roles: 0 } };
    expect(await eliminar()).toMatchObject({ status: 'ok' });
  });

  it('un plan de membresía: pregunta por el impuesto y no dice que eliminó lo que desactivó', async () => {
    store['GET store/memberships/plans/:id'] = { id: 1, name: 'Mes', tax_category_id: 4, tax_is_inclusive: true };
    store['GET store/taxes'] = [{ id: 4, name: 'INC' }, { id: 6, name: 'IVA' }];
    const editar = (datos: object) =>
      preview('industria', { ajuste: 'planes_gimnasio', operacion: 'editar', id: 1, datos });
    expect(await editar({ tax_category_id: 6 })).toMatchObject({
      status: 'error', message: expect.stringContaining('`tax_is_inclusive`'),
    });
    expect(await editar({ tax_category_id: 6, tax_is_inclusive: false })).toMatchObject({ status: 'ok' });
    expect(await editar({ tax_category_id: null })).toMatchObject({ status: 'ok' });
    answer_of = { deleted: false, deactivated: true };
    expect(
      await apply('industria', { ajuste: 'planes_gimnasio', operacion: 'eliminar', id: 1 }),
    ).toEqual({ resumen: expect.stringContaining('quedó desactivado') });
  });

  it('las reservas de más se rechazan antes de aprobar si falta su permiso', async () => {
    store['GET store/settings'] = { hospitality: { default_overbooking_allowance: 2 } };
    store['GET store/hospitality/unit-types/:id'] = { id: 2, name: 'Doble', overbooking_allowance: 2 };
    const sin = { is_owner: false };
    const casos = [
      { ajuste: 'hoteleria', operacion: 'editar', datos: { default_overbooking_allowance: 3 } },
      { ajuste: 'tipos_habitacion', operacion: 'editar', id: 2, datos: { overbooking_allowance: 3 } },
      {
        ajuste: 'tipos_habitacion', operacion: 'crear',
        datos: { name: 'Suite', code: 'SU', base_price: 100, max_adults: 2, overbooking_allowance: 3 },
      },
    ];
    for (const caso of casos) {
      expect(await preview('industria', caso, sin)).toMatchObject({
        status: 'error', message: expect.stringContaining('permiso de tarifas'),
      });
      expect(await preview('industria', caso)).toMatchObject({ status: 'ok' });
    }
    expect(
      await preview('industria', {
        ajuste: 'hoteleria', operacion: 'editar', datos: { check_in_time: '14:00', default_overbooking_allowance: 2 },
      }, sin),
    ).toMatchObject({ status: 'ok' });
  });

  it('el tipo de horario no se escoge: sale de las horas', async () => {
    expect(
      await preview('negocio', {
        ajuste: 'horario_ventas', operacion: 'editar', datos: { schedule_mode: 'continuous' },
      }),
    ).toMatchObject({ status: 'error' });
  });

  it('aplicar a las compras abiertas es una acción y no un ajuste', async () => {
    store['GET store/purchase-due-rule'] = { rule: 'days', days: 30, open_purchases: 4 };
    const editar = (apply_to_open: boolean) =>
      preview('inventario', {
        ajuste: 'vencimiento_compras', operacion: 'editar', datos: { rule: 'days', days: 45, apply_to_open },
      });
    const proposal = await editar(true);
    expect(proposal).toMatchObject({ status: 'ok', message: expect.stringMatching(/una sola vez.*Hoy hay 4/) });
    expect(config.summary(proposal as never)).not.toContain('sin configurar');
    expect(await editar(false)).toMatchObject({ message: expect.stringContaining('como están') });
  });

  it('escoger un equipo de respaldo dice cuál deja de serlo', async () => {
    store['GET store/vendix-print/agents'] = [
      { id: 1, name: 'Caja', is_backup: false }, { id: 2, name: 'Cocina', is_backup: true },
    ];
    const editar = (id: number, datos: object) =>
      preview('plantillas', { ajuste: 'equipos_impresion', operacion: 'editar', id, datos });
    expect(await editar(1, { is_backup: true })).toMatchObject({
      status: 'ok', message: 'Deja de ser de respaldo: Cocina.',
    });
    expect((await editar(1, { name: 'Caja 1' })).message).toBeUndefined();
  });

  it('cambiar cómo se cobra el anticipo de una estación dice qué se borra', async () => {
    const editar = (datos: object) =>
      preview('industria', { ajuste: 'estaciones', operacion: 'editar', id: 1, datos });
    store['GET store/service-stations/:id'] = {
      id: 1, name: 'Cancha', deposit_policy: 'required', deposit_amount_mode: 'fixed', deposit_amount: '50000',
    };
    expect(await editar({ deposit_amount_mode: 'percent', deposit_percent: 20 })).toMatchObject({
      status: 'ok', message: 'Se borra lo que había en Valor del anticipo: 50.000.',
    });
    store['GET store/service-stations/:id'] = {
      id: 1, name: 'Cancha', deposit_policy: 'required', deposit_amount_mode: 'percent', deposit_percent: '20',
    };
    expect(await editar({ deposit_amount_mode: 'fixed', deposit_amount: 50000 })).toMatchObject({
      status: 'ok', message: 'Se borra lo que había en Anticipo (%): 20.',
    });
    expect((await editar({ name: 'Cancha 1' })).message).toBeUndefined();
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

    describe('un concepto que sigue la tabla oficial', () => {
      const concepto = {
        id: 1, code: 'T', name: 'Transporte', rate: '0.040000', min_uvt_threshold: '4',
        applies_to: 'service', supplier_type_filter: 'any', withholding_type: 'retefuente',
        official: { name: 'Oficial', rate: 0.025, min_uvt_threshold: 27 } as object | null,
      };
      beforeEach(() => {
        store['GET store/withholding-tax/concepts'] = [concepto];
      });

      it('la lectura trae la tarifa y la base que rigen', async () => {
        const { actual, nota } = await read('facturacion', { ajuste: 'retenciones' });
        expect(actual[0].official).toEqual({ rate: 2.5, min_uvt_threshold: 27 });
        expect(nota).toContain('tabla oficial');
      });

      it.each([
        { rate: 4 }, { rate: 3 }, { min_uvt_threshold: 10 }, { applies_to: 'purchase' },
        { supplier_type_filter: 'persona_natural' }, { withholding_type: 'reteica' },
        { name: 'Otro', rate: 4 },
      ])('no propone %j: lo fija la tabla', async (datos) => {
        expect(await preview('facturacion', { ...editar(0), datos })).toMatchObject({
          status: 'error', message: expect.stringContaining('sigue la tabla oficial'),
        });
      });

      it('su nombre sí se cambia, y no la suelta', async () => {
        const args = { ...editar(0), datos: { name: 'Fletes' } };
        expect(await preview('facturacion', args)).toMatchObject({ status: 'ok' });
        await apply('facturacion', args);
        // La ruta la suelta si lo propio viaja distinto de como está guardado.
        const body = sent[0].call.body as Record<string, unknown>;
        expect(body).toMatchObject({ name: 'Fletes', supplier_type_filter: 'any', withholding_type: 'retefuente' });
        expect(body.rate).toBeUndefined();
        expect(Number(body.min_uvt_threshold)).toBe(4);
      });

      it('si empezó a seguirla después de proponer, no se aplica', async () => {
        store['GET store/withholding-tax/concepts'] = [{ ...concepto, official: null }];
        expect(await preview('facturacion', editar(3))).toMatchObject({ status: 'ok' });
        store['GET store/withholding-tax/concepts'] = [concepto];
        await expect(apply('facturacion', editar(3))).rejects.toThrow('sigue la tabla oficial');
        expect(sent).toHaveLength(0);
      });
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

  describe('cuentas de Transferencia bancaria', () => {
    const cuenta = (id: number, name: string) => ({
      id, name, bank_name: 'Banco', account_number: `00${id}`, can_edit: true, image_url: 'https://firma',
    });
    const metodo = (custom_config: unknown, type = 'bank_transfer') => ({
      id: 8, display_name: 'Transferencia', state: 'enabled', custom_config, system_payment_method: { type },
    });
    const editar = (cuentas: unknown) => ({
      ajuste: 'metodos_pago', operacion: 'editar', id: 8, datos: { cuentas },
    });
    const agregar = (id: number, datos: object = {}) => ({
      ajuste: 'metodos_disponibles', operacion: 'agregar', id, datos,
    });
    const nueva = {
      ajuste: 'cuentas_bancarias', operacion: 'crear',
      datos: { name: 'Nueva', bank_name: 'Banco', account_number: '999' },
    };
    const usar = (custom_config: unknown, type?: string) => {
      store['GET store/payment-methods'] = [metodo(custom_config, type)];
      store['GET store/payment-methods/:methodId'] = metodo(custom_config, type);
    };
    beforeEach(() => {
      store['GET store/payments/bank-accounts'] = [cuenta(1, 'Ahorros'), cuenta(2, 'Corriente')];
      store['GET store/payment-methods/available'] = [
        { id: 3, display_name: 'Transferencia', type: 'bank_transfer', requires_config: true },
        { id: 4, display_name: 'Datáfono', type: 'voucher', requires_config: true },
        { id: 5, display_name: 'Wompi', type: 'wompi', requires_config: true, is_gateway: true },
      ];
      usar({ accounts: [{ id: 1, bank_name: 'Banco', account_number: '001' }] });
    });

    it('se agrega con sus cuentas, como las guarda el panel', async () => {
      const args = agregar(3, { cuentas: [2, 1] });
      expect(await preview('pagos', args)).toMatchObject({
        status: 'ok', changes: [{ to: 'Banco Corriente, Banco Ahorros' }],
      });
      await apply('pagos', args);
      expect(sent[0].call.body).toEqual({
        custom_config: {
          accounts: [
            { id: 2, name: 'Corriente', bank_name: 'Banco', account_number: '002' },
            { id: 1, name: 'Ahorros', bank_name: 'Banco', account_number: '001' },
          ],
        },
      });
    });

    it.each([
      ['sin cuentas', 3, {}, /Falta en qué cuentas/],
      ['una lista vacía', 3, { cuentas: [] }, /al menos una cuenta/],
      ['una cuenta que no existe', 3, { cuentas: [77] }, /No existe esa cuenta/],
      ['un método que pide otros datos', 4, {}, /pide datos propios/],
      ['una pasarela', 5, {}, /Conectores/],
      ['cuentas en otro método', 4, { cuentas: [1] }, /pide datos propios/],
    ])('antes de proponer dice qué falta: %s', async (_label, id, datos, message) => {
      expect(await preview('pagos', agregar(id, datos))).toMatchObject({
        status: 'error', message: expect.stringMatching(message),
      });
    });

    it('al editar muestra las de antes y las de después', async () => {
      expect((await read('pagos', { ajuste: 'metodos_pago', id: 8 })).actual.cuentas).toEqual([1]);
      expect(await preview('pagos', editar([1, 2]))).toMatchObject({
        status: 'ok', changes: [{ from: 'Banco Ahorros', to: 'Banco Ahorros, Banco Corriente' }],
      });
      expect(await preview('pagos', editar([1]))).toMatchObject({ message: expect.stringContaining('Ya está así') });
    });

    it('cambiar solo el nombre no toca las cuentas', async () => {
      await apply('pagos', { ...editar(undefined), datos: { display_name: 'Otra' } });
      expect(sent[0].call.body).toEqual({ display_name: 'Otra' });
    });

    it('no pierde una cuenta escrita a mano ni pone cuentas en Efectivo', async () => {
      usar({ accounts: [{ legacy: true, bank_name: 'Viejo', account_number: '5' }] });
      expect(await preview('pagos', editar([1]))).toMatchObject({ message: expect.stringContaining('se perdería') });
      usar(null, 'cash');
      expect(await preview('pagos', editar([1]))).toMatchObject({ message: expect.stringContaining('Solo Transferencia') });
    });

    it.each([
      ['con cuentas ya escogidas', { accounts: [{ id: 1 }] }, /no la ven todavía.*`cuentas`/],
      ['sin cuentas escogidas', null, /podrán pagar a esta cuenta/],
    ])('una cuenta nueva dice si el cliente la verá: %s', async (_label, custom_config, message) => {
      usar(custom_config);
      expect(await preview('pagos', nueva)).toMatchObject({ status: 'ok', message: expect.stringMatching(message) });
    });

    it('sin el método activo tampoco la ven, y un número repetido no se propone', async () => {
      store['GET store/payment-methods'] = [];
      expect(await preview('pagos', nueva)).toMatchObject({ message: expect.stringContaining('todavía no la ven') });
      expect(
        await preview('pagos', { ...nueva, datos: { ...nueva.datos, account_number: '001' } }),
      ).toMatchObject({ status: 'error', message: expect.stringContaining('Ya hay una cuenta') });
    });
  });

  it('una cuenta que vuelve no trae la llave, el código ni la imagen de antes', async () => {
    store['GET store/payments/bank-accounts'] = [];
    store['GET store/payment-methods'] = [];
    const datos = { name: 'Nueva', bank_name: 'Banco', account_number: '999' };
    const args = { ajuste: 'cuentas_bancarias', operacion: 'crear', datos };
    expect(await preview('pagos', args)).toMatchObject({
      status: 'ok', message: expect.stringContaining('Si la habías quitado, vuelve con estos datos'),
    });
    await apply('pagos', args);
    await apply('pagos', { ...args, datos: { ...datos, bre_b_key: '@nueva' } });
    const limpia = { bank_code: null, bre_b_key: null, image_s3_key: null };
    expect(sent[0].call.body).toEqual({ ...limpia, ...datos });
    expect(sent[1].call.body).toEqual({ ...limpia, ...datos, bre_b_key: '@nueva' });
    // La validación de la ruta recibe los vacíos y no los convierte en texto.
    const pipe = new ValidationPipe({
      transform: true, whitelist: true, forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true },
    });
    const metatype = real.bodyType('POST store/payments/bank-accounts') as never;
    expect(await pipe.transform(sent[0].call.body, { type: 'body', metatype })).toMatchObject(limpia);
  });

  describe('crear un impuesto con un nombre que ya existe', () => {
    const crear = {
      ajuste: 'impuestos', operacion: 'crear',
      datos: { name: 'IVA', tax_type: 'iva', rate: 5 },
    };
    /** La ruta busca por parte del nombre, sin mirar mayúsculas. */
    const hay = (active: unknown, inactive: unknown = []) => {
      store['GET store/taxes'] = (query: { status: string }) =>
        query.status === 'inactive' ? inactive : active;
    };
    const iva = { id: 4, name: 'IVA', tax_rates: [{ rate: '0.19' }] };

    it('manda a editar el que está, con su tarifa de hoy', async () => {
      hay([{ id: 3, name: 'IVA 5' }, iva]);
      expect(await preview('facturacion', crear)).toMatchObject({
        status: 'error', message: expect.stringMatching(/Ya existe.*número 4, hoy al 19 %.*`editar`/),
      });
    });

    it('manda a recuperar el de la papelera', async () => {
      hay([], [iva]);
      expect(await preview('facturacion', crear)).toMatchObject({
        status: 'error', message: expect.stringMatching(/papelera.*`impuestos_eliminados`/),
      });
    });

    it('si apareció después de proponer, no se aplica', async () => {
      hay([{ id: 3, name: 'iva' }]);
      expect(await preview('facturacion', crear)).toMatchObject({ status: 'ok' });
      hay([iva]);
      await apply('facturacion', crear).catch(() => undefined);
      expect(sent).toEqual([]);
    });

    it('sin poder ver los impuestos no se propone', async () => {
      hay(undefined);
      expect(await preview('facturacion', crear)).toMatchObject({
        status: 'error', message: expect.stringContaining('No se pudo revisar'),
      });
    });
  });

  it('dice lo que cambia más allá de la pantalla', async () => {
    store['GET store/withholding-tax/uvt-values'] = [{ year: 2026, value_cop: 52000 }];
    store['GET store/users/management/:id'] = { id: 5, first_name: 'Ana' };
    store['GET store/payment-center/assistant/settings'] = { destination_bank_account_ids: [] };
    store['GET store/payments/bank-accounts'] = [{ id: 1, bank_name: 'Banco', name: 'Ahorros' }];
    store['GET store/shipping-methods/:methodId'] = { id: 1, name: 'Domicilio' };
    store['GET store/shipping-methods/available'] = [{ id: 2, name: 'Mensajero' }];
    const casos: [string, object, RegExp][] = [
      ['facturacion', { ajuste: 'uvt', operacion: 'crear', datos: { year: 2026, value_cop: 53000 } }, /hoy para 2026: \$52\.000/],
      ['equipo', { ajuste: 'usuarios', operacion: 'desactivar', id: 5 }, /otras tiendas/],
      ['negocio', { ajuste: 'marca', operacion: 'editar', datos: { name: 'Otra' } }, /nombre de la tienda/],
      ['pagos', { ajuste: 'validacion', operacion: 'editar', datos: { destination_bank_account_ids: [1] } }, /varias tiendas/],
      ['pagos', { ajuste: 'cuentas_bancarias', operacion: 'cerrar', id: 1 }, /todas las tiendas que la usan/],
      ['comercio', { ajuste: 'metodos_envio', operacion: 'eliminar', id: 1 }, /se eliminan sus tarifas/],
      ['comercio', { ajuste: 'metodos_envio', operacion: 'desactivar', id: 1 }, /se apagan todas sus tarifas/],
      ['comercio', { ajuste: 'metodos_envio', operacion: 'activar', id: 1 }, /no se encienden solas/],
      ['comercio', { ajuste: 'metodos_envio_disponibles', operacion: 'agregar', id: 2 }, /se copian las zonas y tarifas/],
    ];
    for (const [seccion, args, message] of casos) {
      expect(await preview(seccion, args)).toMatchObject({
        status: 'ok', message: expect.stringMatching(message),
      });
    }
    const color = { ajuste: 'marca', operacion: 'editar', datos: { primary_color: '#112233' } };
    expect((await preview('negocio', color)).message).toBeUndefined();
  });

  describe('documentos legales', () => {
    const documento = {
      id: 6, title: 'Términos', document_type: 'TERMS_OF_SERVICE', version: '1.0', content: 'Viejo',
      effective_date: '2026-01-01T00:00:00.000Z', is_active: true,
    };
    const cambio = (operacion: string, datos?: object) => ({ ajuste: 'documentos', operacion, id: 6, datos });
    beforeEach(() => {
      store['GET store/legal-documents'] = [documento];
      store['GET store/legal-documents/:id'] = documento;
    });

    /** Con el servicio de verdad: la ruta acepta más datos de los que guarda. */
    it('todo lo que se ofrece cambiar queda guardado', async () => {
      const valores: Record<string, unknown> = {
        title: 'Nuevo', description: 'Otra', effective_date: '2027-02-01', expiry_date: '2028-02-01',
      };
      const update = jest.fn(async () => documento);
      const service = new StoreLegalDocumentsService(
        { legal_documents: { findFirst: async () => ({ ...documento }), update } } as never,
        { logUpdate: jest.fn() } as never,
        {} as never,
      );
      const ofrecidos = Object.keys(
        SECCIONES.find(({ id }) => id === 'legal')!.ajustes.documentos.cambios!.editar.datos!,
      );
      for (const dato of ofrecidos) {
        update.mockClear();
        expect(valores).toHaveProperty(dato);
        await as(() => service.updateDocument(6, 11, { [dato]: valores[dato] }));
        const { data } = (update.mock.calls as unknown as [{ data: Record<string, unknown> }][])[0][0];
        expect([dato, data[dato]]).toEqual([dato, expect.anything()]);
      }
    });

    it.each([
      ['el texto', 'editar', { content: 'Nuevo' }, /No se puede cambiar por aquí: content.*versión nueva/],
      ['el tipo', 'editar', { document_type: 'PRIVACY_POLICY' }, /No se puede cambiar por aquí/],
      ['la versión', 'editar', { version: '2.0' }, /No se puede cambiar por aquí/],
      ['quitar una fecha', 'editar', { expiry_date: null }, /no se puede dejar vacía/],
      ['eliminar uno publicado', 'eliminar', undefined, /Ocúltalo primero/],
    ])('antes de proponer explica que no se puede: %s', async (_label, operacion, datos, message) => {
      expect(await preview('legal', cambio(operacion, datos))).toMatchObject({
        status: 'error', message: expect.stringMatching(message),
      });
    });

    it('un texto nuevo va como versión nueva, con otro número', async () => {
      const crear = (version: string) => ({
        ajuste: 'documentos', operacion: 'crear',
        datos: {
          document_type: 'TERMS_OF_SERVICE', title: 'Términos', version, content: 'Nuevo', effective_date: '2026-12-01',
        },
      });
      expect(await preview('legal', crear('1.0'))).toMatchObject({
        status: 'error', message: expect.stringContaining('Ya hay una versión 1.0'),
      });
      expect(await preview('legal', crear('2.0'))).toMatchObject({
        status: 'ok', message: expect.stringContaining('Queda publicado'),
      });
    });
  });

  describe('textos largos', () => {
    const parrafo = 'Las devoluciones se reciben dentro de los cinco días siguientes a la compra. ';
    const largo = `${parrafo.repeat(60)}\r\n\r\n• Estado: activo\n${parrafo.repeat(60)}`;
    const correo = {
      id: 4, name: 'Bienvenida', subject: 'Hola', has_design: false, is_active: true,
      body_html: `<img src="https://b.s3.amazonaws.com/organizations/1/a.png?X-Amz-Date=1&X-Amz-Signature=aa">${largo}`,
    };
    const editar = (datos: object) => ({ ajuste: 'plantillas_correo', operacion: 'editar', id: 4, datos });
    beforeEach(() => (store['GET store/email-template-library/:id'] = correo));

    it('conserva los párrafos, y el antes y el después van en renglones aparte', async () => {
      const proposal = await preview('plantillas', editar({ body_html: `Nuevo ${largo}` }));
      const lines = config.summary(proposal as never).split('\n');
      expect(lines).toHaveLength(4);
      expect(lines[1]).toMatch(/^• Contenido \(antes\): <img/);
      expect(lines[2]).toMatch(/^• Contenido \(después\): Nuevo Las devoluciones/);
      expect(lines[2]).toContain('compra.\u2028\u2028• Estado: activo\u2028Las');
      expect(lines[3]).toContain('se muestra como código');
    });

    it('la firma de una imagen cambia en cada lectura y no cambia la propuesta', async () => {
      const args = editar({ body_html: `Nuevo ${largo}` });
      const first = await preview('plantillas', args);
      store['GET store/email-template-library/:id'] = {
        ...correo, body_html: correo.body_html.replace('Signature=aa', 'Signature=bb'),
      };
      expect(await preview('plantillas', args)).toEqual(first);
      expect(JSON.stringify(first)).not.toContain('X-Amz');
    });

    it('el contenido de un correo del diseñador se cambia allá; lo demás, por aquí', async () => {
      store['GET store/email-template-library/:id'] = { ...correo, has_design: true };
      expect(await preview('plantillas', editar({ body_html: 'Nuevo' }))).toMatchObject({
        status: 'error', message: expect.stringContaining('se hizo en el diseñador'),
      });
      expect(await preview('plantillas', editar({ subject: 'Otro' }))).toMatchObject({ status: 'ok' });
    });

    it('la lectura dice cuánto cabe', async () => {
      store['GET store/legal-documents'] = [];
      expect((await read('legal', { ajuste: 'documentos' })).nota).toContain('200.000 caracteres');
      expect((await read('plantillas', { ajuste: 'plantillas_correo', id: 4 })).nota).toContain('200.000 caracteres');
    });
  });

  describe('horario', () => {
    const dia = (extra: object = {}) => ({
      day_of_week: 1, start_time: '08:00', end_time: '18:00', is_active: true,
      blocks: [{ start_time: '08:00', end_time: '18:00' }], ...extra,
    });
    const editar = (item: object) => ({ ajuste: 'horario', operacion: 'editar', datos: { items: [item] } });
    beforeEach(() => (store['GET store/business-hours'] = [dia()]));

    it('«false» en texto dentro de un día no se propone', async () => {
      expect(await preview('negocio', editar(dia({ is_active: 'false' })))).toMatchObject({
        status: 'error', message: 'Horario (`items[0].is_active`) solo recibe true o false.',
      });
      expect(await preview('negocio', editar(dia({ is_active: false })))).toMatchObject({ status: 'ok' });
    });

    it('una hora que no es la de sus `blocks` no se propone: no tendría efecto', async () => {
      expect(await preview('negocio', editar(dia({ start_time: '10:00' })))).toMatchObject({
        status: 'error', message: expect.stringMatching(/El lunes dice dos horarios.*08:00 a 18:00/),
      });
      for (const item of [
        dia({ start_time: '10:00', blocks: [{ start_time: '10:00', end_time: '18:00' }] }),
        dia({ start_time: '10:00', blocks: undefined }),
        dia({ blocks: [{ start_time: '14:00', end_time: '18:00' }, { start_time: '08:00', end_time: '12:00' }] }),
      ]) {
        expect(await preview('negocio', editar(item))).toMatchObject({ status: 'ok' });
      }
    });
  });

  it('la UVT y las cuentas avisan que tocan a las demás tiendas', async () => {
    store['GET store/withholding-tax/uvt-values'] = [{ year: 2026, value_cop: 52000 }];
    store['GET store/accounting/account-mappings'] = [{ mapping_key: 'sales.revenue', account_id: 1 }];
    answer_of = { id: 2, code: '4135', name: 'Ventas' };
    for (const args of [
      { ajuste: 'uvt', operacion: 'crear', datos: { year: 2026, value_cop: 53000 } },
      { ajuste: 'uvt', operacion: 'quitar', id: 2026 },
      { ajuste: 'cuentas_contables', operacion: 'editar', id: 'sales.revenue', datos: { account_id: 2 } },
    ]) {
      const proposal = await preview('facturacion', args);
      expect(proposal).toMatchObject({ status: 'ok', message: expect.stringContaining('todas sus tiendas') });
    }
  });

  describe('la cuenta contable de un movimiento', () => {
    const PRINCIPAL = 'payment.received.accounts_receivable';
    const SIGUE = 'credit_sale.created.accounts_receivable';
    const SOLO = 'payment.received.cash';
    const cambiar = (id: string) => ({
      ajuste: 'cuentas_contables', operacion: 'editar', id, datos: { account_id: 2 },
    });
    beforeEach(() => {
      // Con fila guardada, la ruta devuelve en `description` el nombre de la cuenta.
      const fila = (mapping_key: string) => ({
        mapping_key, account_id: 1, account_code: '110505', description: 'Caja general',
        plan_account_name: 'Caja general',
      });
      store['GET store/accounting/account-mappings'] = [
        fila(PRINCIPAL),
        { ...fila(SIGUE), follows_key: PRINCIPAL, follows_label: mappingConceptLabel(PRINCIPAL) },
        fila(SOLO),
      ];
      store['GET store/accounting/chart-of-accounts'] = [
        { id: 1, code: '110505', name: 'Caja general' }, { id: 2, code: '130505', name: 'Clientes' },
      ];
      answer_of = { id: 2, code: '130505', name: 'Clientes' };
    });

    it('los datos de la prueba son un grupo de verdad', () => {
      expect([PRINCIPAL, SIGUE, SOLO].map(canonicalMappingKey)).toEqual([PRINCIPAL, PRINCIPAL, SOLO]);
    });

    it('si sigue a otro no se propone, y dice cuál cambiar', async () => {
      expect(await preview('facturacion', cambiar(SIGUE))).toMatchObject({
        status: 'error',
        message: expect.stringMatching(
          new RegExp(`Usa la misma cuenta que «${mappingConceptLabel(PRINCIPAL)}».*${PRINCIPAL}`),
        ),
      });
      await expect(apply('facturacion', cambiar(SIGUE))).rejects.toThrow('Usa la misma cuenta que');
      expect(sent.filter(({ route }) => route.startsWith('PUT'))).toEqual([]);
    });

    it('el principal avisa que cambia todo su grupo; uno suelto no', async () => {
      expect(await preview('facturacion', cambiar(PRINCIPAL))).toMatchObject({
        status: 'ok', message: expect.stringContaining('todas las cuentas por cobrar'),
      });
      expect((await preview('facturacion', cambiar(SOLO))).message).not.toContain('no solo la de este movimiento');
    });

    it('la aprobación nombra el movimiento, no la cuenta que tiene hoy', async () => {
      const titulos = await Promise.all(
        [PRINCIPAL, SOLO].map(async (id) => (await preview('facturacion', cambiar(id))).target),
      );
      expect(titulos).toEqual(
        [PRINCIPAL, SOLO].map((id) => `Cambiar la cuenta contable de: ${mappingConceptLabel(id)}`),
      );
      const { actual } = await read('facturacion', { ajuste: 'cuentas_contables' });
      expect(actual[1]).toMatchObject({
        id: SIGUE, movimiento: mappingConceptLabel(SIGUE), account_code: '110505',
        plan_account_name: 'Caja general', follows_key: PRINCIPAL,
      });
      expect(actual[1].description).toBeUndefined();
    });
  });

  it('lo que solo se desactiva o se archiva no dice «eliminar»', async () => {
    store['GET store/service-stations/:id'] = { id: 1, name: 'Silla 1', status: 'active' };
    expect(
      await preview('industria', { ajuste: 'estaciones', operacion: 'desactivar', id: 1 }),
    ).toMatchObject({
      status: 'ok', target: 'Desactivar la estación: Silla 1', message: expect.stringContaining('No se borra'),
    });
    for (const [seccion, ajuste] of [
      ['industria', 'estaciones'], ['inventario', 'bodegas'], ['facturacion', 'numeraciones'],
    ]) {
      expect(await preview(seccion, { ajuste, operacion: 'eliminar', id: 1 })).toMatchObject({
        status: 'error', message: expect.stringMatching(/se puede: .*(desactivar|archivar)/),
      });
    }
  });

  it('la bodega principal no se desactiva; otra queda inactiva y lo avisa', async () => {
    const desactivar = { ajuste: 'bodegas', operacion: 'desactivar', id: 1 };
    const apagar = { ajuste: 'bodegas', operacion: 'editar', id: 1, datos: { is_active: false } };
    const principal = { id: 1, name: 'Norte', is_active: true, is_default: true };
    store['GET store/inventory/locations/:id'] = principal;
    for (const args of [desactivar, apagar]) {
      expect(await preview('inventario', args)).toMatchObject({
        status: 'error', message: expect.stringContaining('Deja antes otra como predeterminada'),
      });
    }
    expect(
      await preview('inventario', { ...apagar, datos: { name: 'Sur' } }),
    ).toMatchObject({ status: 'ok' });
    store['GET store/inventory/locations/:id'] = { ...principal, is_default: false };
    expect(await preview('inventario', desactivar)).toMatchObject({
      status: 'ok', target: 'Desactivar la bodega: Norte', message: expect.stringContaining('Queda inactiva'),
    });
    expect(await preview('inventario', apagar)).toMatchObject({ status: 'ok' });
  });

  describe('una sola serie de notas activa', () => {
    const NOTA = {
      document_type: 'credit_note', resolution_number: 'NC', resolution_date: '2026-01-01', prefix: 'NCB',
      range_from: 1, range_to: 900, valid_from: '2026-01-01', valid_to: '2028-01-01',
    };
    const crear = async (datos: object) =>
      (await preview('facturacion', { ajuste: 'numeraciones', operacion: 'crear', datos: { ...NOTA, ...datos } })).message;
    const editar = async (actual: object, datos: object) => {
      store['GET store/invoicing/resolutions/:id'] = { id: 2, ...NOTA, is_active: false, ...actual };
      return (await preview('facturacion', { ajuste: 'numeraciones', operacion: 'editar', id: 2, datos })).message;
    };
    const APAGA = 'se apagan las demás. Hoy está activa: NCA.';
    beforeEach(() => {
      store['GET store/invoicing/resolutions'] = [
        { id: 1, document_type: 'credit_note', prefix: 'NCA', is_active: true },
        { id: 2, document_type: 'credit_note', prefix: 'NCB', is_active: false },
        { id: 3, document_type: 'debit_note', prefix: 'NDA', is_active: true },
        { id: 4, document_type: 'credit_note', prefix: 'NCZ', is_active: false },
      ];
    });

    it('crearla activa dice cuál se apaga', async () => {
      expect(await crear({})).toContain(APAGA);
      expect(await crear({ is_active: true })).toContain(APAGA);
      expect(await crear({ is_active: false })).not.toContain('se apagan');
    });

    it('activarla o volver nota una activa, también', async () => {
      expect(await editar({}, { is_active: true })).toContain(APAGA);
      expect(
        await editar({ is_active: true, document_type: 'debit_note' }, { document_type: 'credit_note' }),
      ).toContain(APAGA);
    });

    it('lo que no apaga ninguna no lo dice', async () => {
      expect(await editar({}, { range_to: 950 })).not.toContain('se apagan');
      expect(await editar({ is_active: true }, { range_to: 950 })).not.toContain('se apagan');
      expect(
        await editar({ document_type: 'sales_invoice' }, { is_active: true }),
      ).not.toContain('se apagan');
    });

    it('sin otra activa, o sin poder ver la lista, no nombra ninguna', async () => {
      store['GET store/invoicing/resolutions'] = [];
      expect(await crear({})).toMatch(/se apagan las demás\.$/);
    });
  });

  it('quitar un método de pago dice antes que uno ya usado solo se desactiva', async () => {
    store['GET store/payment-methods/:methodId'] = { id: 8, display_name: 'Nequi' };
    expect(
      await preview('pagos', { ajuste: 'metodos_pago', operacion: 'eliminar', id: 8 }),
    ).toMatchObject({ status: 'ok', message: expect.stringMatching(/Si ya se usó en un pago no se puede quitar.*desactívalo/) });
  });

  describe('salario mínimo y auxilio de transporte', () => {
    const cambiar = (datos: object) => ({
      ajuste: 'parametros_nomina', operacion: 'editar', id: 2026, datos,
    });
    beforeEach(() => {
      store['GET store/payroll/rules/:year'] = { minimum_wage: 1_800_000, transport_subsidy: 249_095 };
      store['GET store/payroll/rules/:year/legal-minimums'] = { minimum_wage: 1_750_905, transport_subsidy: 249_095 };
    });

    it.each([
      [{ minimum_wage: 1_423_500 }, /Salario mínimo.*2026.*\$1\.750\.905/],
      [{ transport_subsidy: 200_000 }, /Auxilio de transporte.*2026.*\$249\.095/],
      [{ minimum_wage: '1423500' }, /Salario mínimo/],
      [{ minimum_wage: null }, /Salario mínimo/],
      [{ minimum_wage: 1_900_000, transport_subsidy: 0 }, /Auxilio de transporte/],
    ])('%j es menos que lo legal: no regiría y no se propone', async (datos, message) => {
      expect(await preview('facturacion', cambiar(datos))).toMatchObject({
        status: 'error', message: expect.stringMatching(message),
      });
      await expect(apply('facturacion', cambiar(datos))).rejects.toThrow(message);
      expect(sent).toHaveLength(0);
    });

    it('lo legal o más sí se propone, y otro dato no lo revisa', async () => {
      expect(await preview('facturacion', cambiar({ minimum_wage: 1_750_905 }))).toMatchObject({ status: 'ok' });
      expect(await preview('facturacion', cambiar({ transport_subsidy: 300_000 }))).toMatchObject({ status: 'ok' });
      reads = [];
      expect(await preview('facturacion', cambiar({ monthly_hours: 210 }))).toMatchObject({ status: 'ok' });
      expect(reads).not.toContain('GET store/payroll/rules/:year/legal-minimums');
    });

    it('sin saber el valor legal no se propone', async () => {
      store['GET store/payroll/rules/:year/legal-minimums'] = undefined;
      expect(await preview('facturacion', cambiar({ minimum_wage: 2_000_000 }))).toMatchObject({
        status: 'error', message: expect.stringContaining('No se pudo revisar'),
      });
    });
  });

  it('se escoge qué roles avisan pagos, por su nombre', async () => {
    const editar = (datos: object) => ({ ajuste: 'avisos_de_pago', operacion: 'editar', datos });
    store['GET store/roles'] = [{ id: 1, name: 'waiter' }, { id: 2, name: 'cashier' }, { id: 3, name: 'customer' }];
    store['GET store/settings'] = { reported_payments: { enabled: true } };
    expect((await read('pagos', { ajuste: 'avisos_de_pago' })).actual).toEqual({ enabled: true, roles: ['waiter'] });
    expect(await preview('pagos', editar({ roles: ['waiter', 'cashier'] }))).toMatchObject({
      status: 'ok', changes: [{ label: 'Quién puede avisar', from: 'Mesero', to: 'Mesero, Cajero' }],
    });
    for (const [roles, message] of [
      [[], 'al menos un rol'], [['mesero'], 'No hay un rol'], [['customer'], 'No hay un rol'],
    ] as const) {
      expect(await preview('pagos', editar({ roles }))).toMatchObject({
        status: 'error', message: expect.stringContaining(message),
      });
    }
  });

  it.each([
    ['portada', { 'ecommerce.inicio.titulo': 'Hola' }],
    ['pie_de_pagina', { 'ecommerce.footer.store_info.tagline': 'Hola' }],
  ])('editar %s avisa que enciende la tienda en línea, solo si está apagada', async (ajuste, datos) => {
    const args = { ajuste, operacion: 'editar', datos };
    store['GET store/ecommerce/settings'] = { config: { enabled: false } };
    expect(await preview('comercio', args)).toMatchObject({
      status: 'ok', message: expect.stringContaining('queda encendida'),
    });
    store['GET store/ecommerce/settings'] = { config: { enabled: true } };
    expect((await preview('comercio', args)).message).toBeUndefined();
  });

  it('el logo de los tickets dice de qué tamaño sale hoy y cuáles no se guardaron', async () => {
    store['GET store/print-formats'] = [
      { format_type: 'pos_sale_ticket', name: 'Tiquete de venta', availability: 'editable' },
      { format_type: 'kitchen_ticket', name: 'Comanda', availability: 'editable' },
    ];
    store['GET store/print-formats/:formatType'] = {
      definition: { paper: { format: 'thermal_80' }, logo: { size_mm: 28 } },
    };
    const args = { ajuste: 'logo_impreso', operacion: 'editar', datos: { preset: 'large' } };
    expect(await preview('plantillas', args)).toMatchObject({
      status: 'ok', message: expect.stringMatching(/Hoy: Tiquete de venta \(28 mm\)\.$/),
    });
    answer_of = { updated: [{ name: 'Tiquete de venta' }], skipped: [], failed: [{ name: 'Cierre' }] };
    expect((await apply('plantillas', args)).resumen).toBe(
      'El logo cambió en: Tiquete de venta. No se pudo en: Cierre.',
    );
    answer_of = { updated: [], skipped: [], failed: [{ name: 'Cierre' }] };
    expect(await apply('plantillas', args)).toMatchObject({ error_code: 'NOT_APPLIED' });
  });

  it('una ruta de impresión dice qué impresora reemplaza, y ordenar, el orden de hoy', async () => {
    store['GET store/vendix-print/agents'] = [{ id: 1, printers: [{ id: 2, name: 'Barra' }] }];
    store['GET store/vendix-print/routes'] = [
      { id: 1, format_type: 'bill', cash_register_id: null, kds_id: null, printer: { name: 'Caja' }, copy_printer_ids: [3] },
    ];
    expect(
      await preview('plantillas', {
        ajuste: 'rutas_impresion', operacion: 'crear', datos: { format_type: 'bill', printer_id: 2 },
      }),
    ).toMatchObject({ status: 'ok', message: expect.stringContaining('Hoy sale en Caja y en 1 más.') });

    store['GET store/payment-methods'] = [{ id: 1, display_name: 'Efectivo' }, { id: 2, display_name: 'Datáfono' }];
    expect(
      await preview('pagos', {
        ajuste: 'metodos_pago', operacion: 'ordenar', datos: { methods: [{ id: 2 }, { id: 1 }] },
      }),
    ).toMatchObject({ status: 'ok', message: 'Orden actual: Efectivo, Datáfono.' });
  });

  it('las reglas de una estación: las que siguen su tipo no se proponen, y la retención va completa', async () => {
    const editar = (datos: object) => ({ ajuste: 'estaciones', operacion: 'editar', id: 1, datos });
    store['GET store/service-stations/:id'] = { id: 1, name: 'Cancha', inherits_type_rules: true };
    expect(await preview('industria', editar({ hold_minutes: 30 }))).toMatchObject({
      status: 'error', message: expect.stringContaining('reglas de su tipo'),
    });
    expect(await preview('industria', editar({ name: 'Cancha 1' }))).toMatchObject({ status: 'ok' });
    store['GET store/service-stations/:id'] = { id: 1, name: 'Cancha', cancel_retention_mode: 'all' };
    expect(await preview('industria', editar({ cancel_retention_mode: 'percent' }))).toMatchObject({
      status: 'error', message: expect.stringContaining('Falta cuánto se retiene'),
    });
    expect(
      await preview('industria', editar({ cancel_retention_mode: 'percent', cancel_retention_value: 50 })),
    ).toMatchObject({ status: 'ok', changes: [{ from: 'todo', to: 'un porcentaje' }, { to: '50' }] });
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

    const service = new McpConfigService(real, {} as never, { emit: jest.fn() } as never, fiscal as never);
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
