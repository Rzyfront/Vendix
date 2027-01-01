import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { IMPORT_STATUS_BADGE_LABELS } from '../../constants/copy/common';
import type { ImportScreenInfo } from '../../state/import-run-screen';
import { onImportScreen } from '../../pages/run/review/review.testing';
import { ImportsHeaderComponent } from './imports-header.component';

/** Como dueño que importa, en cualquier pantalla, quiero saber en qué paso voy sin que se repita el título. */
describe('ImportsHeader (u5-53)', () => {
  let fixture: ComponentFixture<ImportsHeaderComponent>;
  const el = (): HTMLElement => fixture.nativeElement;
  const flat = (node: Element | null): string => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const steps = (): (string | null)[] => Array.from(el().querySelectorAll('[data-step]')).map((item) => item.getAttribute('data-step'));

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    fixture = TestBed.createComponent(ImportsHeaderComponent);
    fixture.componentRef.setInput('tabs', [
      { id: 'new', label: 'Nueva importación', shortLabel: 'Nueva', icon: 'plus', route: '/new' },
      { id: 'history', label: 'Historial', icon: 'history', route: '/history' },
    ]);
    fixture.componentRef.setInput('activeTab', 'new');
    fixture.detectChanges();
  });
  const at = (step: number | null, pending = false): void => {
    fixture.componentRef.setInput('screen', { step, pending } as ImportScreenInfo);
    fixture.detectChanges();
  };

  it('sin paso (historial, cierres) no hay pasos ni línea', () => {
    expect(steps()).toEqual([]);
    at(null);
    expect(el().querySelector('[data-testid="step-now"]')).toBeNull();
  });

  it('dice el paso de ahora, en computador y en el teléfono, y lo que ya pasó', () => {
    at(1);
    expect(steps()).toEqual(['done', 'now', 'next', 'next']);
    expect(flat(el().querySelector('[aria-current="step"]'))).toContain('Revisar');
    expect(flat(el().querySelector('[data-testid="step-now"]'))).toBe('Paso 2 de 4 · Revisar');
  });

  it('«Listo» queda hecho al terminar, y sigue abierto con algo pendiente', () => {
    at(3);
    expect(steps()).toEqual(['done', 'done', 'done', 'done']);
    at(3, true);
    expect(steps()).toEqual(['done', 'done', 'done', 'now']);
    expect(el().querySelector('[data-testid="step-pending"]')).not.toBeNull();
  });

  it('«Con pendientes» también se lee en el teléfono (390 px) y en una pantalla mediana, sin cortarse', async () => {
    document.body.appendChild(el());
    fixture.componentRef.setInput('badge', { variant: 'warning', icon: 'alert-triangle', label: 'Cargada en parte' });
    at(1, true);
    const now = el().querySelector<HTMLElement>('[data-testid="step-now"]')!;
    expect(flat(now)).toBe('Paso 2 de 4 · Revisar Con pendientes');
    for (const width of [390, 1024]) {
      await onImportScreen(width, 844, () => {
        const row = el().querySelector<HTMLElement>('.header-row')!.getBoundingClientRect();
        const tabs = el().querySelector<HTMLElement>('nav')!.getBoundingClientRect();
        for (const part of now.querySelectorAll<HTMLElement>('span')) {
          const box = part.getBoundingClientRect();
          expect(box.width).withContext(`${width} ${flat(part)}`).toBeGreaterThan(0);
          expect(part.scrollWidth).withContext(`${width} ${flat(part)}`).toBeLessThanOrEqual(part.clientWidth + 1);
          expect(box.right).toBeLessThanOrEqual(tabs.left);
          expect(box.bottom).toBeLessThanOrEqual(row.bottom);
        }
      });
    }
    await onImportScreen(1440, 900, () => expect(now.getBoundingClientRect().width).toBe(0));
    at(1);
    expect(flat(now)).toBe('Paso 2 de 4 · Revisar');
  });

  it('en el teléfono (360 y 390 px) el estado se lee completo y nada se sale (u5-55)', async () => {
    document.body.appendChild(el());
    fixture.componentRef.setInput('tabs', [
      { id: 'new', label: 'Nueva importación', shortLabel: 'Nueva', icon: 'plus', route: '/new' },
      { id: 'history', label: 'Historial', icon: 'history', route: '/history' },
      { id: 'archive', label: 'Datos del sistema anterior', shortLabel: 'Anteriores', icon: 'archive', route: '/archive' },
    ]);
    const labels = [...Object.values(IMPORT_STATUS_BADGE_LABELS.needs_input), ...Object.values(IMPORT_STATUS_BADGE_LABELS.status)];
    for (const label of labels) {
      fixture.componentRef.setInput('badge', { variant: 'warning', icon: 'alert-triangle', label });
      at(1, true);
      for (const width of [360, 390]) {
        await onImportScreen(width, 844, () => {
          const row = el().querySelector<HTMLElement>('.header-row')!;
          const status = el().querySelector<HTMLElement>('[data-testid="run-status-phone"] span')!;
          const box = status.getBoundingClientRect();
          expect(flat(status)).toBe(label);
          expect(box.width).withContext(`${width} ${label}`).toBeGreaterThan(20);
          expect(status.scrollWidth).withContext(`${width} ${label}`).toBeLessThanOrEqual(status.clientWidth + 1);
          expect(box.right).withContext(`${width} ${label}`).toBeLessThanOrEqual(el().querySelector('nav')!.getBoundingClientRect().left);
          expect(box.bottom).withContext(`${width} ${label}`).toBeLessThanOrEqual(row.getBoundingClientRect().bottom);
          expect(row.scrollWidth).withContext(`${width} ${label}`).toBeLessThanOrEqual(row.clientWidth);
          expect(el().querySelector('[data-testid="run-status"]')!.getBoundingClientRect().width).toBe(0);
        });
      }
    }
    await onImportScreen(1024, 800, () => {
      expect(el().querySelector('[data-testid="run-status"]')!.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(el().querySelector('[data-testid="run-status-phone"]')!.getBoundingClientRect().width).toBe(0);
    });
    // Every status at two widths: a slow machine needs more than the 5 s by default.
  }, 30_000);

  it('las dos secciones se recorren con flechas, Inicio y Fin, y la flecha atrás avisa', () => {
    document.body.appendChild(el());
    const tab = (id: string): HTMLElement => el().querySelector(`[data-tab-id="${id}"]`)!;
    const press = (key: string): void => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    };
    expect(tab('new').getAttribute('aria-selected')).toBe('true');
    expect(tab('history').tabIndex).toBe(-1);
    tab('new').focus();
    press('ArrowRight');
    expect(document.activeElement).toBe(tab('history'));
    press('ArrowRight');
    expect(document.activeElement).toBe(tab('new'));
    press('End');
    expect(document.activeElement).toBe(tab('history'));
    press('Home');
    expect(document.activeElement).toBe(tab('new'));

    const back = jasmine.createSpy('back');
    fixture.componentInstance.back.subscribe(back);
    el().querySelector<HTMLButtonElement>('app-button button')!.click();
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('con pasos y las tres secciones nada se encima a 1280 px; sin pasos se lee el nombre de las tres (u6-05)', async () => {
    document.body.appendChild(el());
    fixture.componentRef.setInput('tabs', [
      { id: 'new', label: 'Nueva importación', shortLabel: 'Nueva', icon: 'plus', route: '/new' },
      { id: 'history', label: 'Historial', icon: 'history', route: '/history' },
      { id: 'archive', label: 'Datos del sistema anterior', shortLabel: 'Anteriores', icon: 'archive', route: '/archive' },
    ]);
    const name = (): number => el().querySelector('[data-tab-id="archive"] span')!.getBoundingClientRect().width;
    at(1);
    await onImportScreen(1280, 800, () => {
      expect(name()).toBe(0);
      const steps = el().querySelector('ol')!.getBoundingClientRect();
      expect(steps.right).toBeLessThanOrEqual(el().querySelector('nav')!.getBoundingClientRect().left);
    });
    at(null);
    await onImportScreen(1280, 800, () => expect(name()).toBeGreaterThan(0));
  });
});
