import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { CrmCompactHeaderComponent, CrmHeaderFigure } from './crm-compact-header.component';

/** QUI-1348: the same low header for a screen without views and with long figures. */
describe('CrmCompactHeaderComponent', () => {
  const money = (open: string, weighted: string): CrmHeaderFigure[] => [
    { id: 'open', value: 128, label: 'abiertas' },
    { id: 'open-amount', value: open, label: 'abierto' },
    { id: 'weighted', value: weighted, label: 'ponderado', hint: 'Valor × probabilidad de la etapa', explained: true },
    { id: 'won', value: 34, label: 'ganadas' },
  ];
  let fixture: ComponentFixture<CrmCompactHeaderComponent>;
  let host: HTMLElement;

  // Karma also loads the raw CSS of other screens: out while measuring.
  let foreign: CSSStyleSheet[] = [];
  beforeEach(() => {
    foreign = Array.from(document.styleSheets).filter(
      (sheet) => !!sheet.href && !/\/styles[^/]*\.css/.test(sheet.href) && !sheet.disabled,
    );
    foreign.forEach((sheet) => (sheet.disabled = true));
  });
  afterEach(() => foreign.forEach((sheet) => (sheet.disabled = false)));

  async function render(width: number, figures: CrmHeaderFigure[]): Promise<void> {
    TestBed.configureTestingModule({
      imports: [CrmCompactHeaderComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
    fixture = TestBed.createComponent(CrmCompactHeaderComponent);
    host = fixture.nativeElement as HTMLElement;
    host.style.width = `${width}px`;
    host.style.maxWidth = 'none';
    fixture.componentRef.setInput('title', 'Pipeline');
    fixture.componentRef.setInput('icon', 'trending-up');
    fixture.componentRef.setInput('figures', figures);
    fixture.componentRef.setInput('wrapFigures', true);
    fixture.componentRef.setInput('actions', [
      { id: 'new', label: 'Nueva oportunidad', shortLabel: 'Nueva', icon: 'plus', variant: 'primary' },
    ]);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  const list = () => host.querySelector('[data-testid="crm-figures"]') as HTMLElement;

  for (const width of [344, 374]) {
    it(`${width} px: long amounts take a second line, whole, instead of being cut`, async () => {
      await render(width, money('$1.248.400.000', '$1.103.200.000'));
      const box = list().getBoundingClientRect();
      const items = Array.from(list().children);
      for (const item of items) {
        const figure = item.lastElementChild!.getBoundingClientRect();
        expect(figure.left).toBeGreaterThanOrEqual(box.left - 0.5);
        expect(figure.right).toBeLessThanOrEqual(box.right + 0.5);
      }
      const lines = new Set(items.map((item) => Math.round(item.getBoundingClientRect().top)));
      expect(lines.size).toBe(2);
      // The dot before the first figure of a line is out of sight.
      expect(items[0].firstElementChild!.getBoundingClientRect().right).toBeLessThanOrEqual(box.left + 0.5);
      expect(host.offsetHeight).toBeLessThanOrEqual(100);
    });
  }

  it('wide: title, figures and the named button in one row', async () => {
    await render(1000, money('$8.400.000', '$3.200.000'));
    expect(host.offsetHeight).toBeLessThanOrEqual(48);
    const button = host.querySelector('[data-action-id="new"]') as HTMLElement;
    expect(button.innerText.trim()).toBe('Nueva oportunidad');
    expect(host.querySelector('nav')).toBeNull();
  });

  it('the explained figure is reachable with the keyboard and shows its explanation', async () => {
    await render(374, money('$8.400.000', '$3.200.000'));
    const trigger = host.querySelector('[data-testid="figure-weighted"] button') as HTMLButtonElement;
    trigger.focus();
    await new Promise((resolve) => setTimeout(resolve, 350));
    const tip = Array.from(document.querySelectorAll<HTMLElement>('[role="tooltip"].visible'));
    expect(tip.map((el) => el.textContent!.trim())).toEqual(['Valor × probabilidad de la etapa']);
  });
});
