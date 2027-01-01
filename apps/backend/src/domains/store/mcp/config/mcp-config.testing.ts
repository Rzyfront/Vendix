import 'reflect-metadata';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MetadataScanner } from '@nestjs/core';
import { McpPanelService, type PanelRoute } from './mcp-panel.service';
import { LISTAS } from './mcp-config.refs';
import { SECCIONES } from './sections';

const STORE = join(__dirname, '..', '..');
const BACKEND = join(STORE, '..', '..');

/** Cada ruta que usan las fichas. */
export function usedRoutes(): PanelRoute[] {
  return [
    ...new Set([
      ...Object.values(LISTAS).flatMap((list) => [
        list.lee,
        ...('uno' in list ? [list.uno] : []),
      ]),
      ...SECCIONES.flatMap(({ ajustes }) =>
        Object.values(ajustes).flatMap(({ lee, uno, cambios }) => [
          lee,
          ...(uno ? [uno] : []),
          ...Object.values(cambios ?? {}).flatMap(({ ruta, revisa, completa }) => [
            ruta,
            ...(revisa?.rutas ?? []),
            ...(completa?.rutas ?? []),
          ]),
        ]),
      ),
    ]),
  ];
}

/** Los controladores de verdad, sin levantar la aplicación. */
export function realPanel(): McpPanelService {
  const bases = new Set(
    usedRoutes().flatMap((route) => {
      const parts = route.split(' ')[1].split('/');
      return parts.map((_part, index) => parts.slice(0, index + 1).join('/'));
    }),
  );
  const wrappers = ['domains', 'vendix-whatsapp', 'common']
    .flatMap((folder) =>
      (readdirSync(join(BACKEND, folder), { recursive: true }) as string[])
        .filter((file) => file.endsWith('.controller.ts'))
        .map((file) => join(BACKEND, folder, file)),
    )
    .filter((file) =>
      [...readFileSync(file, 'utf8').matchAll(/@Controller\(\s*['"]([^'"]+)/g)].some(
        ([, base]) => bases.has(base),
      ),
    )
    .flatMap((file) => Object.values(require(file) as Record<string, unknown>))
    .filter(
      (value): value is new () => object =>
        typeof value === 'function' && Reflect.hasMetadata('path', value),
    )
    .map((metatype) => ({
      metatype,
      instance: Object.create(metatype.prototype as object) as object,
      host: { injectables: new Map(), providers: new Map() },
    }));
  return new McpPanelService(
    { getControllers: () => wrappers } as never,
    new MetadataScanner(),
  );
}
