/* Import targets no module mounts yet (u3-22). `-spec.ts`: out of the
 * production build and out of jest's test match, like `import-apply.fakes-spec.ts`. */
import * as fs from 'fs';
import * as path from 'path';
import type { OnModuleInit, Type } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { ImportTargetRegistry } from '../registry/import-target-registry';

/** Every `…ImportTargetsRegistrar` of the importer, found by its file. */
export function importTargetRegistrars(): Type<OnModuleInit>[] {
  const root = path.resolve(__dirname, '..');
  const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((file) => /\.ts$/.test(file) && !/spec\.ts$|\.d\.ts$/.test(file));
  return files.flatMap((file) => {
    const full = path.join(root, file);
    const names = [...fs.readFileSync(full, 'utf8').matchAll(/export class (\w+ImportTargetsRegistrar)\b/g)].map((match) => match[1]);
    if (names.length === 0) return [];
    const exported = jest.requireActual<Record<string, Type<OnModuleInit>>>(full);
    return names.map((name) => exported[name]);
  });
}

/** The provider of the application, or the class built with its own providers when no mounted module has it. */
export function provided<T>(app: TestingModule, token: Type<T>, depth = 0): T {
  try {
    return app.get(token, { strict: false });
  } catch {
    const params = (Reflect.getMetadata('design:paramtypes', token) ?? []) as Type<unknown>[];
    if (depth > 6 || typeof token !== 'function' || (token as unknown) === Object) return {} as T;
    return new token(...params.map((param) => provided(app, param, depth + 1)));
  }
}

/**
 * Registers in `registry` the targets of every registrar, also the ones a
 * later delivery mounts. A target already there stays as it is.
 */
export function registerEveryTarget(app: TestingModule, registry: ImportTargetRegistry): ImportTargetRegistry {
  const proxy = {
    register: (handler: Parameters<ImportTargetRegistry['register']>[0]) => {
      if (!registry.has(handler.key)) registry.register(handler);
    },
    get: registry.get.bind(registry),
    has: registry.has.bind(registry),
    require: registry.require.bind(registry),
  };
  for (const registrar of importTargetRegistrars()) {
    const params = (Reflect.getMetadata('design:paramtypes', registrar) ?? []) as Type<unknown>[];
    const args = params.map((param) => ((param as unknown) === ImportTargetRegistry ? proxy : provided(app, param)));
    new registrar(...args).onModuleInit();
  }
  return registry;
}
