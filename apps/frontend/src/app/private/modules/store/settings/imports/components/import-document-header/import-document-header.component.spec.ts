import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { importReviewProviders, importTableFixture } from '../../pages/run/review/review.testing';
import { ImportReviewApi, type ImportHeaderChange, type ImportReviewTable } from '../../services/review.api';
import { ImportDocumentHeaderComponent, importMissingHeader } from './import-document-header.component';

/**
 * Como encargado de compras, en Revisar, quiero ver y corregir los datos de la
 * factura, para no cargar una compra con el proveedor o el total equivocado.
 */
describe('ImportDocumentHeader (u5-03, §14.4 «Datos de la factura»)', () => {
  let fixture: ComponentFixture<ImportDocumentHeaderComponent>;
  let saved: Record<string, ImportHeaderChange>[];

  const invoice = (patch: Partial<ImportReviewTable> = {}): ImportReviewTable =>
    importTableFixture({
      extracted_by: 'pdf_text',
      document_header: {
        fields: [
          { key: 'supplier', label: 'Proveedor', value: 'Textiles S.A.S.', extracted_by: 'pdf_text', required: true },
          { key: 'invoice_number', label: 'Número de factura', value: 'FV-12', extracted_by: 'ai', required: false },
          { key: 'nit', label: 'NIT', value: '', extracted_by: 'manual', required: true },
        ],
        match: { id: 4, label: 'Textiles del Valle' },
      },
      document_check: { doubtful_rows: 0, empty_columns: [], header_doubts: [] },
      ...patch,
    });
  const show = (table: ImportReviewTable): HTMLElement => {
    TestBed.configureTestingModule({ providers: [...importReviewProviders(), { provide: ImportReviewApi, useValue: {} }] });
    fixture = TestBed.createComponent(ImportDocumentHeaderComponent);
    fixture.componentRef.setInput('table', table);
    saved = [];
    fixture.componentInstance.saved.subscribe((change) => saved.push(change));
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    return fixture.nativeElement;
  };
  const field = (key: string): HTMLElement => fixture.nativeElement.querySelector(`[data-header="${key}"]`);
  const warnings = (): string =>
    Array.from((fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>('[data-testid="header-warning"]'))
      .map((line) => line.textContent!.trim())
      .join('|');

  it('dice de dónde salió cada dato, con quién coincide el proveedor y qué falta', async () => {
    const el = show(invoice());
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('h2')!.textContent).toBe('Datos de la factura');
    expect(field('supplier').textContent).toContain('Leído del PDF');
    expect(field('supplier').querySelector('[data-testid="header-match"]')!.textContent).toBe('Coincide con: Textiles del Valle');
    expect(field('invoice_number').textContent).toContain('Leído por IA');
    expect(field('nit').textContent).toContain('Falta el NIT');
    expect(importMissingHeader(invoice())).toEqual(['NIT']);
  });

  it('proveedor que se va a crear: «Se creará»; sin esa respuesta no lo dice (u5-31)', () => {
    const header = invoice().document_header!;
    show(invoice({ document_header: { ...header, match: undefined } }));
    expect(field('supplier').querySelector('[data-testid="header-match"]')).toBeNull();
    fixture.componentRef.setInput('createsSupplier', true);
    fixture.detectChanges();
    expect(field('supplier').querySelector('[data-testid="header-match"]')!.textContent).toBe('Se creará');
  });

  it('un total que no se comparó se ve una sola vez; sin total, o comparado y cuadrado, no', () => {
    const NOT_COMPARED = 'No pudimos comparar el total impreso con la suma de las líneas';
    const printed = (patch: Partial<ImportReviewTable> = {}): ImportReviewTable => {
      const table = invoice(patch);
      table.document_header!.fields.push({ key: 'total', label: 'Total', value: '100', extracted_by: 'pdf_text', required: false });
      return table;
    };
    const put = (table: ImportReviewTable): void => {
      fixture.componentRef.setInput('table', table);
      fixture.detectChanges();
    };
    show(invoice());
    expect(warnings()).toBe('');
    put(printed());
    expect(warnings()).toContain(NOT_COMPARED);
    // El servidor ya lo dice junto al total: no se repite.
    put(
      printed({
        document_check: {
          doubtful_rows: 0,
          empty_columns: [],
          header_doubts: [{ key: 'total', code: 'document_total_unchecked', message: NOT_COMPARED }],
        },
      }),
    );
    expect((fixture.nativeElement as HTMLElement).textContent!.split(NOT_COMPARED).length).toBe(2);
    const total = {
      against: 'total' as const, balanced: true, printed: 100, lines: 100, line_count: 1, adjustments: [], expected: 100, difference: 0, message: null,
    };
    fixture.componentRef.setInput('table', printed({ document_check: { doubtful_rows: 0, empty_columns: [], header_doubts: [], total } }));
    fixture.detectChanges();
    expect(warnings()).toBe('');
  });

  it('las dudas van junto a su dato, y las de un dato que no está, con el total y los débitos que no cuadran', () => {
    show(
      invoice({
        document_check: {
          doubtful_rows: 0,
          empty_columns: [],
          header_doubts: [
            { key: 'supplier', code: 'low_confidence', message: 'El nombre se ve cortado' },
            { key: 'date', code: 'missing', message: 'No encontramos la fecha' },
          ],
          total: {
            against: 'total', balanced: false, printed: 120, lines: 100, line_count: 1, adjustments: [], expected: 100, difference: 20,
            message: 'El total impreso (120) no coincide con la suma de las líneas (100). Diferencia: 20.',
          },
          debit_credit: { balanced: false, debit: 5, credit: 4, difference: 1, message: 'Los débitos (5) no son iguales a los créditos (4).' },
        },
      }),
    );
    expect(field('supplier').querySelector('[data-testid="header-doubt"]')!.textContent).toContain('El nombre se ve cortado');
    expect(warnings()).toContain('No encontramos la fecha');
    expect(warnings()).toContain('Diferencia: 20.');
    expect(warnings()).toContain('Los débitos (5) no son iguales a los créditos (4).');
  });

  it('se corrige a mano y se guarda solo lo que cambió', async () => {
    const el = show(invoice());
    await fixture.whenStable();
    expect(el.querySelector('app-button')).toBeNull();
    const nit = field('nit').querySelector('input')!;
    nit.value = '900123456';
    nit.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    el.querySelector<HTMLButtonElement>('app-button button')!.click();
    expect(saved).toEqual([{ nit: { value: '900123456' } }]);
  });

  it('solo lectura: se ve y no se cambia', () => {
    const el = show(invoice());
    fixture.componentRef.setInput('readOnly', true);
    fixture.detectChanges();
    expect(Array.from(el.querySelectorAll('input')).every((input) => input.readOnly)).toBeTrue();
  });
});
