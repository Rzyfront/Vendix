import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { By } from '@angular/platform-browser';
import { CurrencyFormatService } from '../../pipes/currency';
import { OptionsDropdownComponent } from './options-dropdown.component';

describe('OptionsDropdownComponent accessible identity', () => {
  let fixture: ComponentFixture<OptionsDropdownComponent>;
  let component: OptionsDropdownComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OptionsDropdownComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { currencyFormatStyle: signal('dot_comma'), currencyDecimals: signal(0) },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(OptionsDropdownComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => TestBed.resetTestingModule());

  async function render(): Promise<void> {
    await fixture.whenStable();
  }

  function click(selector: string): void {
    (fixture.debugElement.query(By.css(selector)).nativeElement as HTMLButtonElement).click();
  }

  it('retains cloned actions by action id and emits changes from the native select filter', async () => {
    fixture.componentRef.setInput('debounceMs', 0);
    fixture.componentRef.setInput('actions', [
      { label: 'Exportar', icon: 'download', action: 'export' },
      { label: 'Imprimir', icon: 'printer', action: 'print' },
    ]);
    fixture.componentRef.setInput('filters', [{
      key: 'status', label: 'Estado', type: 'select',
      options: [{ value: 'open', label: 'Abierto' }, { value: 'closed', label: 'Cerrado' }],
    }]);
    const actionClick = jasmine.createSpy('actionClick');
    const filterChange = jasmine.createSpy('filterChange');
    component.actionClick.subscribe(actionClick);
    component.filterChange.subscribe(filterChange);
    await render();

    click('.actions-trigger');
    await render();
    const actionButton = fixture.debugElement.query(By.css('.action-item')).nativeElement as HTMLButtonElement;
    fixture.componentRef.setInput('actions', [
      { label: 'Exportar CSV', icon: 'download', action: 'export' },
      { label: 'Imprimir', icon: 'printer', action: 'print' },
    ]);
    await render();
    const refreshedButton = fixture.debugElement.query(By.css('.action-item')).nativeElement as HTMLButtonElement;
    expect(refreshedButton).toBe(actionButton);
    expect(refreshedButton.textContent).toContain('Exportar CSV');
    refreshedButton.click();
    expect(actionClick).toHaveBeenCalledOnceWith('export');

    click('.filters-trigger');
    await render();
    const select = fixture.debugElement.query(By.css('app-selector select')).nativeElement as HTMLSelectElement;
    select.selectedIndex = Array.from(select.options).findIndex((option) => option.textContent?.trim() === 'Cerrado');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    await render();
    expect(filterChange).toHaveBeenCalledWith({ status: 'closed' });
  });

  for (const [typed, shown, sent] of [
    ['50.000', '50.000', '50000'],
    ['50000', '50.000', '50000'],
    ['1.200.000', '1.200.000', '1200000'],
  ]) {
    it(`an amount typed as «${typed}» is sent as ${sent}`, async () => {
      fixture.componentRef.setInput('debounceMs', 0);
      fixture.componentRef.setInput('filters', [{ key: 'min_total', label: 'Valor desde', type: 'amount' }]);
      const filterChange = jasmine.createSpy('filterChange');
      component.filterChange.subscribe(filterChange);
      await render();
      click('.filters-trigger');
      await render();
      const field = fixture.debugElement.query(By.css('input[appCurrencyInput]')).nativeElement as HTMLInputElement;
      expect((fixture.debugElement.query(By.css('.filter-label')).nativeElement as HTMLLabelElement).htmlFor).toBe(field.id);
      field.dispatchEvent(new Event('focus'));
      field.value = typed;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      await render();
      expect(filterChange).toHaveBeenCalledWith({ min_total: sent });
      field.dispatchEvent(new Event('blur'));
      expect(field.value).toBe(shown);
    });
  }

  it('an applied amount reads with thousands separators', async () => {
    fixture.componentRef.setInput('adaptive', true);
    fixture.componentRef.setInput('filters', [{ key: 'min_total', label: 'Valor desde', type: 'amount' }]);
    fixture.componentRef.setInput('filterValues', { min_total: '50000' });
    await render();
    click('.filters-trigger');
    await render();
    expect(fixture.debugElement.query(By.css('.active-filter')).nativeElement.textContent).toContain('50.000');
  });

  it('associates same-key filter labels to distinct controls and exposes a clear aria-label', async () => {
    fixture.componentRef.setInput('filters', [{
      key: 'status', label: 'Estado', type: 'select',
      options: [{ value: 'open', label: 'Abierto' }],
    }]);
    fixture.componentRef.setInput('filterValues', { status: 'open' });
    const secondFixture = TestBed.createComponent(OptionsDropdownComponent);
    secondFixture.componentRef.setInput('filters', [{
      key: 'status', label: 'Estado', type: 'select',
      options: [{ value: 'open', label: 'Abierto' }],
    }]);
    try {
      await render();
      await secondFixture.whenStable();

      click('.filters-trigger');
      await render();
      const labelFor = (fixture.debugElement.query(By.css('.filter-label')).nativeElement as HTMLLabelElement).htmlFor;
      const selectId = (fixture.debugElement.query(By.css('app-selector select')).nativeElement as HTMLSelectElement).id;
      const clearButton = fixture.debugElement.query(By.css('.clear-filter-btn')).nativeElement as HTMLButtonElement;
      const clearAriaLabel = clearButton.getAttribute('aria-label');

      (secondFixture.debugElement.query(By.css('.filters-trigger')).nativeElement as HTMLButtonElement).click();
      await render();
      await secondFixture.whenStable();
      const secondLabelFor = (secondFixture.debugElement.query(By.css('.filter-label')).nativeElement as HTMLLabelElement).htmlFor;
      const secondSelectId = (secondFixture.debugElement.query(By.css('app-selector select')).nativeElement as HTMLSelectElement).id;

      expect(labelFor).toBe(selectId);
      expect(secondLabelFor).toBe(secondSelectId);
      expect(selectId).not.toBe(secondSelectId);
      expect(clearAriaLabel).toBe('Limpiar estado');
    } finally {
      secondFixture.destroy();
    }
  });

  it('renders a single action as a direct button that runs it without opening a menu', async () => {
    fixture.componentRef.setInput('actions', [
      { label: 'Nuevo Usuario', icon: 'plus', action: 'create', variant: 'primary' },
    ]);
    const actionClick = jasmine.createSpy('actionClick');
    component.actionClick.subscribe(actionClick);
    await render();

    const trigger = fixture.debugElement.query(By.css('.actions-trigger')).nativeElement as HTMLButtonElement;
    expect(trigger.textContent).toContain('Nuevo Usuario');
    expect(trigger.textContent).not.toContain('Acciones');
    expect(trigger.getAttribute('aria-label')).toBe('Nuevo Usuario');
    expect(trigger.hasAttribute('aria-haspopup')).toBeFalse();
    expect(fixture.debugElement.query(By.css('.chevron-icon'))).toBeNull();

    trigger.click();
    await render();
    expect(actionClick).toHaveBeenCalledOnceWith('create');
    expect(fixture.debugElement.query(By.css('.actions-dropdown'))).toBeNull();
  });

  it('switches back to the Acciones menu when actions grow to more than one', async () => {
    fixture.componentRef.setInput('actions', [{ label: 'Exportar', icon: 'download', action: 'export' }]);
    await render();
    expect(fixture.debugElement.query(By.css('.single-action-trigger'))).not.toBeNull();

    fixture.componentRef.setInput('actions', [
      { label: 'Exportar', icon: 'download', action: 'export' },
      { label: 'Imprimir', icon: 'printer', action: 'print' },
    ]);
    await render();
    expect(fixture.debugElement.query(By.css('.single-action-trigger'))).toBeNull();
    click('.actions-trigger');
    await render();
    expect(fixture.debugElement.queryAll(By.css('.action-item')).length).toBe(2);
  });

  it('renders a single action inside the Acciones menu when singleActionAsMenu is true', async () => {
    fixture.componentRef.setInput('actions', [{ label: 'Plantillas de etapas', icon: 'layers', action: 'templates' }]);
    fixture.componentRef.setInput('singleActionAsMenu', true);
    const actionClick = jasmine.createSpy('actionClick');
    component.actionClick.subscribe(actionClick);
    await render();

    expect(fixture.debugElement.query(By.css('.single-action-trigger'))).toBeNull();
    const trigger = fixture.debugElement.query(By.css('.actions-trigger')).nativeElement as HTMLButtonElement;
    expect(trigger.textContent).toContain('Acciones');
    expect(trigger.textContent).not.toContain('Plantillas de etapas');
    expect(trigger.getAttribute('aria-haspopup')).toBe('true');
    expect(fixture.debugElement.query(By.css('.actions-dropdown'))).toBeNull();

    trigger.click();
    await render();
    const items = fixture.debugElement.queryAll(By.css('.action-item'));
    expect(items.length).toBe(1);
    expect(items[0].nativeElement.textContent).toContain('Plantillas de etapas');

    items[0].nativeElement.click();
    await render();
    expect(actionClick).toHaveBeenCalledOnceWith('templates');
    expect(fixture.debugElement.query(By.css('.actions-dropdown'))).toBeNull();
  });

  it('keeps a disabled single action disabled', async () => {
    fixture.componentRef.setInput('actions', [
      { label: 'Exportar', icon: 'download', action: 'export', disabled: true },
    ]);
    await render();
    const trigger = fixture.debugElement.query(By.css('.actions-trigger')).nativeElement as HTMLButtonElement;
    expect(trigger.disabled).toBeTrue();
  });

  it('closes an open Acciones menu when actions drop to a single one', async () => {
    fixture.componentRef.setInput('actions', [
      { label: 'Exportar', icon: 'download', action: 'export' },
      { label: 'Imprimir', icon: 'printer', action: 'print' },
    ]);
    await render();
    click('.actions-trigger');
    await render();
    expect(fixture.debugElement.query(By.css('.actions-dropdown'))).not.toBeNull();

    fixture.componentRef.setInput('actions', [{ label: 'Exportar', icon: 'download', action: 'export' }]);
    await render();
    expect(fixture.debugElement.query(By.css('.actions-dropdown'))).toBeNull();
    expect(component.isActionsOpen()).toBeFalse();
  });

  it('counts restored filter values once their options arrive asynchronously', async () => {
    // El padre restaura los valores antes de que lleguen las opciones (HTTP):
    // el contador debe aparecer cuando lleguen, sin otro cambio de valores.
    fixture.componentRef.setInput('filters', []);
    fixture.componentRef.setInput('filterValues', { staff_ids: ['3'], status: 'confirmed' });
    await render();
    expect(component.activeFiltersCount()).toBe(0);

    fixture.componentRef.setInput('filters', [
      { key: 'staff_ids', label: 'Personal', type: 'multi-select', options: [{ value: '3', label: 'Ana' }] },
      { key: 'status', label: 'Estado', type: 'select', options: [{ value: 'confirmed', label: 'Confirmada' }] },
    ]);
    await render();

    expect(component.activeFiltersCount()).toBe(2);
    const badge = fixture.debugElement.query(By.css('.filters-trigger .filter-count-badge'));
    expect((badge.nativeElement as HTMLElement).textContent?.trim()).toBe('2');
  });
});
