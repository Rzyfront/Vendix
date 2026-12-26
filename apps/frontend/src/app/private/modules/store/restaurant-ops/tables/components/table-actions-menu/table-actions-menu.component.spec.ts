import { OverlayContainer } from '@angular/cdk/overlay';
import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import type { TableAction } from '../../utils/table-actions.util';
import { TableActionsMenuComponent } from './table-actions-menu.component';

const ACTIONS: TableAction[] = [
  { id: 'pay', label: 'Cobrar', icon: 'credit-card' },
  { id: 'fire', label: 'Enviar todo a cocina', icon: 'chef-hat' },
  { id: 'close', label: 'Cerrar mesa', icon: 'lock', danger: true },
];

describe('TableActionsMenuComponent (QUI-1389)', () => {
  let fixture: ComponentFixture<TableActionsMenuComponent>;
  let anchor: HTMLButtonElement;
  let chosen: string[];
  let dismissed: number;
  const panel = () => document.querySelector<HTMLElement>('[data-testid="table-actions-menu"]')!;
  const items = () => Array.from(panel().querySelectorAll<HTMLElement>('[role="menuitem"]'));
  const key = (name: string) =>
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));

  async function open(opts: { phone?: boolean; left?: string; top?: string; loading?: boolean } = {}): Promise<void> {
    const real = window.matchMedia.bind(window);
    spyOn(window, 'matchMedia').and.callFake((query: string) =>
      query === '(max-width: 767px)' ? ({ matches: opts.phone === true } as MediaQueryList) : real(query),
    );
    await TestBed.configureTestingModule({
      imports: [TableActionsMenuComponent],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();
    anchor = document.createElement('button');
    Object.assign(anchor.style, {
      position: 'fixed', width: '10px', height: '10px', left: opts.left ?? '40px', top: opts.top ?? '40px',
    });
    document.body.appendChild(anchor);
    fixture = TestBed.createComponent(TableActionsMenuComponent);
    fixture.componentRef.setInput('anchor', anchor);
    fixture.componentRef.setInput('label', 'Mesa 4');
    fixture.componentRef.setInput('actions', opts.loading ? [] : ACTIONS);
    fixture.componentRef.setInput('loading', opts.loading === true);
    chosen = [];
    dismissed = 0;
    fixture.componentInstance.chosen.subscribe((id) => chosen.push(id));
    fixture.componentInstance.dismissed.subscribe(() => dismissed++);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  afterEach(() => {
    fixture?.destroy();
    anchor?.remove();
    TestBed.inject(OverlayContainer).ngOnDestroy();
  });

  it('se abre fuera del plano, con el foco en la primera acción', async () => {
    await open();
    expect((fixture.nativeElement as HTMLElement).contains(panel())).toBeFalse();
    expect(panel().querySelector('[role="menu"]')!.getAttribute('aria-label')).toBe('Opciones de Mesa 4');
    expect(items().map((i) => i.dataset['action'])).toEqual(['pay', 'fire', 'close']);
    expect(document.activeElement).toBe(items()[0]);
  });

  it('elegir una opción la avisa', async () => {
    await open();
    items()[0].click();
    expect(chosen).toEqual(['pay']);
  });

  it('mientras se espera la cuenta lo dice, y al llegar enfoca la primera opción', async () => {
    await open({ loading: true });
    expect(items()).toEqual([]);
    expect(panel().querySelector('[role="status"]')!.textContent).toContain('Cargando opciones');
    const menu = panel().querySelector('[role="menu"]')!;
    expect(menu.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(menu);
    fixture.componentRef.setInput('loading', false);
    fixture.componentRef.setInput('actions', ACTIONS);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(panel().querySelector('[role="status"]')).toBeNull();
    expect(menu.getAttribute('aria-busy')).toBe('false');
    expect(document.activeElement).toBe(items()[0]);
  });

  it('mientras carga, Tab lo cierra y devuelve el foco al «⋯»', async () => {
    await open({ loading: true });
    key('Tab');
    expect(dismissed).toBe(1);
    expect(document.activeElement).toBe(anchor);
  });

  it('si desaparece la opción enfocada, el foco pasa a la primera que queda', async () => {
    await open();
    fixture.componentRef.setInput('actions', ACTIONS.slice(1));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.activeElement).toBe(items()[0]);
    expect(items()[0].dataset['action']).toBe('fire');
  });

  it('mientras se consulta la cuenta no se elige otra acción', async () => {
    await open();
    fixture.componentRef.setInput('busyId', 'pay');
    fixture.detectChanges();
    items()[2].click();
    expect(chosen).toEqual([]);
  });

  it('se recorre con el teclado y Escape devuelve el foco al «⋯»', async () => {
    await open();
    key('ArrowDown');
    expect(document.activeElement).toBe(items()[1]);
    key('End');
    expect(document.activeElement).toBe(items()[2]);
    key('ArrowDown');
    expect(document.activeElement).toBe(items()[0]);
    key('ArrowUp');
    expect(document.activeElement).toBe(items()[2]);
    key('Escape');
    expect(dismissed).toBe(1);
    expect(document.activeElement).toBe(anchor);
  });

  it('tocar fuera lo cierra una sola vez', async () => {
    await open();
    document.querySelector<HTMLElement>('.cdk-overlay-backdrop')!.click();
    fixture.destroy();
    expect(dismissed).toBe(1);
  });

  for (const [name, left, top] of [
    ['arriba a la izquierda', '0px', '0px'],
    ['abajo a la derecha', 'calc(100vw - 10px)', 'calc(100vh - 10px)'],
  ]) {
    it(`no se corta con la mesa pegada al borde (${name})`, async () => {
      await open({ left, top });
      const rect = panel().getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(0);
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.right).toBeLessThanOrEqual(document.documentElement.clientWidth);
      expect(rect.bottom).toBeLessThanOrEqual(document.documentElement.clientHeight);
    });
  }

  it('al llegar la cuenta el menú crece y se reubica: «Cerrar mesa» sigue a la vista', async () => {
    await open({ top: 'calc(100vh - 260px)' });
    const short = panel().getBoundingClientRect();
    expect(short.top).toBeGreaterThan(anchor.getBoundingClientRect().top);
    const full: TableAction[] = Array.from({ length: 11 }, (_, i) => ({
      id: `a${i}`, label: `Acción ${i}`, icon: 'plus',
    }));
    fixture.componentRef.setInput('actions', [...full, ACTIONS[2]]);
    fixture.detectChanges();
    await fixture.whenStable();
    const rect = panel().getBoundingClientRect();
    expect(rect.height).toBeGreaterThan(short.height);
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.bottom).toBeLessThanOrEqual(document.documentElement.clientHeight);
  });

  it('en celular es una hoja pegada abajo', async () => {
    await open({ phone: true });
    expect(document.querySelector('.cdk-overlay-dark-backdrop')).not.toBeNull();
    expect(Math.abs(panel().getBoundingClientRect().bottom - window.innerHeight)).toBeLessThan(2);
  });
});
