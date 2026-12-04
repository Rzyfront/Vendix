import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { ApiMissingListComponent } from './api-missing-list.component';

describe('ApiMissingListComponent (FQ2 · RQ2.5)', () => {
  function render(items: unknown[]) {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(ApiMissingListComponent);
    fixture.componentRef.setInput('items', items);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('pinta un ítem con enlace por cada pendiente', () => {
    const el = render([
      { code: 'NIT', message: 'Falta el NIT del emisor.', actionRoute: '/admin/settings/fiscal' },
      { code: 'RES', message: 'Falta la resolución de facturación.', actionRoute: '/admin/invoicing/resolutions' },
    ]);

    expect(el.textContent).toContain('Qué falta y cómo completarlo');
    const items = el.querySelectorAll('li');
    expect(items.length).toBe(2);
    const links = el.querySelectorAll('a');
    expect(links.length).toBe(2);
    expect(links[0].getAttribute('href')).toBe('/admin/settings/fiscal');
    expect(items[1].textContent).toContain('Falta la resolución de facturación.');
  });

  it('un pendiente sin ruta se pinta sin enlace', () => {
    const el = render([{ code: null, message: 'Falta algo.', actionRoute: null }]);
    expect(el.querySelectorAll('li').length).toBe(1);
    expect(el.querySelectorAll('a').length).toBe(0);
  });

  it('no pinta nada con la lista vacía', () => {
    expect(render([]).textContent?.trim()).toBe('');
  });
});
