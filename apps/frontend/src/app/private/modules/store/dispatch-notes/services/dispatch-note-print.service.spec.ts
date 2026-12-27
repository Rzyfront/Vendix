import { TestBed } from '@angular/core/testing';

import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { PrintUnansweredError } from '../../../../../shared/services/vendix-print/direct-print.service';
import { DispatchNote } from '../interfaces/dispatch-note.interface';
import { DispatchNotePrintService } from './dispatch-note-print.service';

/** Como despachador, quiero saber si debo mirar la impresora antes de repetir una remisión. */
describe('DispatchNotePrintService', () => {
  let print: { printViaGateway: jasmine.Spy; printGatewayBatch: jasmine.Spy };
  let toast: { error: jasmine.Spy; warning: jasmine.Spy };
  let service: DispatchNotePrintService;
  const note = (id: number) =>
    ({ id, dispatch_number: `REM-${id}`, status: 'confirmed' }) as DispatchNote;

  beforeEach(() => {
    print = {
      printViaGateway: jasmine.createSpy('printViaGateway'),
      printGatewayBatch: jasmine.createSpy('printGatewayBatch'),
    };
    toast = { error: jasmine.createSpy('error'), warning: jasmine.createSpy('warning') };
    TestBed.configureTestingModule({
      providers: [
        { provide: DocumentPrintService, useValue: print },
        { provide: ToastService, useValue: toast },
      ],
    });
    service = TestBed.inject(DispatchNotePrintService);
  });

  it('una sin respuesta pide mirar la impresora; una que falló, reintentar', async () => {
    print.printViaGateway.and.rejectWith(new PrintUnansweredError());
    await expectAsync(service.printDispatchNote(note(1))).toBeRejected();
    expect(toast.error).toHaveBeenCalledOnceWith(jasmine.stringContaining('Mira la impresora'));

    print.printViaGateway.and.resolveTo(null);
    await expectAsync(service.printDispatchNote(note(1))).toBeRejected();
    expect(toast.error.calls.mostRecent().args[0]).toContain('reintenta');
  });

  it('en lote separa las que fallaron de las que nadie contestó', async () => {
    print.printGatewayBatch.and.resolveTo({ printedIds: [1], failedIds: [2, 3], unansweredIds: [3] });
    const result = await service.printDispatchNotes([note(1), note(2), note(3)]);
    expect(result).toEqual({ printed: 1, skipped: [], failed: ['REM-2', 'REM-3'] });
    expect(toast.error).toHaveBeenCalledOnceWith('No se pudieron imprimir: REM-2.');
    expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('REM-3'));
  });
});
