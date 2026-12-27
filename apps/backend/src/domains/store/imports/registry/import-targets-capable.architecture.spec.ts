jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import * as fs from 'fs';
import * as path from 'path';
import type { TestingModule } from '@nestjs/testing';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { registerEveryTarget } from '../apply/import-apply.registrars.fakes-spec';
import { isApplyCapableHandler } from '../apply/import-apply.types';
import type { ImportTargetHandler } from '../contracts/import-target-handler.types';
import { IMPORT_TARGET_KEYS, importTargetEnabled } from '../contracts/imports-contract';
import { hasAdoptionHook } from '../match/import-interrupted';
import { ImportTargetRegistry } from './import-target-registry';

/**
 * u3-22 · ningún destino se queda a medias (odd/tasks/importador-universal.md
 * §3.5, §13.4, §16.1).
 *
 * Como dueño de una tienda que confirma una importación, quiero que todo lo
 * que el Importador ofrece se pueda cargar, y continuar si se corta, para no
 * ver «Este destino todavía no se puede cargar» ni registros repetidos.
 *
 * The REAL `BulkImportModule` graph and every registrar of the importer, also
 * the ones a later delivery mounts; no database is opened.
 */
describe('Import targets · architecture', () => {
  jest.setTimeout(180_000);
  let app: TestingModule;
  let mounted: ImportTargetRegistry;
  let every: ImportTargetRegistry;

  const failing = (handlers: ImportTargetHandler[], ok: (handler: ImportTargetHandler) => boolean) =>
    handlers.filter((handler) => !ok(handler)).map((handler) => handler.key);

  beforeAll(async () => {
    ({ app } = await bulkImportApp());
    mounted = app.get(ImportTargetRegistry, { strict: false });
    every = registerEveryTarget(app, new ImportTargetRegistry());
  });

  afterAll(async () => {
    await app?.close();
  });

  it('every target that is on is mounted in the application and can load', () => {
    const on = IMPORT_TARGET_KEYS.filter(importTargetEnabled);
    expect(on.length).toBeGreaterThan(0);
    expect(on.filter((key) => !isApplyCapableHandler(mounted.get(key)))).toEqual([]);
  });

  it('every registered target can load, mounted already or not', () => {
    expect(mounted.list().length).toBeGreaterThan(0);
    expect(every.list().length).toBeGreaterThan(mounted.list().length);
    expect(failing([...mounted.list(), ...every.list()], isApplyCapableHandler)).toEqual([]);
    for (const key of ['menu_items', 'recipes', 'services', 'service_stations'] as const) expect(every.has(key)).toBe(true);
  });

  it('every best-effort target recognises what an interrupted page created, also the ones still off', () => {
    const bestEffort = every.list().filter((handler) => handler.undo === 'best_effort');
    expect(bestEffort.map((handler) => handler.key)).toEqual(
      expect.arrayContaining(['menu_items', 'recipes', 'services', 'service_stations', 'employees', 'memberships', 'rooms', 'crm_segment_members']),
    );
    expect(failing(bestEffort, hasAdoptionHook)).toEqual([]);
  });

  it('nothing registers a target by the old path', () => {
    const root = path.resolve(__dirname, '../../../..');
    const legacy = ['register', 'F0'].join('');
    const users = (fs.readdirSync(root, { recursive: true }) as string[]).filter(
      (file) => /\.ts$/.test(file) && fs.readFileSync(path.join(root, file), 'utf8').includes(legacy),
    );
    expect(users).toEqual([]);
  });
});
