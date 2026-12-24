import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { InboxFigure, InboxHeaderComponent } from './inbox-header.component';

/** QUI-1338: title, views, figures and actions in one or two low rows. */
describe('InboxHeaderComponent', () => {
  const figures: InboxFigure[] = [
    { id: 'open', value: 12, label: 'abiertas', clickable: true, active: true, hint: 'Ver las conversaciones abiertas' },
    { id: 'unassigned', value: 3, label: 'sin asignar', clickable: true },
    { id: 'mine', value: 2, label: 'mías', clickable: true },
    { id: 'unread', value: 5, label: 'sin leer' },
  ];
  let fixture: ComponentFixture<InboxHeaderComponent>;
  let host: HTMLElement;

  /**
   * Karma also loads the raw CSS of other screens (`.flex { width: 100% }` of
   * the orders list), which the app scopes to its component: out while measuring.
   */
  let foreign: CSSStyleSheet[] = [];
  beforeEach(() => {
    foreign = Array.from(document.styleSheets).filter(
      (sheet) => !!sheet.href && !/\/styles[^/]*\.css/.test(sheet.href) && !sheet.disabled,
    );
    foreign.forEach((sheet) => (sheet.disabled = true));
  });
  afterEach(() => foreign.forEach((sheet) => (sheet.disabled = false)));

  async function render(width: number, minimal = false): Promise<void> {
    TestBed.configureTestingModule({
      imports: [InboxHeaderComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
    fixture = TestBed.createComponent(InboxHeaderComponent);
    host = fixture.nativeElement as HTMLElement;
    host.style.width = `${width}px`;
    host.style.maxWidth = 'none';
    fixture.componentRef.setInput('view', 'conversations');
    fixture.componentRef.setInput('figures', figures);
    fixture.componentRef.setInput('connection', { label: 'En vivo', live: true });
    fixture.componentRef.setInput('minimal', minimal);
    fixture.componentRef.setInput('summary', '5 sin leer');
    fixture.componentRef.setInput('actions', [
      { id: 'quick-replies', label: 'Respuestas rápidas', variant: 'outline', icon: 'message-square' },
      { id: 'email-settings', label: 'Ajustes de correo', variant: 'outline', icon: 'settings' },
      { id: 'refresh', label: 'Actualizar', variant: 'outline', icon: 'refresh-cw' },
    ]);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  const el = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  const top = (element: Element) => Math.round(element.getBoundingClientRect().top);

  it('phone: at most two low rows, with every figure in one line and nothing overflowing', async () => {
    await render(380);
    expect(host.offsetHeight).toBeLessThanOrEqual(84);
    const items = Array.from(el('inbox-figures').children);
    expect(new Set(items.map(top)).size).toBe(1);
    expect(el('inbox-header').scrollWidth).toBeLessThanOrEqual(380);
    expect(el('inbox-figures').scrollWidth).toBeLessThanOrEqual(el('inbox-figures').clientWidth);
  });

  it('wide: everything in one row, without cutting a figure', async () => {
    // 62rem, the narrowest pane with one row.
    await render(62 * parseFloat(getComputedStyle(document.documentElement).fontSize));
    expect(host.offsetHeight).toBeLessThanOrEqual(48);
    expect(el('inbox-figures').scrollWidth).toBeLessThanOrEqual(el('inbox-figures').clientWidth);
  });

  it('the figures that filter are real buttons; the rest is text', async () => {
    await render(380);
    const pressed: string[] = [];
    fixture.componentInstance.figureClicked.subscribe((id) => pressed.push(id));
    const buttons = Array.from(el('inbox-figures').querySelectorAll('button'));
    expect(buttons.length).toBe(3);
    for (const button of buttons) {
      button.focus();
      expect(document.activeElement).toBe(button);
      button.click();
    }
    expect(pressed).toEqual(['open', 'unassigned', 'mine']);
    expect(buttons.map((b) => b.getAttribute('aria-current'))).toEqual(['true', null, null]);
    expect(el('figure-unread').querySelector('button')).toBeNull();
    expect(el('figure-unread').textContent?.replace(/\s+/g, ' ').trim()).toBe('·5 sin leer');
  });

  it('the views are links and the actions are named icons', async () => {
    await render(380);
    expect(el('inbox-view-conversations').getAttribute('aria-current')).toBe('page');
    expect(el('inbox-view-emails').getAttribute('href')).toBe('/admin/customers/inbox/emails');
    const clicked: string[] = [];
    fixture.componentInstance.actionClicked.subscribe((id) => clicked.push(id));
    const actions = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-action-id]'));
    expect(actions.map((a) => a.getAttribute('aria-label'))).toEqual([
      'Respuestas rápidas',
      'Ajustes de correo',
      'Actualizar',
    ]);
    actions[2].click();
    expect(clicked).toEqual(['refresh']);
  });

  it('with a chat open only a thin line stays, with the unread count and the connection', async () => {
    await render(380, true);
    const thin = el('inbox-header-minimal');
    expect(thin.textContent?.replace(/\s+/g, ' ').trim()).toBe('Bandeja · 5 sin leer En vivo');
    // Karma's window is below lg, like a phone.
    if (window.innerWidth < 1024) {
      expect(getComputedStyle(el('inbox-header')).display).toBe('none');
      expect(host.offsetHeight).toBeLessThanOrEqual(24);
    }
  });
});
