import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { AccountSelectComponent } from './account-select.component';
import { ChartAccountLookupService } from '../../services/chart-account-lookup.service';

describe('AccountSelectComponent — pie de cuentas de agrupación (r11 H16)', () => {
  function render(prefixes: readonly string[]): string {
    TestBed.configureTestingModule({
      imports: [AccountSelectComponent],
      providers: [
        {
          provide: ChartAccountLookupService,
          useValue: {
            search: () => of({ items: [], total: 0, hasMore: false }),
            resolveById: () => of(null),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(AccountSelectComponent);
    fixture.componentRef.setInput('allowedPrefixes', prefixes);
    fixture.detectChanges();
    const c = fixture.componentInstance;
    c.isOpen.set(true);
    c.results.set([{ id: 1, code: '236540', name: 'Cuenta', accepts_entries: true } as never]);
    fixture.detectChanges();
    return (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');
  }

  it('el ejemplo sale de los prefijos permitidos (retenciones)', () => {
    const text = render(['2365']);
    expect(text).toContain('agrupación, como 2365, solo suman');
    expect(text).not.toContain('5195');
  });

  it('con prefijos de gastos o sin prefijos de 4 dígitos se quita el ejemplo', () => {
    for (const prefixes of [['5', '6', '!59'], []]) {
      TestBed.resetTestingModule();
      const text = render(prefixes);
      expect(text).toContain('agrupación solo suman a sus subcuentas');
      expect(text).not.toContain('5195');
    }
  });
});
