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
