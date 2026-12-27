import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { provideMockStore } from '@ngrx/store/testing';

import { ImportLauncher } from '../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  chooseAction,
  importEntryProviders,
  importNotice,
  launchTargets,
  menuLabels,
  openActionsMenu,
  runningLine,
  settle,
} from '../../../../../../shared/testing/import-entry.testing';
import { initialExpensesState } from '../../state/expenses.state';
import { ExpensesListComponent } from './expenses-list.component';

/**
 * Como administrador de una tienda, en Gastos > Acciones, quiero traer mis
 * gastos de un archivo sin perder «Escanear Factura».
 */
describe('ExpensesListComponent · Importar (u5-19)', () => {
  const TODAY = ['Categorías', 'Escanear Factura', 'Nuevo Gasto'];
  let fixture: ComponentFixture<ExpensesListComponent>;
  let restore: () => void = () => undefined;

  async function render(permissions = [IMPORTS_USE, 'store:expenses:create']): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [ExpensesListComponent],
      providers: [
        ...importEntryProviders(permissions),
        provideMockStore({ initialState: { expenses: initialExpensesState } }),
      ],
    });
    fixture = TestBed.createComponent(ExpensesListComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy el menú queda igual que siempre y no hay aviso', async () => {
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual(TODAY);
    expect(importNotice(root)).toBeNull();
  });

  it('al encenderse, «Importar» va tras «Nuevo Gasto» y sale el aviso', async () => {
    restore = launchTargets(['expenses']);
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([...TODAY, 'Importar']);
    expect(fixture.componentInstance.dropdownActions().at(-1)!.icon).toBe('upload-cloud');
    expect(importNotice(root)).not.toBeNull();
  });

  it('sin poder usar el importador o sin poder crear gastos, no sale', async () => {
    restore = launchTargets(['expenses']);
    for (const permissions of [['store:expenses:create'], [IMPORTS_USE]]) {
      TestBed.resetTestingModule();
      const root = await render(permissions);
      expect(menuLabels(await openActionsMenu(fixture))).withContext(permissions[0]).toEqual(TODAY);
      expect(importNotice(root)).withContext(permissions[0]).toBeNull();
    }
  });

  it('«Importar» abre el importador y las demás acciones hacen lo de siempre', async () => {
    restore = launchTargets(['expenses']);
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    const emitted: string[] = [];
    fixture.componentInstance.scan.subscribe(() => emitted.push('scan'));
    fixture.componentInstance.create.subscribe(() => emitted.push('create'));

    await chooseAction(fixture, 'Importar');
    expect(open).toHaveBeenCalledOnceWith({ target: 'expenses' });
    expect(emitted).toEqual([]);
    await chooseAction(fixture, 'Escanear Factura');
    await chooseAction(fixture, 'Nuevo Gasto');
    expect(emitted).toEqual(['scan', 'create']);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('no pregunta por importaciones en curso ni muestra su línea', async () => {
    restore = launchTargets(['expenses']);
    const root = await render();
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
    expect(runningLine(root)).toBeNull();
  });
});
