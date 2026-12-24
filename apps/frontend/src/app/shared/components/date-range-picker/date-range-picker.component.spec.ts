import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';

import { DateRangeFilterComponent } from '../date-range-filter/date-range-filter.component';
import { DateRange, DateRangePickerComponent } from './date-range-picker.component';

describe('DateRangePickerComponent', () => {
  const setup = async (inputs: Record<string, unknown> = {}) => {
    TestBed.configureTestingModule({
      imports: [DateRangePickerComponent],
      providers: [provideZonelessChangeDetection()],
    });
    const fixture = TestBed.createComponent(DateRangePickerComponent);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    const emitted: DateRange[] = [];
    fixture.componentInstance.dateRangeChange.subscribe((range) => emitted.push(range));
    await fixture.whenStable();
    const calendar = fixture.debugElement.query(By.directive(DateRangeFilterComponent))
      .componentInstance as DateRangeFilterComponent;
    return { fixture, emitted, calendar };
  };

  it('muestra el rango inicial y no emite al abrir', async () => {
    const { emitted, calendar } = await setup({ initialFrom: '2026-12-01', initialTo: '2026-12-05' });
    expect(calendar.calendar()).toBeTrue();
    expect(calendar.value()).toEqual(
      jasmine.objectContaining({ start_date: '2026-12-01', end_date: '2026-12-05' }),
    );
    expect(emitted).toEqual([]);
  });

  it('emite los dos extremos juntos y, al limpiar, los dos en null una sola vez', async () => {
    const { fixture, emitted, calendar } = await setup();
    calendar.valueChange.emit({ start_date: '2026-12-01', end_date: '2026-12-05', preset: 'custom' });
    fixture.componentInstance.clear();
    await fixture.whenStable();
    expect(emitted).toEqual([
      { from: '2026-12-01', to: '2026-12-05' },
      { from: null, to: null },
    ]);
    expect(calendar.value()).toBeUndefined();
  });

  it('acepta y emite un solo extremo', async () => {
    const { emitted, calendar } = await setup({ initialFrom: '2026-12-01' });
    expect(calendar.value()).toEqual(
      jasmine.objectContaining({ start_date: '2026-12-01', end_date: '' }),
    );
    expect(calendar.requireBothEnds()).toBeFalse();
    calendar.valueChange.emit({ start_date: '', end_date: '2026-12-05T18:30', preset: 'custom' });
    expect(emitted).toEqual([{ from: null, to: '2026-12-05T18:30' }]);
  });

  it('sin «Limpiar», un rango ya elegido no se puede vaciar', async () => {
    const { calendar } = await setup({ showClear: false, initialFrom: '2026-12-01', initialTo: '2026-12-05' });
    expect(calendar.emptyWhenUnset()).toBeFalse();
    expect(calendar.requireBothEnds()).toBeTrue();
  });
});
