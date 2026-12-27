import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ToastService } from '../../../../../../shared/components/index';
import { SerialNumbersService } from '../../services/serial-numbers.service';
import { SerialBulkLoadModalComponent } from './serial-bulk-load-modal.component';

/** QUI-1424 — un serial repetido se cuenta una vez y se dice cuál es. */
describe('SerialBulkLoadModalComponent — repetidos', () => {
  const message = 'Repetidos en la lista: «A». Cada uno se cuenta una sola vez.';

  function create() {
    TestBed.configureTestingModule({
      imports: [SerialBulkLoadModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: SerialNumbersService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(SerialBulkLoadModalComponent, {
      set: { template: '', imports: [] },
    });
    return TestBed.createComponent(SerialBulkLoadModalComponent).componentInstance;
  }

  it('al pegar la lista', () => {
    const modal = create();
    modal.pasteText.set('A\nB\n A ');
    expect(modal.parsedItems().length).toBe(2);
    expect(modal.repeatedWarning()).toBe(message);
    modal.pasteText.set('A\nB');
    expect(modal.repeatedWarning()).toBeNull();
  });

  it('al importar el archivo', () => {
    const modal = create();
    const parse = (text: string) => (modal as any).parseCsv(text);
    const { items, warning } = parse('serial_number,cost\nA,1\nB,2\nA,3\n');
    expect(items.length).toBe(2);
    expect(warning).toBe(message);
    expect(parse('serial_number\nA\nB\n').warning).toBe('');
  });
});
