import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { OptionsDropdownComponent } from './options-dropdown.component';
import { FilterConfig, FilterValues } from './options-dropdown.interfaces';

/** QUI-1353 / QUI-1354: panel de filtros que se acomoda a su contenido. */
describe('OptionsDropdownComponent adaptive', () => {
  let fixture: ComponentFixture<OptionsDropdownComponent>;
  let emitted: FilterValues[];
  const host = () => fixture.nativeElement as HTMLElement;
  const select = (key: string, count = 2, extra: Partial<FilterConfig> = {}): FilterConfig => ({
    key,
    label: `Filtro ${key}`,
    type: 'select',
    options: Array.from({ length: count }, (_, i) => ({ value: `${i}`, label: `Opción ${i}` })),
    ...extra,
  });

  async function open(filters: FilterConfig[], values: FilterValues, adaptive = true) {
    await TestBed.configureTestingModule({
      imports: [OptionsDropdownComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(OptionsDropdownComponent);
    fixture.componentRef.setInput('adaptive', adaptive);
    fixture.componentRef.setInput('filters', filters);
    fixture.componentRef.setInput('filterValues', values);
    emitted = [];
    fixture.componentInstance.filterChange.subscribe((v) => emitted.push(v));
    document.body.appendChild(host());
    await fixture.whenStable();
    fixture.componentInstance.toggleFiltersDropdown();
    await fixture.whenStable();
    return host().querySelector('.filters-dropdown') as HTMLElement;
  }

  afterEach(() => fixture.destroy());

  it('sin `adaptive` conserva el panel de siempre', async () => {
    const panel = await open([select('a', 30)], { a: '1' }, false);
    expect(panel.hasAttribute('popover')).toBeFalse();
    expect(panel.querySelector('.active-filters')).toBeNull();
    expect(fixture.componentInstance.isSearchable(select('a', 30))).toBeFalse();
  });

  it('un rango opcional muestra un solo extremo; si se exigen los dos, no', async () => {
    const range: FilterConfig = {
      key: 'range',
      label: 'Fechas',
      type: 'date-range',
      calendar: true,
      emptyWhenUnset: true,
    };
    await open([range], { range_end: '2026-12-05' });
    const component = fixture.componentInstance;
    expect(component.getDateRangeValue(range)).toEqual(
      jasmine.objectContaining({ start_date: '', end_date: '2026-12-05' }),
    );
    expect(component.getDateRangeValue({ ...range, requireBothEnds: true })).toBeUndefined();
    expect(component.getDateRangeValue({ ...range, emptyWhenUnset: false })).toBeUndefined();
  });

  it('QUI-1555: el filtro activo dice «24H», no unas horas fijas', async () => {
    const range: FilterConfig = {
      key: 'range',
      label: 'Fechas',
      type: 'date-range',
      calendar: true,
      withTime: true,
      last24h: true,
      emptyWhenUnset: true,
    };
    const panel = await open([range], {
      range_start: '2026-12-04T02:00',
      range_end: '2026-12-05T02:00',
      range_preset: 'last24h',
    });
    expect(panel.querySelector('.active-filter')!.textContent).toContain('24H');
  });

  it('una columna con pocos filtros, dos o tres con varios', async () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => select(`f${i}`));
    await open(make(2), {});
    expect(fixture.componentInstance.filterColumns()).toBe(1);
    fixture.componentRef.setInput('filters', make(5));
    expect(fixture.componentInstance.filterColumns()).toBe(2);
    fixture.componentRef.setInput('filters', make(8));
    expect(fixture.componentInstance.filterColumns()).toBe(3);
  });

  it('el panel queda siempre dentro de la ventana', async () => {
    const panel = await open(Array.from({ length: 8 }, (_, i) => select(`f${i}`)), {});
    const box = panel.getBoundingClientRect();
    expect(box.width).toBeGreaterThan(0);
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(document.documentElement.clientWidth + 1);
    expect(box.bottom).toBeLessThanOrEqual(window.innerHeight + 1);
  });

  it('muestra los filtros activos y los quita uno a uno', async () => {
    const panel = await open([select('a'), select('b')], { a: '1', b: '0' });
    const chips = panel.querySelectorAll('.active-filter');
    expect(chips.length).toBe(2);
    expect(chips[0].textContent).toContain('Opción 1');
    chips[0].querySelector<HTMLButtonElement>('.active-filter-remove')!.click();
    await fixture.whenStable();
    expect(panel.querySelectorAll('.active-filter').length).toBe(1);
    expect(emitted.at(-1)!['a']).toBeNull();
    expect(emitted.at(-1)!['b']).toBe('0');
  });

  it('un filtro en su valor por defecto no se ofrece para quitar', async () => {
    const panel = await open([select('a', 2, { defaultValue: '0' })], { a: '0' });
    expect(panel.querySelector('.active-filter-remove')).toBeNull();
  });

  it('activa la búsqueda sólo en listas largas', async () => {
    await open([select('a')], {});
    expect(fixture.componentInstance.isSearchable(select('a', 8))).toBeFalse();
    expect(fixture.componentInstance.isSearchable(select('a', 9))).toBeTrue();
  });
});
