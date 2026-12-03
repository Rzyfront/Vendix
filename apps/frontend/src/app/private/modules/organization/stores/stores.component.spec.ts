import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';

import { StoresComponent } from './stores.component';
import { OrganizationStoresService } from './services/organization-stores.service';
import { OrganizationProfitLossSummary } from './interfaces/store.interface';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/index';
import { EnvironmentSwitchService } from '../../../../core/services/environment-switch.service';

function summary(expensesGrowth: number | null): OrganizationProfitLossSummary {
  return {
    store_count: 2,
    operating_expenses: 100,
    comparison: { operating_expenses: 90, expenses_growth: expensesGrowth },
    cash: { expenses_paid: 100 },
  } as unknown as OrganizationProfitLossSummary;
}

describe('StoresComponent · period selector (QUI-1035)', () => {
  let component: StoresComponent;
  let profitLossSpy: jasmine.Spy;

  beforeEach(() => {
    profitLossSpy = jasmine
      .createSpy('getOrganizationProfitLoss')
      .and.returnValue(of({ success: true, data: summary(10) }));

    TestBed.configureTestingModule({
      imports: [StoresComponent],
      providers: [
        {
          provide: OrganizationStoresService,
          useValue: { getOrganizationProfitLoss: profitLossSpy },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            formatCompact: (v: number) => `$${v}`,
            loadCurrency: () => Promise.resolve(null),
          },
        },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
        { provide: EnvironmentSwitchService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(StoresComponent, {
      set: { template: '', imports: [] },
    });
    component = TestBed.createComponent(StoresComponent).componentInstance;
  });

  it('defaults to "Hoy" and compares against "ayer"', () => {
    component.loadStats();

    expect(profitLossSpy).toHaveBeenCalledOnceWith('today', undefined);
    expect(component.periodLabel()).toBe('Hoy');
    expect(component.gastosSubText()).toContain('+10.0% vs ayer');
  });

  it('reloads the cards with a preset and its previous-period label', () => {
    component.onPeriodChange({ preset: 'thisMonth' });

    expect(profitLossSpy).toHaveBeenCalledOnceWith('thisMonth', undefined);
    expect(component.periodLabel()).toBe('Este Mes');
    expect(component.gastosSubText()).toContain('vs mes ant.');
  });

  it('does not send "Personalizado" without both dates', () => {
    component.onPeriodChange({ preset: 'custom' });
    expect(profitLossSpy).not.toHaveBeenCalled();
    expect(component.periodError()).toBe('');
    expect(component.periodFilters().map((f) => f.key)).toEqual([
      'preset',
      'start_date',
      'end_date',
    ]);

    component.onPeriodChange({ preset: 'custom', start_date: '2026-12-01' });
    expect(profitLossSpy).not.toHaveBeenCalled();
    expect(component.periodError()).toBe(
      'Elige la fecha de inicio y la fecha de fin.',
    );
    expect(component.periodLabel()).toBe('Hoy');
  });

  it('does not send "Personalizado" with start after end', () => {
    component.onPeriodChange({
      preset: 'custom',
      start_date: '2026-12-05',
      end_date: '2026-12-01',
    });

    expect(profitLossSpy).not.toHaveBeenCalled();
    expect(component.periodError()).toBe(
      'La fecha de inicio no puede ser posterior a la fecha de fin.',
    );
  });

  it('sends a valid "Personalizado" range with date_from and date_to', () => {
    component.onPeriodChange({
      preset: 'custom',
      start_date: '2026-12-01',
      end_date: '2026-12-03',
    });

    expect(profitLossSpy).toHaveBeenCalledOnceWith('custom', {
      date_from: '2026-12-01',
      date_to: '2026-12-03',
    });
    expect(component.periodError()).toBe('');
    expect(component.gastosSubText()).toContain('vs período ant.');
  });

  it('"Limpiar" goes back to "Hoy"', () => {
    component.onPeriodChange({ preset: 'lastYear' });
    profitLossSpy.calls.reset();

    component.onClearPeriod();

    expect(profitLossSpy).toHaveBeenCalledOnceWith('today', undefined);
    expect(component.periodFilterValues()).toEqual({ preset: 'today' });
    expect(component.periodLabel()).toBe('Hoy');
  });

  it('ignores a slow response of a previous period', () => {
    const slow = new Subject<{ success: boolean; data: OrganizationProfitLossSummary }>();
    profitLossSpy.and.returnValues(slow, of({ success: true, data: summary(50) }));

    component.onPeriodChange({ preset: 'thisWeek' });
    component.onPeriodChange({ preset: 'thisMonth' });
    slow.next({ success: true, data: summary(-20) });

    expect(component.gastosSubText()).toContain('+50.0% vs mes ant.');
  });
});
