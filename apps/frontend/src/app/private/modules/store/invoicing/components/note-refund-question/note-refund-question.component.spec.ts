import { TestBed } from '@angular/core/testing';

import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { NoteRefundQuestionComponent } from './note-refund-question.component';

describe('NoteRefundQuestionComponent (QUI-1370)', () => {
  const option = (id: number, included_in: string | null = null) => ({
    id, created_at: '2026-12-21T02:00:00.000Z', amount: '119.00',
    items: [{ product_name: 'Camisa', quantity: 1 }], included_in,
  });
  const setup = () => {
    TestBed.configureTestingModule({
      imports: [NoteRefundQuestionComponent],
      providers: [
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: CurrencyFormatService, useValue: { format: (value: number) => '$' + value } },
      ],
    });
    const fixture = TestBed.createComponent(NoteRefundQuestionComponent);
    fixture.componentRef.setInput('options', [option(31), option(32, 'NC-20')]);
    fixture.detectChanges();
    const box = (id: string) =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(`[data-testid="note-refund-${id}"]`)!;
    const click = (id: string) => {
      box(id).click();
      fixture.detectChanges();
    };
    return { fixture, box, click, answers: () => fixture.componentInstance.answers() };
  };

  it('muestra cada reembolso en la fecha de la tienda, con valor, productos y la nota que ya lo tiene', () => {
    const text = (setup().fixture.nativeElement as HTMLElement).textContent;
    expect(text).toContain('Reembolso del 20/12/2026');
    expect(text).toContain('$119');
    expect(text).toContain('1 × Camisa');
    expect(text).toContain('Ya está en la nota NC-20');
  });

  it('empieza sin respuesta; permite uno, varios y volver atrás', () => {
    const { click, answers } = setup();
    expect(answers()).toBeNull();
    click('31');
    expect(answers()).toEqual([
      { refund_id: 31, is_included: true }, { refund_id: 32, is_included: false },
    ]);
    click('32');
    expect(answers()?.every((row) => row.is_included)).toBeTrue();
    click('31');
    click('32');
    expect(answers()).toBeNull();
  });

  it('«Es otra devolución» y los reembolsos se excluyen', () => {
    const { box, click, answers } = setup();
    click('31');
    click('other');
    expect(box('31').checked).toBeFalse();
    expect(box('other').checked).toBeTrue();
    expect(answers()?.some((row) => row.is_included)).toBeFalse();
    click('32');
    expect(box('other').checked).toBeFalse();
    click('32');
    click('other');
    click('other');
    expect(answers()).toBeNull();
  });

  it('nota por el total: solo se marcan los reembolsos, sin «Es otra devolución»', () => {
    const { fixture, box, click, answers } = setup();
    fixture.componentRef.setInput('fullInvoice', true);
    fixture.detectChanges();
    expect(box('other')).toBeNull();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('por el total de la factura');
    click('31');
    expect(answers()).toEqual([
      { refund_id: 31, is_included: true }, { refund_id: 32, is_included: false },
    ]);
  });
});
