import { getMetadataStorage } from 'class-validator';
import { UpdateSettingsDto } from '../../settings/dto/update-settings.dto';
import { isSecretKey } from '../catalog/mcp-output';
import { describeField, fieldNames, requiredFields } from './mcp-config.fields';
import { paramsOf } from './mcp-config.service';
import { nombrar } from './mcp-config.text';
import { realPanel, usedRoutes } from './mcp-config.testing';
import type { McpPanelService } from './mcp-panel.service';
import { SECCIONES } from './sections';

jest.setTimeout(600_000);

const OPERACIONES = SECCIONES.flatMap((seccion) =>
  Object.entries(seccion.ajustes).flatMap(([id, ajuste]) =>
    Object.entries(ajuste.cambios ?? {}).map(([key, operacion]) => ({
      donde: `${seccion.id}.${id}.${key}`,
      ajuste,
      operacion,
    })),
  ),
);

/**
 * La bodega recibe la dirección general, pero su servicio
 * (`locations.service.ts`) solo escribe los que están en la ficha.
 */
const NO_SE_GUARDA: Record<string, string[]> = {
  'inventario.bodegas.editar': [
    'municipality_code', 'type', 'label', 'phone_number', 'customer_id', 'store_id',
    'organization_id', 'user_id', 'is_primary', 'latitude', 'longitude', 'landmark',
    'delivery_instructions', 'status',
  ].map((name) => `address.${name}`),
};

/** De la tienda en línea, `ecommerce.service.ts` solo reemplaza entero el pie. */
const SE_GUARDA_ENTERO: Record<string, string[]> = {
  'comercio.pie_de_pagina.editar': ['ecommerce.footer'],
};

/** Rutas que suman lo que llega a lo guardado, sin borrar el resto del grupo. */
const FUSIONAN = ['PATCH store/ecommerce/rules', 'PATCH store/ecommerce/settings'];

describe('fichas de Configuración contra las rutas del panel', () => {
  let panel: McpPanelService;
  beforeAll(() => {
    panel = realPanel();
  });

  const dtoOf = ({ ruta, seccion }: (typeof OPERACIONES)[number]['operacion']) =>
    seccion ? UpdateSettingsDto : panel.bodyType(ruta);

  it('cada ruta existe', () => {
    expect(usedRoutes().filter((route) => !panel.has(route))).toEqual([]);
  });

  it('cada dato lo recibe su ruta', () => {
    const unknown = OPERACIONES.flatMap(({ donde, operacion }) => {
      const dto = dtoOf(operacion);
      if (operacion.cuerpo || operacion.completa) return [];
      return Object.keys(operacion.datos ?? {})
        .filter((path) => !operacion.en_ruta?.includes(path))
        .filter(
          (path) =>
            !dto ||
            !describeField(
              dto,
              operacion.seccion ? `${operacion.seccion}.${path}` : path,
            ),
        )
        .map((path) => `${donde}: ${path}`);
    });
    expect(unknown).toEqual([]);
  });

  it('lo obligatorio se puede escribir o lo pone Vendix', () => {
    const missing = OPERACIONES.flatMap(({ donde, operacion }) => {
      const dto = dtoOf(operacion);
      if (!dto || operacion.seccion || operacion.cuerpo) return [];
      const given = [
        ...Object.keys(operacion.datos ?? {}).map((path) => path.split('.')[0]),
        ...Object.keys(operacion.fijo ?? {}),
        ...Object.keys(operacion.secreto?.() ?? {}),
      ];
      return requiredFields(dto)
        .filter((name) => !given.includes(name))
        .map((name) => `${donde}: ${name}`);
    });
    expect(missing).toEqual([]);
  });

  /** Lo que se reemplaza entero no puede perder un dato en silencio. */
  it('un cambio completo nombra todo lo que recibe la ruta', () => {
    const lost = OPERACIONES.flatMap(({ donde, operacion }) => {
      const dto = dtoOf(operacion);
      if (!operacion.completo || !dto || donde.startsWith('comercio.')) return [];
      const named = Object.keys(operacion.datos ?? {}).map((path) => path.split('.')[0]);
      return fieldNames(dto)
        .filter((name) => !named.includes(name) && name !== 'store_id')
        .map((name) => `${donde}: ${name}`);
    });
    expect(lost).toEqual([]);
  });

  /** De un grupo solo viaja lo que nombra la ficha: lo demás se borra. */
  it('un grupo que se reemplaza entero nombra todo lo que guarda la ruta', () => {
    const lost = OPERACIONES.flatMap(({ donde, operacion }) => {
      const dto = dtoOf(operacion);
      if (!dto || operacion.seccion) return [];
      const named = Object.keys(operacion.datos ?? {});
      const inside = (group: string) => named.some((path) => path.startsWith(`${group}.`));
      const missing = (group: string): string[] =>
        Object.keys(describeField(dto, group)?.lleva ?? {}).flatMap((name) => {
          const path = `${group}.${name}`;
          if (named.includes(path) || NO_SE_GUARDA[donde]?.includes(path)) return [];
          return inside(path) ? missing(path) : [`${donde}: ${path}`];
        });
      const groups =
        SE_GUARDA_ENTERO[donde] ??
        (operacion.completo
          ? [...new Set(named.map((path) => path.split('.')[0]))]
          : (operacion.grupos ?? []));
      return groups.filter(inside).flatMap(missing);
    });
    expect(lost).toEqual([]);
  });

  it('un grupo que se edita por partes dice que se reemplaza entero', () => {
    const loose = OPERACIONES.flatMap(({ donde, operacion }) =>
      donde.endsWith('.editar') &&
      !operacion.seccion &&
      !operacion.completo &&
      !operacion.cuerpo &&
      !FUSIONAN.includes(operacion.ruta)
        ? Object.keys(operacion.datos ?? {})
            .filter((path) => path.includes('.') && !operacion.grupos?.includes(path.split('.')[0]))
            .map((path) => `${donde}: ${path}`)
        : [],
    );
    expect(loose).toEqual([]);
  });

  it('ningún secreto se lee, se pide ni se cambia', () => {
    const secrets = SECCIONES.flatMap(({ id, ajustes }) =>
      Object.entries(ajustes).flatMap(([name, { ve, cambios }]) =>
        [ve ?? {}, ...Object.values(cambios ?? {}).map(({ datos }) => datos ?? {})]
          .flatMap((campos) => Object.keys(campos))
          .filter((path) => path.split('.').some(isSecretKey))
          .map((path) => `${id}.${name}: ${path}`),
      ),
    );
    expect(secrets).toEqual([]);
  });

  /** La persona aprueba palabras, no valores internos. */
  it('cada opción tiene su nombre en español', () => {
    const raw = OPERACIONES.flatMap(({ donde, operacion }) => {
      const dto = dtoOf(operacion);
      if (!dto || operacion.cuerpo) return [];
      return Object.entries(operacion.datos ?? {}).flatMap(([path]) => {
        const field = describeField(
          dto,
          operacion.seccion ? `${operacion.seccion}.${path}` : path,
        );
        const nested = Object.entries(field?.lleva ?? {}).flatMap(([name, inner]) =>
          (inner.opciones ?? [])
            .filter((value) => typeof value === 'string' && !nombrar(value, name))
            .map((value) => `${String(value)} <- ${donde}.${path}[].${name}`),
        );
        return (field?.opciones ?? [])
          .filter(
            (value) =>
              typeof value === 'string' &&
              !nombrar(value, path),
          )
          .map((value) => `${String(value)} <- ${donde}.${path}`)
          .concat(nested);
      });
    });
    expect([...new Set(raw)]).toEqual([]);
  });

  /** Una fracción sin decirlo convierte «1 %» en 100 %. */
  it('una tarifa de 0 a 1 se escribe en porcentaje', () => {
    const raw = OPERACIONES.flatMap(({ donde, operacion }) => {
      const dto = dtoOf(operacion);
      if (!dto || operacion.seccion) return [];
      return Object.entries(operacion.datos ?? {})
        .filter(([path, campo]) => {
          const rules = getMetadataStorage()
            .getTargetValidationMetadatas(dto, '', false, false)
            .filter(({ propertyName }) => propertyName === path);
          const fraction =
            rules.some(({ name, constraints }) => name === 'max' && constraints?.[0] === 1) &&
            // Un entero de 0 a 1 es una cantidad: cuántos caben en la estación.
            !rules.some(({ name }) => name === 'isInt');
          return fraction !== (typeof campo !== 'string' && campo.porcentaje === true);
        })
        .map(([path]) => `${donde}: ${path}`);
    });
    expect(raw).toEqual([]);
  });

  it('cada dato de una estación se puede cambiar o dice por qué no', () => {
    const { operacion } = OPERACIONES.find(({ donde }) => donde === 'industria.estaciones.editar')!;
    expect(
      fieldNames(dtoOf(operacion)!).filter((name) => !(name in operacion.datos!)).sort(),
      // Están en `en_el_panel`.
    ).toEqual(['booking_offer', 'inherits_type_rules']);
  });

  it('un registro se escoge por un solo dato de la ruta', () => {
    const wrong = OPERACIONES.filter(
      ({ operacion }) =>
        paramsOf(operacion.ruta).filter((name) => !operacion.en_ruta?.includes(name))
          .length > 1,
    ).map(({ donde }) => donde);
    expect(wrong).toEqual([]);
  });
});
