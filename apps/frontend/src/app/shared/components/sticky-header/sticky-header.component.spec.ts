import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { By } from '@angular/platform-browser';
import { StickyHeaderComponent } from './sticky-header.component';

describe('StickyHeaderComponent action identity and accessibility', () => {
  let fixture: ComponentFixture<StickyHeaderComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [StickyHeaderComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    }).compileComponents();
    fixture = TestBed.createComponent(StickyHeaderComponent);
    fixture.componentRef.setInput('title', 'Contratos');
  });

  afterEach(() => TestBed.resetTestingModule());

  async function render(): Promise<void> {
    await fixture.whenStable();
  }

  it('retains an action button for cloned action inputs and updates its state and accessible label', async () => {
    fixture.componentRef.setInput('actions', [{
      id: 'save', label: 'Guardar', variant: 'primary', icon: 'save',
    }]);
    await render();
    const button = fixture.debugElement.query(By.css('app-button button')).nativeElement;

    fixture.componentRef.setInput('actions', [{
      id: 'save', label: 'Guardar cambios', variant: 'primary', icon: 'save',
      disabled: true, loading: true,
    }]);
    await render();

    const refreshedButton = fixture.debugElement.query(By.css('app-button button')).nativeElement;
    expect(refreshedButton).toBe(button);
    expect(button.getAttribute('aria-label')).toBe('Guardar cambios');
    expect(button.disabled).toBeTrue();
    expect(button.querySelector('svg.animate-spin')).not.toBeNull();
  });

  it('shows the action title as a tooltip only when the action has one', async () => {
    fixture.componentRef.setInput('actions', [
      { id: 'save', label: 'Guardar', variant: 'primary', disabled: true, title: 'No hay cambios por guardar.' },
      { id: 'test', label: 'Probar', variant: 'outline' },
    ]);
    await render();

    const hosts = fixture.debugElement.queryAll(By.css('app-button')).map((el) => el.nativeElement as HTMLElement);
    expect(hosts[0].getAttribute('title')).toBe('No hay cambios por guardar.');
    expect(hosts[1].hasAttribute('title')).toBeFalse();
  });

  it('exposes the back button accessible name on the native button', async () => {
    fixture.componentRef.setInput('showBackButton', true);
    await render();

    const backButton = fixture.debugElement.query(By.css('app-button button')).nativeElement;
    expect(backButton.getAttribute('aria-label')).toBe('Volver');
  });

  // QUI-1014 — the order state pill uses the shared app-badge when a variant is given.
  it('renders the shared app-badge pill (theme tokens, 12 px, icon) when badgeVariant is set', async () => {
    fixture.componentRef.setInput('badgeText', 'Entregada');
    fixture.componentRef.setInput('badgeColor', 'green');
    fixture.componentRef.setInput('badgeVariant', 'info');
    fixture.componentRef.setInput('badgeIcon', 'receipt');
    await render();

    const wrapper = fixture.debugElement.query(By.css('[data-testid="sticky-header-badge"]'));
    expect(wrapper).not.toBeNull();
    // Same responsive wrapper as the legacy badge, so pages that force it on mobile keep it.
    expect(wrapper.nativeElement.classList).toContain('md:flex');
    const pill = wrapper.query(By.css('app-badge span.rounded-full')).nativeElement as HTMLElement;
    expect(pill.className).toContain('bg-blue-100');
    expect(pill.className).toContain('text-blue-800');
    expect(pill.className).toContain('text-xs');
    expect(pill.textContent?.trim()).toBe('Entregada');
    expect(wrapper.query(By.css('app-icon'))).not.toBeNull();
    // badgeColor is ignored: no legacy 9 px badge next to it.
    expect(fixture.nativeElement.querySelector('.text-\\[9px\\]')).toBeNull();
  });

  it('keeps the legacy badge untouched when no badgeVariant is given', async () => {
    fixture.componentRef.setInput('badgeText', 'Activo');
    fixture.componentRef.setInput('badgeColor', 'green');
    await render();

    expect(fixture.debugElement.query(By.css('[data-testid="sticky-header-badge"]'))).toBeNull();
    const legacy = fixture.nativeElement.querySelector('.text-\\[9px\\]') as HTMLElement;
    expect(legacy.textContent?.trim()).toBe('Activo');
    expect(legacy.parentElement?.className).toContain('bg-green-100');
  });

  it('hides the badge below 768 px by default and shows it there with badgeOnMobile', async () => {
    fixture.componentRef.setInput('badgeText', 'Sin guardar');
    await render();
    const badge = () =>
      fixture.nativeElement.querySelector('[data-testid="sticky-header-badge-legacy"]') as HTMLElement;
    expect(badge().classList).toContain('hidden');
    expect(badge().classList).toContain('md:flex');

    fixture.componentRef.setInput('badgeOnMobile', true);
    await render();
    expect(badge().classList).not.toContain('hidden');
    expect(badge().classList).toContain('flex');
  });

  // QUI-1551 — como tendero en celular, quiero leer el título completo con su estado debajo.
  it('stacks the badge under a smaller title on phones and keeps them on one row from 768 px', async () => {
    const frame = window.frameElement as HTMLElement | null;
    fixture.componentRef.setInput('title', 'Orden #POS-2026-0304');
    fixture.componentRef.setInput('badgeText', 'Completada');
    fixture.componentRef.setInput('badgeVariant', 'success');
    fixture.componentRef.setInput('badgeOnMobile', true);
    await render();
    const title = fixture.nativeElement.querySelector('.sticky-header-title') as HTMLElement;
    const row = title.parentElement!;
    expect(row.classList).toContain('flex-col');
    expect(row.classList).toContain('md:flex-row');
    expect(title.classList).toContain('text-sm');
    expect(title.classList).toContain('md:text-lg');
    if (!frame) return;
    const width = frame.style.width;
    frame.style.width = '390px';
    try {
      const badge = row.querySelector('[data-testid="sticky-header-badge"]') as HTMLElement;
      expect(badge.getBoundingClientRect().top).toBeGreaterThanOrEqual(title.getBoundingClientRect().bottom);
      expect(getComputedStyle(title).whiteSpace).toBe('normal');
    } finally {
      frame.style.width = width;
    }
  });

  describe('keyboard navigation of the main tabs (H20)', () => {
    const tabs = [
      { id: 'a', label: 'Uno' },
      { id: 'b', label: 'Dos', disabled: true },
      { id: 'c', label: 'Tres' },
      { id: 'd', label: 'Cuatro' },
    ];

    async function press(key: string): Promise<string[]> {
      fixture.componentRef.setInput('tabs', tabs);
      fixture.componentRef.setInput('activeTab', 'c');
      await render();
      const emitted: string[] = [];
      fixture.componentInstance.tabChanged.subscribe((id) => emitted.push(id));
      const nav = fixture.nativeElement.querySelector('[role="tablist"]') as HTMLElement;
      nav.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      return emitted;
    }

    it('keeps only the active tab in the Tab order', async () => {
      await press('Shift');
      const tabIndexes = Array.from(
        fixture.nativeElement.querySelectorAll('[role="tab"]') as NodeListOf<HTMLElement>,
      ).map((el) => el.getAttribute('tabindex'));
      expect(tabIndexes).toEqual(['-1', '-1', '0', '-1']);
    });

    it('ArrowRight and ArrowLeft move to the next and previous enabled tab, wrapping around', async () => {
      expect(await press('ArrowRight')).toEqual(['d']);
      expect(await press('ArrowLeft')).toEqual(['a']);
    });

    it('Home and End jump to the first and last enabled tab', async () => {
      expect(await press('Home')).toEqual(['a']);
      expect(await press('End')).toEqual(['d']);
    });

    it('ignores any other key', async () => {
      expect(await press('x')).toEqual([]);
    });
  });
});
