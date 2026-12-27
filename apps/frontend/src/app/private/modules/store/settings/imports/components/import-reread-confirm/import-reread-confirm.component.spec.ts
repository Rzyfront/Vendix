import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { importReviewProviders } from '../../pages/run/review/review.testing';
import type { ImportRereadPreview } from '../../services/review.api';
import { ImportRereadConfirmComponent, importRereadPercent } from './import-reread-confirm.component';

const NOTE = 'Las páginas viajan al proveedor de IA y no se usan para entrenar <modelos>.';
const preview = (patch: Partial<ImportRereadPreview> = {}): ImportRereadPreview => ({
  pages: Array.from({ length: 36 }, (_, index) => ({ source_id: 1, n: index + 1, mode: 'image' })),
  estimate: { tokens: 36_000, tokens_with_margin: 43_200, plan_month_percent: 5, by_source: [] },
  rows_replaced: 120,
  pages_left: 0,
  edits_lost: 3,
  provider_note: NOTE,
  ...patch,
});

/** Como dueño, antes de volver a leer con IA, quiero saber cuánto saldo usa y qué pierdo. */
describe('ImportRereadConfirm (u5-03, §14.4 «Relectura con IA» · D14)', () => {
  let fixture: ComponentFixture<ImportRereadConfirmComponent>;
  const show = (value: ImportRereadPreview, available: number | null = 400_000): HTMLElement => {
    TestBed.configureTestingModule({ providers: importReviewProviders() });
    fixture = TestBed.createComponent(ImportRereadConfirmComponent);
    fixture.componentRef.setInput('preview', value);
    fixture.componentRef.setInput('kind', 'retry');
    fixture.componentRef.setInput('available', available);
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    return fixture.nativeElement;
  };

  it('36 páginas: un solo modal con el costo sumado, lo que se reemplaza y se pierde, y la nota tal cual', () => {
    const el = show(preview());
    expect(el.querySelectorAll('[role="dialog"]').length).toBe(1);
    const text = el.textContent!;
    expect(text).toContain('Volver a leer 36 páginas usa ≈ 11 % de tu saldo de IA');
    expect(text).toContain('Se reemplazarán 120 filas y perderás 3 ediciones');
    expect(text).toContain(NOTE);
  });

  it('sin saber el saldo no inventa un porcentaje; muy poco es «menos del 1 %»', () => {
    expect(show(
        preview({ rows_replaced: 0, edits_lost: 0, provider_note: null, estimate: { ...preview().estimate, plan_month_percent: null } }),
        null,
      ).textContent).toContain(
      'Volver a leer 36 páginas usa saldo de IA',
    );
    expect(importRereadPercent(10, 400_000)).toBe('menos del 1 %');
    expect(importRereadPercent(10, 0)).toBeNull();
  });

  it('sin permiso de IA dado todavía, dice cuánto es de lo que el plan trae en un mes', () => {
    expect(show(preview(), null).textContent).toContain(
      'Volver a leer 36 páginas usa ≈ 5 % del saldo de IA que tu plan trae en un mes',
    );
  });

  it('solo confirma con su botón', () => {
    const el = show(preview());
    const seen: string[] = [];
    fixture.componentInstance.confirmed.subscribe(() => seen.push('confirmed'));
    fixture.componentInstance.closed.subscribe(() => seen.push('closed'));
    const press = (label: string): void =>
      Array.from(el.querySelectorAll('button')).find((button) => button.textContent!.trim() === label)!.click();
    press('Cancelar');
    expect(seen).not.toContain('confirmed');
    press('Leer con IA');
    expect(seen.filter((name) => name === 'confirmed').length).toBe(1);
  });
});
