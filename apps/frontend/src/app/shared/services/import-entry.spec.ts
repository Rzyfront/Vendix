import { TestBed } from '@angular/core/testing';

import { IMPORTS_USE, importEntryProviders, launchTargets } from '../testing/import-entry.testing';
import type { ImportTargetKey } from '../constants/imports-contract';
import { injectImportEntry } from './import-entry';
import { ImportLauncher } from './import-launcher.service';

/** §5.5: «Importar» = `store:imports:use` + columna «Cargar» del destino, y el módulo encendido. */
describe('injectImportEntry (u5-08)', () => {
  let restore: () => void = () => undefined;
  afterEach(() => restore());

  function entry(target: ImportTargetKey, permissions: readonly string[], own?: string) {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: importEntryProviders(permissions) });
    return TestBed.runInInjectionContext(() => injectImportEntry(target, own));
  }

  const LOAD: ReadonlyArray<[ImportTargetKey, readonly string[]]> = [
    ['products', ['store:products:create']],
    ['customers', ['store:customers:create']],
    ['inventory_adjustments', ['store:inventory:adjustments:create']],
    ['employees', ['store:payroll:employees:bulk:upload']],
    ['memberships', ['store:memberships:create', 'store:customers:create']],
    ['bank_statement', ['store:accounting:bank_reconciliation:create']],
    ['expenses', ['store:expenses:create']],
    ['serial_numbers', ['store:inventory:serial_numbers:create']],
    ['rooms', ['store:lodging:inventory:write']],
    ['org_inventory_adjustments', ['organization:inventory:adjustments:create']],
    ['crm_segment_members', ['store:crm_segments:manage']],
  ];

  for (const [target, load] of LOAD) {
    it(`${target}: pide usar el importador y cada permiso de cargar`, () => {
      restore = launchTargets([target]);
      expect(entry(target, [IMPORTS_USE, ...load]).visible()).toBeTrue();
      expect(entry(target, load).visible()).withContext('sin usar el importador').toBeFalse();
      for (const missing of load) {
        const rest = load.filter((permission) => permission !== missing);
        expect(entry(target, [IMPORTS_USE, ...rest]).visible()).withContext(`sin ${missing}`).toBeFalse();
      }
    });
  }

  it('POP y Remisiones comparten destino, pero cada lista pide su propio permiso (u5-19)', () => {
    restore = launchTargets(['document_lines']);
    const buy = 'store:orders:purchase_orders:create';
    const dispatch = 'store:dispatch_notes:create';
    expect(entry('document_lines', [IMPORTS_USE, buy], buy).visible()).toBeTrue();
    expect(entry('document_lines', [IMPORTS_USE, dispatch], buy).visible()).toBeFalse();
    expect(entry('document_lines', [IMPORTS_USE, dispatch], dispatch).visible()).toBeTrue();
    expect(entry('document_lines', [IMPORTS_USE, buy], dispatch).visible()).toBeFalse();
  });

  it('en O2 solo Productos, Clientes y Ajustes de inventario lo muestran, aunque la persona pueda con todo', () => {
    const all = [IMPORTS_USE, ...LOAD.flatMap(([, load]) => load)];
    const shown = LOAD.map(([target]) => target).filter((target) => entry(target, all).visible());
    expect(shown).toEqual(['products', 'customers', 'inventory_adjustments']);
  });

  it('abre el importador con el módulo de la lista', () => {
    const customers = entry('customers', []);
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    customers.open();
    expect(open).toHaveBeenCalledOnceWith({ target: 'customers' });
  });
});
