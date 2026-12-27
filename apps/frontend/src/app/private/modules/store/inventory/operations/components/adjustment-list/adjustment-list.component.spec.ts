import { ComponentFixture, TestBed } from '@angular/core/testing';

import { ImportLauncher } from '../../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  answerActive,
  chooseAction,
  importEntryProviders,
  importNotice,
  launchTargets,
  menuLabels,
  openActionsMenu,
  runningLine,
  settle,
} from '../../../../../../../shared/testing/import-entry.testing';
import { AdjustmentListComponent } from './adjustment-list.component';

/**
 * Como encargado de bodega, en Inventario > Ajustes > Acciones, quiero ver mis
 * formas de cargar existencias con nombres distintos, para no confundirlas.
 */
describe('AdjustmentListComponent · Importar y Carga con plantilla (u5-08)', () => {
  let fixture: ComponentFixture<AdjustmentListComponent>;
  let actions: string[];
  let scans: number;
  let restore: () => void = () => undefined;

  async function render(): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [AdjustmentListComponent],
      providers: importEntryProviders([IMPORTS_USE, 'store:inventory:adjustments:create']),
    });
    fixture = TestBed.createComponent(AdjustmentListComponent);
    fixture.componentRef.setInput('adjustments', []);
    actions = [];
    scans = 0;
    fixture.componentInstance.actionClick.subscribe((action) => actions.push(action));
    fixture.componentInstance.scan.subscribe(() => scans++);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('sin encender (B1) no hay «Importar» ni aviso; la carga de siempre se llama «Carga con plantilla»', async () => {
    restore = launchTargets(['products', 'customers']);
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Refrescar',
      'Escanear Reconteo',
      'Carga con plantilla',
      'Nuevo Ajuste',
    ]);
    expect(importNotice(root)).toBeNull();
  });

  it('hoy (O2): Refrescar · Escanear Reconteo · Importar · Carga con plantilla · Nuevo Ajuste', async () => {
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Refrescar',
      'Escanear Reconteo',
      'Importar',
      'Carga con plantilla',
      'Nuevo Ajuste',
    ]);
    expect(fixture.componentInstance.dropdownActions().map((a) => a.icon)).toEqual([
      'refresh-cw',
      'scan-line',
      'upload-cloud',
      'file-spreadsheet',
      'plus',
    ]);
    expect(importNotice(root)).not.toBeNull();
  });

  it('cada opción abre lo suyo: el importador, el modal de siempre y el escáner', async () => {
    restore = launchTargets(['inventory_adjustments']);
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);

    await chooseAction(fixture, 'Importar');
    expect(open).toHaveBeenCalledOnceWith({ target: 'inventory_adjustments' });
    expect(actions).toEqual([]);
    await chooseAction(fixture, 'Carga con plantilla');
    expect(actions).toEqual(['bulk']);
    await chooseAction(fixture, 'Escanear Reconteo');
    expect(scans).toBe(1);
    expect(actions).toEqual(['bulk']);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('en B1, una carga de productos con existencias en curso ya se avisa aquí', async () => {
    const root = await render();
    answerActive([
      { lock_type: 'inventory_adjustments', status: 'applying', public_id: 'run-1' },
      { lock_type: 'products', status: 'applying', public_id: 'run-1' },
    ]);
    await settle(fixture);
    expect(runningLine(root)!.textContent).toContain('la Carga con plantilla estará disponible cuando termine');
  });
});
