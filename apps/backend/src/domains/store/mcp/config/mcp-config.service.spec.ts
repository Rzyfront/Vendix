import {
  Body,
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
  let config: McpConfigService;
  let real: McpPanelService;

  beforeAll(() => {
    real = realPanel();
  });
  beforeEach(() => {
    sent = [];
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
        const key = route in store ? route : route.replace('/:id', '');
        const data = store[key];
        return { data: Array.isArray(data) && key !== route ? data[0] : data };
      },
      call: async (route: PanelRoute, call: PanelCall) => {
        sent.push({ route, call });
        return { id: 50 };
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
