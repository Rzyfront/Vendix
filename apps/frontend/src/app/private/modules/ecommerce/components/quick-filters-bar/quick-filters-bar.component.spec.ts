import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { QuickFiltersBarComponent } from './quick-filters-bar.component';
import { CatalogService, Category } from '../../services/catalog.service';

const category = (id: number, name: string): Category => ({
  id,
  name,
  slug: name.toLowerCase(),
  description: null,
  image_url: null,
});

describe('QuickFiltersBarComponent (QUI-1292)', () => {
  let catalog: jasmine.SpyObj<CatalogService>;
  let router: jasmine.SpyObj<Router>;

  function setup(url = '/') {
    TestBed.configureTestingModule({
      imports: [QuickFiltersBarComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CatalogService, useValue: catalog },
        { provide: Router, useValue: router },
      ],
    });
    const fixture = TestBed.createComponent(QuickFiltersBarComponent);
    fixture.componentRef.setInput('current_url', url);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    catalog = jasmine.createSpyObj<CatalogService>('CatalogService', ['getCategories']);
    router = jasmine.createSpyObj<Router>('Router', ['navigate']);
    catalog.getCategories.and.returnValue(
      of({ success: true, data: [category(3, 'Bebidas'), category(5, 'Postres')] }),
    );
  });

  it('pide solo las categorías con productos visibles y las pinta en el orden recibido', () => {
    const fixture = setup();
    const el: HTMLElement = fixture.nativeElement;

    expect(catalog.getCategories).toHaveBeenCalledWith({ with_products: true });
    const pills = Array.from(el.querySelectorAll('[data-testid^="quick-filter-"]'));
    expect(pills.map((pill) => pill.textContent?.trim())).toEqual(['Bebidas', 'Postres']);
  });

  it('tocar «Bebidas» abre la vista de productos filtrada por Bebidas', () => {
    const fixture = setup();
    const el: HTMLElement = fixture.nativeElement;

    (el.querySelector('[data-testid="quick-filter-3"]') as HTMLButtonElement).click();

    expect(router.navigate).toHaveBeenCalledWith(['/catalog'], {
      queryParams: { category: 3 },
    });
  });

  it('marca la categoría que la persona ya está viendo', () => {
    const fixture = setup('/catalog?category_ids=5');
    const el: HTMLElement = fixture.nativeElement;

    const active = el.querySelector('.scrollable-tab--active');
    expect(active?.getAttribute('data-testid')).toBe('quick-filter-5');

    fixture.componentRef.setInput('current_url', '/');
    fixture.detectChanges();
    expect(el.querySelector('.scrollable-tab--active')).toBeNull();
  });

  it('mientras llegan las categorías reserva el mismo alto, sin píldoras que se puedan tocar', () => {
    const pending = new Subject<{ success: boolean; data: Category[] }>();
    catalog.getCategories.and.returnValue(pending);
    const fixture = setup();
    const el: HTMLElement = fixture.nativeElement;
    const placeholder = el.querySelector('[data-testid="quick-filters-placeholder"]') as HTMLElement;
    const reserved = placeholder.offsetHeight;

    expect(reserved).toBeGreaterThan(0);
    expect(placeholder.getAttribute('aria-hidden')).toBe('true');
    expect(el.querySelector('[data-testid^="quick-filter-"]')).toBeNull();

    pending.next({ success: true, data: [category(3, 'Bebidas')] });
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="quick-filters-placeholder"]')).toBeNull();
    const bar = el.querySelector('[data-testid="quick-filters-bar"]') as HTMLElement;
    expect(bar.offsetHeight).toBe(reserved);
  });

  it('sin categorías o con error no deja una fila vacía', () => {
    catalog.getCategories.and.returnValue(throwError(() => new Error('x')));
    const fixture = setup();

    expect(fixture.nativeElement.querySelector('[data-testid="quick-filters-bar"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('.quick-filters-bar')).toBeNull();
  });
});
