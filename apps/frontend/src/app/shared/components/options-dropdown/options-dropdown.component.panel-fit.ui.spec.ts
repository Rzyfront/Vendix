import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { OptionsDropdownComponent } from './options-dropdown.component';

/**
 * QUI-853 — between 641 and 1023 px the panel is anchored to the left edge of
 * the triggers and is at least 14rem wide, so a trigger near the right edge of
 * the screen pushes the panel off-screen. `panelFit` (opt-in, used by the
 * reports) re-anchors it to the right edge and caps its width to the viewport.
 *
 * The viewport is simulated by stubbing `window.innerWidth` and the container
 * rect; the real pixel layout at 769-960 px needs a browser at that width.
 */
describe('OptionsDropdownComponent panelFit (QUI-853)', () => {
  let fixture: ComponentFixture<OptionsDropdownComponent>;

  function stubViewport(width: number, rect: { left: number; right: number }): void {
    spyOnProperty(window, 'innerWidth', 'get').and.returnValue(width);
    spyOn(
      fixture.componentInstance.dropdownContainer().nativeElement,
      'getBoundingClientRect',
    ).and.returnValue({
      left: rect.left,
      right: rect.right,
      width: rect.right - rect.left,
      top: 0,
      bottom: 44,
      height: 44,
      x: rect.left,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
  }

  async function openFilters(): Promise<HTMLElement> {
    fixture.componentInstance.toggleFiltersDropdown();
    await fixture.whenStable();
    return fixture.nativeElement.querySelector('.filters-dropdown') as HTMLElement;
  }

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OptionsDropdownComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    fixture = TestBed.createComponent(OptionsDropdownComponent);
    fixture.componentRef.setInput('filters', [
      { key: 'view', type: 'select', label: 'Vista', options: [{ value: 'a', label: 'A' }] },
    ]);
    fixture.componentRef.setInput('actions', [
      { action: 'refresh', label: 'Actualizar', icon: 'refresh-cw' },
      { action: 'export', label: 'Exportar', icon: 'download' },
    ]);
    await fixture.whenStable();
  });

  afterEach(() => TestBed.resetTestingModule());

  it('anchors the panel to the right and caps it to the viewport when it does not fit (860 px)', async () => {
    fixture.componentRef.setInput('panelFit', true);
    await fixture.whenStable();
    stubViewport(860, { left: 740, right: 836 });

    const panel = await openFilters();

    expect(panel.classList).toContain('panel-align-end');
    expect(panel.style.maxWidth).toBe('828px');
  });

  it('keeps the left anchor when the panel fits to the right of the triggers', async () => {
    fixture.componentRef.setInput('panelFit', true);
    await fixture.whenStable();
    stubViewport(900, { left: 100, right: 196 });

    const panel = await openFilters();

    expect(panel.classList).not.toContain('panel-align-end');
    expect(panel.style.maxWidth).toBe('792px');
  });

  it('also fits the Acciones panel', async () => {
    fixture.componentRef.setInput('panelFit', true);
    await fixture.whenStable();
    stubViewport(860, { left: 740, right: 836 });

    fixture.componentInstance.toggleActionsDropdown();
    await fixture.whenStable();
    const panel = fixture.nativeElement.querySelector('.actions-dropdown') as HTMLElement;

    expect(panel.classList).toContain('panel-align-end');
  });

  it('leaves desktop (>= 1024 px) untouched', async () => {
    fixture.componentRef.setInput('panelFit', true);
    await fixture.whenStable();
    stubViewport(1280, { left: 1180, right: 1276 });

    const panel = await openFilters();

    expect(panel.classList).not.toContain('panel-align-end');
    expect(panel.style.maxWidth).toBe('');
  });

  it('keeps the previous anchoring when panelFit is not set (default)', async () => {
    stubViewport(860, { left: 740, right: 836 });

    const panel = await openFilters();

    expect(fixture.componentInstance.panelFit()).toBeFalse();
    expect(panel.classList).not.toContain('panel-align-end');
    expect(panel.style.maxWidth).toBe('');
  });
});
