import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { EmptyStateComponent } from './empty-state.component';

describe('EmptyStateComponent (FQ2 · RQ2.8)', () => {
  let fixture: ComponentFixture<EmptyStateComponent>;

  function create(inputs: Record<string, unknown> = {}) {
    for (const [key, value] of Object.entries(inputs)) {
      fixture.componentRef.setInput(key, value);
    }
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  function buttonWith(el: HTMLElement, text: string): HTMLButtonElement | undefined {
    return Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(text),
    );
  }

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    fixture = TestBed.createComponent(EmptyStateComponent);
  });

  describe('mode="empty" (retrocompatible)', () => {
    it('conserva el texto y la acción de siempre', () => {
      const el = create();
      expect(el.textContent).toContain('No hay datos');
      expect(el.textContent).toContain('No se encontraron registros.');
      expect(buttonWith(el, 'Crear Nuevo')).toBeTruthy();
    });

    it('la acción de crear emite actionClick', () => {
      const spy = jasmine.createSpy('action');
      fixture.componentInstance.actionClick.subscribe(spy);
      const el = create({ actionButtonText: 'Crear impuesto' });
      buttonWith(el, 'Crear impuesto')!.click();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('acepta acción secundaria y enlace de navegación', () => {
      const spy = jasmine.createSpy('secondary');
      fixture.componentInstance.secondaryActionClick.subscribe(spy);
      const el = create({
        secondaryActionText: 'Importar',
        linkLabel: 'Ir a configuración fiscal',
        linkRoute: '/admin/settings/fiscal',
      });

      buttonWith(el, 'Importar')!.click();
      expect(spy).toHaveBeenCalledTimes(1);
      const link = el.querySelector('a.empty-state-link') as HTMLAnchorElement;
      expect(link.textContent).toContain('Ir a configuración fiscal');
      expect(link.getAttribute('href')).toBe('/admin/settings/fiscal');
    });

    it('no pinta Reintentar ni Limpiar filtros', () => {
      const el = create();
      expect(buttonWith(el, 'Reintentar')).toBeUndefined();
      expect(buttonWith(el, 'Limpiar filtros')).toBeUndefined();
    });
  });

  describe('mode="filtered"', () => {
    it('dice que no hay resultados con estos filtros y limpia al pulsar', () => {
      const spy = jasmine.createSpy('clear');
      fixture.componentInstance.clearFilters.subscribe(spy);
      const el = create({ mode: 'filtered' });

      expect(el.textContent).toContain('No hay resultados con estos filtros');
      expect(el.textContent).not.toContain('No hay datos');
      expect(buttonWith(el, 'Crear Nuevo')).toBeUndefined();
      buttonWith(el, 'Limpiar filtros')!.click();
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('mode="error"', () => {
    it('nunca dice «No hay datos»: pinta Reintentar y emite retry', () => {
      const spy = jasmine.createSpy('retry');
      fixture.componentInstance.retry.subscribe(spy);
      const el = create({ mode: 'error' });

      expect(el.textContent).toContain('No pudimos cargar los datos');
      expect(el.textContent).not.toContain('No hay datos');
      expect(buttonWith(el, 'Crear Nuevo')).toBeUndefined();
      buttonWith(el, 'Reintentar')!.click();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('muestra el número de soporte en un 5xx', () => {
      const el = create({ mode: 'error', requestId: 'req-77', errorStatus: 500 });
      expect(
        el.querySelector('[data-testid="empty-state-support"]')?.textContent,
      ).toContain('req-77');
    });

    it('no muestra el número de soporte en un 4xx', () => {
      const el = create({ mode: 'error', requestId: 'req-77', errorStatus: 409 });
      expect(el.querySelector('[data-testid="empty-state-support"]')).toBeNull();
    });

    it('permite un mensaje propio del servidor', () => {
      const el = create({
        mode: 'error',
        title: 'No se pudieron cargar los asientos',
        description: 'El periodo fiscal no existe.',
      });
      expect(el.textContent).toContain('No se pudieron cargar los asientos');
      expect(el.textContent).toContain('El periodo fiscal no existe.');
    });
  });
});
