import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { CatalogService } from '../services/catalog.service';
import { BrandsShowcaseComponent } from './brands-showcase/brands-showcase.component';
import { CategoriesShowcaseComponent } from './categories-showcase/categories-showcase.component';

/**
 * Los botones «Ver todo» (categorías) y «Ver todas» (marcas) de la tienda en línea
 * son SÓLIDOS con el color de la tienda (variante `primary` de app-button,
 * `bg-[var(--color-primary)]`), nunca outline, ghost ni fondo blanco.
 *
 * La flecha va por la propiedad del botón
 * (`slot="icon"` + `iconPosition="right"`), no metida como texto.
 */
describe('Tienda en línea — botones «Ver todas» sólidos', () => {
  const catalog = {
    getCategories: () => of({ success: true, data: [{ id: 1, name: 'Bebidas', slug: 'bebidas' }] }),
    getBrands: () => of({ success: true, data: [{ id: 1, name: 'Acme', slug: 'acme' }] }),
  };

  const setup = () =>
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CatalogService, useValue: catalog },
      ],
    });

  const cases = [
    {
      name: 'categorías',
      component: CategoriesShowcaseComponent,
      label: 'Ver todo',
      // QUI-1335: abre los productos con todas las categorías arriba.
      target: [['/catalog'], { queryParams: { view: 'categories' } }],
    },
    {
      name: 'marcas',
      component: BrandsShowcaseComponent,
      label: 'Ver todas',
      target: [['/catalog']],
    },
  ] as const;

  for (const { name, component, label, target } of cases) {
    it(`${name}: «${label}» usa la variante sólida y lleva al catálogo`, async () => {
      setup();
      const fixture = TestBed.createComponent<object>(component);
      await fixture.whenStable();

      const btn = fixture.debugElement.query(By.css('[data-testid="see-all-btn"]'));
      expect(btn).withContext(name).not.toBeNull();
      expect((btn.componentInstance as ButtonComponent).variant()).toBe('primary');
      const inner = (btn.nativeElement as HTMLElement).querySelector('button')!;
      expect(inner.className).toContain('bg-[var(--color-primary)]');
      expect(inner.className).toContain('text-[var(--color-text-on-primary)]');
      expect(inner.className).not.toContain('btn-outline-border');
      expect(inner.textContent).toContain(label);

      // La flecha va en el slot de icono del botón, a la derecha del texto.
      const host = btn.nativeElement as HTMLElement;
      expect((btn.componentInstance as ButtonComponent).iconPosition()).toBe('right');
      expect(host.classList).toContain('icon-right');
      const iconSlot = host.querySelector('.btn-icon')!;
      expect(iconSlot.querySelector('app-icon')).withContext(name).not.toBeNull();
      expect(host.querySelector('.btn-text app-icon')).withContext(name).toBeNull();
      expect(getComputedStyle(iconSlot).order).toBe('1');

      // Texto y flecha en UNA línea, también en un hueco
      // estrecho (la flecha no baja a una segunda línea).
      host.style.width = '90px';
      const content = host.querySelector<HTMLElement>('.btn-content')!;
      expect(getComputedStyle(content).flexWrap).toBe('nowrap');
      expect(getComputedStyle(content).whiteSpace).toBe('nowrap');
      const text = host.querySelector('.btn-text')!.getBoundingClientRect();
      const icon = iconSlot.getBoundingClientRect();
      expect(icon.left).withContext(name).toBeGreaterThanOrEqual(text.right - 1);
      expect(Math.abs(icon.top + icon.height / 2 - (text.top + text.height / 2)))
        .withContext(name)
        .toBeLessThan(4);
      host.style.width = '';

      const navigate: jasmine.Spy = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      inner.click();
      expect(navigate).toHaveBeenCalledOnceWith(...target);
    });
  }
});
