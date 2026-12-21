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
 * Hotfix 21-dic (Rafael): los botones tipo «Ver todas» de la tienda en línea
 * son SÓLIDOS con el color de la tienda (variante `primary` de app-button,
 * `bg-[var(--color-primary)]`), nunca outline, ghost ni fondo blanco.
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
    { name: 'categorías', component: CategoriesShowcaseComponent },
    { name: 'marcas', component: BrandsShowcaseComponent },
  ] as const;

  for (const { name, component } of cases) {
    it(`${name}: «Ver todas» usa la variante sólida y lleva al catálogo`, async () => {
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
      expect(inner.textContent).toContain('Ver todas');

      const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      inner.click();
      expect(navigate).toHaveBeenCalledWith(['/catalog']);
    });
  }
});
