import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';

import {
  REOPEN_REASON_MIN_LENGTH,
  ReopenPeriodModalComponent,
  YEAR_LOCKED_TEXT,
  yearLockedNotice,
} from './reopen-period-modal.component';
import { FiscalPeriod } from '../../../private/modules/store/accounting/interfaces/accounting.interface';

/**
 * C1 (Parte C) · H11/H16 — «Reabrir mes» asks for a reason of at least 20
 * characters, and every opening starts with an empty reason.
 */
describe('ReopenPeriodModalComponent', () => {
  const january = { id: 1, name: 'Enero 2026', status: 'closed' } as FiscalPeriod;
  const february = { id: 2, name: 'Febrero 2026', status: 'closed' } as FiscalPeriod;
  const validReason = 'Ajuste de factura registrada en el mes equivocado';

  function create() {
    TestBed.configureTestingModule({
      imports: [ReopenPeriodModalComponent],
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(ReopenPeriodModalComponent);
    fixture.componentRef.setInput('period', january);
    fixture.componentInstance.isOpen.set(true);
    return fixture;
  }

  async function typeReason(
    fixture: ReturnType<typeof create>,
    text: string,
  ): Promise<void> {
    const textarea = document.querySelector(
      '[data-testid="reopen-reason"]',
    ) as HTMLTextAreaElement;
    textarea.value = text;
    textarea.dispatchEvent(new Event('input'));
    await fixture.whenStable();
  }

  function confirmButton(): HTMLButtonElement {
    const buttons = Array.from(document.querySelectorAll('button')).filter(
      (b) => b.textContent!.trim() === 'Reabrir mes',
    );
    return buttons[buttons.length - 1] as HTMLButtonElement;
  }

  beforeEach(() => TestBed.resetTestingModule());

  it(`a reason shorter than ${REOPEN_REASON_MIN_LENGTH} characters keeps «Reabrir mes» disabled and emits nothing`, async () => {
    const fixture = create();
    await fixture.whenStable();
    const emitted: string[] = [];
    fixture.componentInstance.confirmed.subscribe((r) => emitted.push(r));

    await typeReason(fixture, 'Muy corto');

    expect(fixture.componentInstance.isValid()).toBeFalse();
    expect(confirmButton().disabled).toBeTrue();
    expect(document.querySelector('[data-testid="reopen-counter"]')!.textContent).toContain(
      `(9/${REOPEN_REASON_MIN_LENGTH})`,
    );
    fixture.componentInstance.confirm();
    expect(emitted).toEqual([]);
  });

  it('a reason of 20 characters or more enables the button and emits the trimmed reason', async () => {
    const fixture = create();
    await fixture.whenStable();
    const emitted: string[] = [];
    fixture.componentInstance.confirmed.subscribe((r) => emitted.push(r));

    await typeReason(fixture, `  ${validReason}  `);

    expect(confirmButton().disabled).toBeFalse();
    confirmButton().click();
    expect(emitted).toEqual([validReason]);
  });

  it('reopening the modal for another month starts with an empty reason', async () => {
    const fixture = create();
    await fixture.whenStable();
    await typeReason(fixture, validReason);
    expect(fixture.componentInstance.reason()).toBe(validReason);

    fixture.componentInstance.isOpen.set(false);
    await fixture.whenStable();
    fixture.componentRef.setInput('period', february);
    fixture.componentInstance.isOpen.set(true);
    await fixture.whenStable();

    expect(fixture.componentInstance.reason()).toBe('');
    expect(fixture.componentInstance.isValid()).toBeFalse();
    const textarea = document.querySelector(
      '[data-testid="reopen-reason"]',
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe('');
    expect(confirmButton().disabled).toBeTrue();
  });

  it('H12: the closed-year text is a single literal shared with Operación fiscal', () => {
    expect(YEAR_LOCKED_TEXT).toBe('Año cerrado: no se puede reabrir (C. Comercio art. 57)');
  });

  it('H20: el contador no sale en rojo antes de escribir, y sí con un motivo corto', async () => {
    const fixture = create();
    await fixture.whenStable();
    fixture.detectChanges();
    const counter = () =>
      document.querySelector('[data-testid="reopen-counter"]') as HTMLElement;
    expect(counter().classList.contains('text-error')).toBeFalse();
    expect(document.querySelector('[data-testid="reopen-reason"]')!.getAttribute('aria-describedby')).toBe(counter().id);

    await typeReason(fixture, 'Corto');
    fixture.detectChanges();
    expect(counter().classList.contains('text-error')).toBeTrue();
  });

  it('H20: el error se anuncia con role="alert"', async () => {
    const fixture = create();
    fixture.componentRef.setInput('errorMessage', 'El año 2026 está cerrado');
    await fixture.whenStable();
    fixture.detectChanges();
    const error = document.querySelector('[data-testid="reopen-error"]')!;
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.getAttribute('aria-live')).toBe('assertive');
  });

  it('H21: el aviso de año cerrado no repite los dos puntos', () => {
    expect(yearLockedNotice([2026])).toBe('Año 2026 cerrado: no se puede reabrir (C. Comercio art. 57)');
    expect(yearLockedNotice([2025, 2026])).toBe('Años 2025, 2026 cerrados: no se puede reabrir (C. Comercio art. 57)');
  });
});
