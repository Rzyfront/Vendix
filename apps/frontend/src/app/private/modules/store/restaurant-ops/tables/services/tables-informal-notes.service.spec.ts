import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { environment } from '../../../../../../../environments/environment';
import { InformalNotesConflictError, TablesService } from './tables.service';

/** QUI-1032 — notas de la mesa con versión optimista. */
describe('TablesService informal notes (QUI-1032)', () => {
  let service: TablesService;
  let http: HttpTestingController;
  const url = `${environment.apiUrl}/store/table-sessions/7/informal-notes`;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(TablesService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('manda expected_version junto a la nota', () => {
    service.updateInformalNotes(7, 'vaso extra', 3).subscribe();
    const req = http.expectOne(url);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({ informal_notes: 'vaso extra', expected_version: 3 });
    req.flush({ data: { id: 7 } });
  });

  it('el 409 de conflicto llega como InformalNotesConflictError con la nota y versión vigentes', () => {
    let error: unknown;
    service.updateInformalNotes(7, 'Nota de B', 0).subscribe({ error: (e: unknown) => (error = e) });
    http.expectOne(url).flush(
      {
        error_code: 'TABLE_SESSION_NOTES_CONFLICT',
        message: 'Otro usuario guardó las notas de esta mesa; recarga antes de volver a guardar',
        details: { expected_version: 0, current_version: 1, current_notes: 'Nota de A' },
      },
      { status: 409, statusText: 'Conflict' },
    );

    expect(error).toBeInstanceOf(InformalNotesConflictError);
    const conflict = error as InformalNotesConflictError;
    expect(conflict.currentNotes).toBe('Nota de A');
    expect(conflict.currentVersion).toBe(1);
    expect(conflict.message).toContain('Otro mesero guardó las notas');
  });

  it('un 409 sin details deja la nota y la versión como desconocidas', () => {
    let error: unknown;
    service.updateInformalNotes(7, 'Nota de B', 0).subscribe({ error: (e: unknown) => (error = e) });
    http.expectOne(url).flush(
      { error_code: 'TABLE_SESSION_NOTES_CONFLICT', message: 'conflict' },
      { status: 409, statusText: 'Conflict' },
    );

    const conflict = error as InformalNotesConflictError;
    expect(conflict).toBeInstanceOf(InformalNotesConflictError);
    expect(conflict.currentNotes).toBeUndefined();
    expect(conflict.currentVersion).toBeNull();
  });

  it('cualquier otro error sigue llegando como texto', () => {
    let error: unknown;
    service.updateInformalNotes(7, 'Nota', 0).subscribe({ error: (e: unknown) => (error = e) });
    http.expectOne(url).flush({ message: 'boom' }, { status: 500, statusText: 'Server Error' });
    expect(typeof error).toBe('string');
  });
});
