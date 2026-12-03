import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { DispatchNotePrintService } from '../../services/dispatch-note-print.service';
import { DispatchNote } from '../../interfaces/dispatch-note.interface';
import { DispatchNoteListComponent } from './dispatch-note-list.component';

/** QUI-1023 — entregar desde la lista con domiciliario opcional. */
describe('DispatchNoteListComponent.deliverDispatchNote (QUI-1023)', () => {
  const note = { id: 9, dispatch_number: 'REM-9', status: 'confirmed' } as DispatchNote;
  let service: jasmine.SpyObj<DispatchNotesService>;
  let dialog: jasmine.SpyObj<DialogService>;

  beforeEach(() => {
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
      'deliver',
      'getDispatchNotes',
    ]);
    service.deliver.and.returnValue(of(note));
    service.getDispatchNotes.and.returnValue(of({ data: [] } as any));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(true);

    TestBed.configureTestingModule({
      imports: [DispatchNoteListComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: service },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: CurrencyFormatService, useValue: { format: () => '$0' } },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: AuthFacade,
          useValue: { hasPermission: () => true, hasAnyPermission: () => true },
        },
      ],
    });
    TestBed.overrideComponent(DispatchNoteListComponent, {
      set: { template: '', templateUrl: undefined, styleUrls: [], imports: [] },
    });
  });

  const list = () => TestBed.createComponent(DispatchNoteListComponent).componentInstance;

  it('envía courier_name recortado cuando se escribe', async () => {
    dialog.prompt.and.resolveTo('  Juan Pérez ');
    await list().deliverDispatchNote(note);
    expect(service.deliver).toHaveBeenCalledWith(9, { courier_name: 'Juan Pérez' });
  });

  it('sin nombre entrega igual que antes (sin cuerpo)', async () => {
    dialog.prompt.and.resolveTo('   ');
    await list().deliverDispatchNote(note);
    expect(service.deliver).toHaveBeenCalledWith(9, undefined);
  });

  it('cancelar el domiciliario no entrega', async () => {
    dialog.prompt.and.resolveTo(undefined);
    await list().deliverDispatchNote(note);
    expect(service.deliver).not.toHaveBeenCalled();
  });

  it('cancelar la confirmación no pregunta el domiciliario ni entrega', async () => {
    dialog.confirm.and.resolveTo(false);
    await list().deliverDispatchNote(note);
    expect(dialog.prompt).not.toHaveBeenCalled();
    expect(service.deliver).not.toHaveBeenCalled();
  });
});
