import { HttpTestingController } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ImportLauncher } from '../../../../../../shared/services/import-launcher.service';
import {
  IMPORTS_USE,
  IMPORT_HISTORY_URL,
  barButtons,
  chooseAction,
  importButton,
  importEntryProviders,
  importNotice,
  launchTargets,
  menuLabels,
  openActionsMenu,
  runningLine,
  settle,
} from '../../../../../../shared/testing/import-entry.testing';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import { DispatchNotePrintService } from '../../services/dispatch-note-print.service';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { DispatchNoteListComponent } from './dispatch-note-list.component';

const CREATE = 'store:dispatch_notes:create';
const PRINT = 'store:dispatch_notes:print';

/**
 * Como encargado de despachos, en Remisiones, quiero traer las líneas de una
 * remisión nueva desde un archivo, sin que cambie lo que ya uso.
 */
describe('DispatchNoteListComponent · Importar (u5-19)', () => {
  let fixture: ComponentFixture<DispatchNoteListComponent>;
  let restore: () => void = () => undefined;

  async function render(permissions: readonly string[]): Promise<HTMLElement> {
    TestBed.configureTestingModule({
      imports: [DispatchNoteListComponent],
      providers: [
        ...importEntryProviders(permissions),
        {
          provide: DispatchNotesService,
          useValue: { getDispatchNotes: () => of({ data: [], meta: { total: 0 } }) },
        },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: DispatchTicketPrintService, useValue: {} },
      ],
    });
    fixture = TestBed.createComponent(DispatchNoteListComponent);
    await settle(fixture);
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    restore();
    localStorage.clear();
  });

  it('hoy el menú queda igual que siempre y no hay aviso', async () => {
    const root = await render([IMPORTS_USE, CREATE, PRINT]);
    expect(menuLabels(await openActionsMenu(fixture))).toEqual(['Nueva Remisión', 'Operaciones masivas']);
    expect(importButton(root)).toBeNull();
    expect(importNotice(root)).toBeNull();
  });

  it('con menú: «Importar» va tras «Nueva Remisión»', async () => {
    restore = launchTargets(['document_lines']);
    const root = await render([IMPORTS_USE, CREATE, PRINT]);
    expect(menuLabels(await openActionsMenu(fixture))).toEqual([
      'Nueva Remisión',
      'Importar',
      'Operaciones masivas',
    ]);
    expect(importButton(root)).withContext('no se repite fuera del menú').toBeNull();
    expect(importNotice(root)).not.toBeNull();
  });

  it('con una sola acción: «Nueva Remisión» sigue directa e «Importar» queda a su izquierda', async () => {
    restore = launchTargets(['document_lines']);
    const root = await render([IMPORTS_USE, CREATE]);
    expect(barButtons(root)).toEqual(['Importar', 'Nueva Remisión']);
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    importButton(root)!.click();
    expect(open).toHaveBeenCalledOnceWith({ target: 'document_lines' });
  });

  it('quien solo compra no lo ve aquí: pide poder crear remisiones', async () => {
    restore = launchTargets(['document_lines']);
    const root = await render([IMPORTS_USE, 'store:orders:purchase_orders:create', PRINT]);
    expect(menuLabels(await openActionsMenu(fixture))).not.toContain('Importar');
    expect(importNotice(root)).toBeNull();
  });

  it('sin poder usar el importador no sale', async () => {
    restore = launchTargets(['document_lines']);
    const root = await render([CREATE, PRINT]);
    expect(menuLabels(await openActionsMenu(fixture))).not.toContain('Importar');
    expect(importNotice(root)).toBeNull();
  });

  it('«Importar» abre el importador y «Nueva Remisión», lo de siempre', async () => {
    restore = launchTargets(['document_lines']);
    await render([IMPORTS_USE, CREATE, PRINT]);
    const open = spyOn(TestBed.inject(ImportLauncher), 'open').and.resolveTo(true);
    let created = 0;
    fixture.componentInstance.create.subscribe(() => created++);
    await chooseAction(fixture, 'Importar');
    expect(open).toHaveBeenCalledOnceWith({ target: 'document_lines' });
    expect(created).toBe(0);
    await chooseAction(fixture, 'Nueva Remisión');
    expect(created).toBe(1);
  });

  it('no pregunta por importaciones en curso ni muestra su línea', async () => {
    restore = launchTargets(['document_lines']);
    const root = await render([IMPORTS_USE, CREATE, PRINT]);
    TestBed.inject(HttpTestingController).expectNone((r) => r.url === IMPORT_HISTORY_URL);
    expect(runningLine(root)).toBeNull();
  });
});
