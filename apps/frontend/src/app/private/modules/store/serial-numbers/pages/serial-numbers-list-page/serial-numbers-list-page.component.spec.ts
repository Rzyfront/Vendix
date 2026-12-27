import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ImportLauncher } from '../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  barButtons,
  importButton,
  importEntryProviders,
  importNotice,
  launchTargets,
  runningLine,
  settle,
} from '../../../../../../shared/testing/import-entry.testing';
import { SerialNumbersService } from '../../services/serial-numbers.service';
import { SerialNumbersListPageComponent } from './serial-numbers-list-page.component';

const CREATE = 'store:inventory:serial_numbers:create';

/** Como encargado de inventario, en Seriales, quiero traer los seriales de un archivo. */
describe('SerialNumbersListPageComponent · Importar (u5-19)', () => {
  let fixture: ComponentFixture<SerialNumbersListPageComponent>;
  let list: jasmine.Spy;
  let restore: () => void = () => undefined;

  async function render(permissions = [IMPORTS_USE, CREATE]): Promise<HTMLElement> {
    list = jasmine.createSpy('listPaginated').and.returnValue(of({ data: [], meta: { total: 0 } }));
    TestBed.configureTestingModule({
      imports: [SerialNumbersListPageComponent],
      providers: [
        ...importEntryProviders(permissions),
        { provide: SerialNumbersService, useValue: { listPaginated: list } },
      ],
    });
    fixture = TestBed.createComponent(SerialNumbersListPageComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy solo está «Refrescar», directo, y no hay aviso', async () => {
    const root = await render();
    expect(barButtons(root)).toEqual(['Refrescar']);
    expect(importNotice(root)).toBeNull();
  });

  it('al encenderse, «Importar» queda a la izquierda de «Refrescar», que sigue directo', async () => {
    restore = launchTargets(['serial_numbers']);
    const root = await render();
    expect(barButtons(root)).toEqual(['Importar', 'Refrescar']);
    expect(importNotice(root)).not.toBeNull();
    expect(runningLine(root)).toBeNull();
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
  });

  it('sin poder usar el importador o sin poder crear seriales, no sale', async () => {
    restore = launchTargets(['serial_numbers']);
    for (const permissions of [[CREATE], [IMPORTS_USE]]) {
      TestBed.resetTestingModule();
      const root = await render(permissions);
      expect(barButtons(root)).withContext(permissions[0]).toEqual(['Refrescar']);
      expect(importNotice(root)).withContext(permissions[0]).toBeNull();
    }
  });

  it('«Importar» abre el importador y «Refrescar» vuelve a pedir la lista', async () => {
    restore = launchTargets(['serial_numbers']);
    const root = await render();
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    importButton(root)!.click();
    expect(open).toHaveBeenCalledOnceWith({ target: 'serial_numbers' });
    const before = list.calls.count();
    root.querySelector<HTMLButtonElement>('button[aria-label="Refrescar"]')!.click();
    expect(list.calls.count()).toBe(before + 1);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
