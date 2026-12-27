import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';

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
import { EmployeeListComponent } from './employee-list.component';

/**
 * Como encargado de nómina, en Empleados > Acciones, quiero ver mis dos formas
 * de cargar empleados con nombres distintos, para no confundirlas.
 */
describe('EmployeeListComponent · Importar y Carga con plantilla (u5-08)', () => {
  let fixture: ComponentFixture<EmployeeListComponent>;
  let restore: () => void = () => undefined;

  async function render(): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [EmployeeListComponent],
      providers: [
        ...importEntryProviders([IMPORTS_USE, 'store:payroll:employees:bulk:upload']),
        { provide: Store, useValue: { select: () => of(null), dispatch: () => undefined } },
      ],
    });
    fixture = TestBed.createComponent(EmployeeListComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy (B1) no hay «Importar» ni aviso; la carga de siempre se llama «Carga con plantilla»', async () => {
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual(['Nuevo Empleado', 'Carga con plantilla']);
    expect(importNotice(root)).toBeNull();
  });

  it('al encenderse: Nuevo Empleado · Importar · Carga con plantilla', async () => {
    restore = launchTargets(['employees']);
    const root = await render();
    expect(menuLabels(await openActionsMenu(fixture))).toEqual(['Nuevo Empleado', 'Importar', 'Carga con plantilla']);
    expect(fixture.componentInstance.dropdownActions().map((a) => a.icon)).toEqual([
      'plus',
      'upload-cloud',
      'file-spreadsheet',
    ]);
    expect(importNotice(root)).not.toBeNull();
  });

  it('«Importar» abre el importador y «Carga con plantilla», el modal de siempre', async () => {
    restore = launchTargets(['employees']);
    await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    let modal = 0;
    fixture.componentInstance.bulkUpload.subscribe(() => modal++);

    await chooseAction(fixture, 'Importar');
    expect(open).toHaveBeenCalledOnceWith({ target: 'employees' });
    expect(modal).toBe(0);
    await chooseAction(fixture, 'Carga con plantilla');
    expect(modal).toBe(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('con una importación de empleados en curso, lo dice bajo el buscador', async () => {
    const root = await render();
    answerActive([{ lock_type: 'employees', status: 'applying' }]);
    await settle(fixture);
    expect(runningLine(root)!.textContent).toContain('Hay una importación en curso');
  });
});
