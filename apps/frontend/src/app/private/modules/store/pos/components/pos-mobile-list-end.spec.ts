import {
  Component,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { of, throwError } from 'rxjs';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { DialogService, ToastService } from '../../../../../shared/components';
import {
  CurrencyFormatService,
  CurrencyPipe,
} from '../../../../../shared/pipes/currency';
import { CategoriesService } from '../../products/services/categories.service';
import { SerialNumbersService } from '../../serial-numbers/services/serial-numbers.service';
import { PosApiService } from '../services/pos-api.service';
import { PosCartService } from '../services/pos-cart.service';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { PosProductOptionsService } from '../services/pos-product-options.service';
import { PosProductSortPreferenceService } from '../services/pos-product-sort-preference.service';
import { PosProductService } from '../services/pos-product.service';
import { PosRestaurantIntegrationService } from '../services/pos-restaurant-integration.service';
import {
  PIECE_SALE_UNIT,
  PosSaleUnitService,
} from '../services/pos-sale-unit.service';
import { PosScaleService } from '../services/pos-scale.service';
import { PosMobileFooterComponent } from './pos-mobile-footer.component';
import { PosProductSelectionComponent } from './pos-product-selection.component';

/** Mismo reparto que `PosComponent` en celular: lista arriba y barra al pie. */
@Component({
  standalone: true,
  imports: [PosMobileFooterComponent],
  template: `
    <div
      style="display: flex; flex-direction: column; overflow: hidden; height: 640px; width: 390px"
    >
      <div id="list" style="flex: 1 1 0%; min-height: 0; overflow-y: auto">
        @for (n of products; track n) {
          <div class="product" style="height: 72px">{{ n }}</div>
        }
      </div>
      <app-pos-mobile-footer
        [itemCount]="1"
        [isQuotationMode]="quotation()"
        [readyToPayOrder]="ready()"
      />
    </div>
  `,
})
class PhoneScreenComponent {
  readonly products = Array.from({ length: 35 }, (_, i) => i + 1);
  readonly quotation = signal(false);
  readonly ready = signal<unknown>(null);
}

/**
 * QUI-1534 · Como cajero en el celular, quiero ver todos los productos hasta el
 * final de la lista, para poder escoger el último.
 */
describe('POS en celular — final de la lista de productos (QUI-1534)', () => {
  const frame = window.frameElement as HTMLElement | null;
  const frameWidth = frame?.style.width ?? '';

  // La barra solo existe por debajo de 1024 px.
  beforeEach(() => {
    if (frame) frame.style.width = '390px';
  });
  afterEach(() => {
    if (frame) frame.style.width = frameWidth;
  });

  describe('la barra de la orden', () => {
    let fixture: ComponentFixture<PhoneScreenComponent>;

    beforeEach(async () => {
      TestBed.configureTestingModule({
        imports: [PhoneScreenComponent],
        providers: [
          provideZonelessChangeDetection(),
          {
            provide: CurrencyFormatService,
            useValue: { format: (value: number) => `$${value}` },
          },
        ],
      });
      fixture = TestBed.createComponent(PhoneScreenComponent);
      await fixture.whenStable();
    });

    const expectLastProductAboveBar = () => {
      const el: HTMLElement = fixture.nativeElement;
      const list = el.querySelector<HTMLElement>('#list')!;
      const bar = el
        .querySelector<HTMLElement>('.pos-mobile-footer')!
        .getBoundingClientRect();
      list.scrollTop = list.scrollHeight;
      const products = el.querySelectorAll<HTMLElement>('.product');
      const last = products[products.length - 1].getBoundingClientRect();
      expect(bar.height).toBeGreaterThan(80);
      expect(last.bottom).toBeLessThanOrEqual(bar.top + 1);
      expect(last.top).toBeGreaterThanOrEqual(list.getBoundingClientRect().top);
      // La barra sigue al pie de la pantalla.
      const screen = list.parentElement!.getBoundingClientRect();
      expect(Math.abs(bar.bottom - screen.bottom)).toBeLessThanOrEqual(1);
    };

    it('deja ver completo el último de 35 productos', () => {
      expectLastProductAboveBar();
    });

    it('también cuando crece con el segundo botón de cobro', async () => {
      fixture.componentInstance.ready.set({ id: 1 });
      await fixture.whenStable();
      expectLastProductAboveBar();
    });

    it('también al cotizar', async () => {
      fixture.componentInstance.quotation.set(true);
      await fixture.whenStable();
      expectLastProductAboveBar();
    });
  });

  describe('«Cargar más»', () => {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: String(from + i),
        name: `Producto ${from + i}`,
        final_price: 1000,
      }));
    const searchProducts = jasmine.createSpy('searchProducts');

    async function mount() {
      const stub = (token: unknown, useValue: object = {}) => ({
        provide: token,
        useValue,
      });
      TestBed.configureTestingModule({
        imports: [PosProductSelectionComponent],
        providers: [
          provideZonelessChangeDetection(),
          stub(PosProductService, {
            searchProducts,
            getCategories: () => of([]),
            getBrands: () => of([]),
            getPosStockScope: () => 'main_location',
          }),
          stub(PosProductSortPreferenceService, { read: () => '' }),
          stub(CategoriesService, { getTopSellingCategories: () => of([]) }),
          stub(PosApiService, { getActivePromotions: () => of([]) }),
          stub(Store, {
            select: () => of(null),
            selectSignal: () => signal(null),
          }),
          stub(ToastService, { error: () => undefined }),
          stub(PosRestaurantIntegrationService, {
            isRestaurantMode: signal(false),
            currentTableSession: signal(null),
          }),
          stub(PosCashRegisterService, { activeSession: signal(null) }),
          stub(PosCartService, {
            cartState: signal(null),
            cartItems: signal([]),
            allowNegativeStock: signal(false),
          }),
          stub(DialogService),
          stub(Router),
          stub(MenuFilterService, { industryAllowsModule: () => false }),
          stub(CurrencyFormatService, {
            format: (value: number) => `$${value}`,
            loadCurrency: () => Promise.resolve(),
          }),
          stub(PosScaleService, { setReadingUnit: () => undefined }),
          stub(PosSaleUnitService, { configFor: () => PIECE_SALE_UNIT }),
          stub(SerialNumbersService),
          stub(PosProductOptionsService),
        ],
      });
      // Solo la lista y su botón: buscador, filtros y ventanas quedan inertes.
      TestBed.overrideComponent(PosProductSelectionComponent, {
        set: { imports: [CurrencyPipe] },
      });
      const fixture = TestBed.createComponent(PosProductSelectionComponent);
      await fixture.whenStable();
      return fixture;
    }

    const button = (fixture: ComponentFixture<unknown>) =>
      Array.from<HTMLButtonElement>(
        fixture.nativeElement.querySelectorAll('button'),
      ).find((b) => /cargar más/i.test(b.textContent ?? ''));

    beforeEach(() => searchProducts.calls.reset());

    it('trae el resto hasta el último producto y desaparece', async () => {
      searchProducts.and.callFake((_filters: unknown, n: number) =>
        of({
          products: n === 1 ? page(1, 20) : page(21, 15),
          total: 35,
          page: n,
        }),
      );
      const fixture = await mount();
      expect(button(fixture)?.textContent).toContain(
        'Cargar más (15 restantes)',
      );
      button(fixture)!.click();
      await fixture.whenStable();
      expect(searchProducts.calls.mostRecent().args[1]).toBe(2);
      expect(fixture.nativeElement.textContent).toContain('Producto 35');
      expect(button(fixture)).toBeUndefined();
    });

    it('si falla, conserva la lista y deja reintentar', async () => {
      searchProducts.and.callFake((_filters: unknown, n: number) =>
        n === 1
          ? of({ products: page(1, 20), total: 35, page: 1 })
          : throwError(() => new Error('red')),
      );
      const fixture = await mount();
      button(fixture)!.click();
      await fixture.whenStable();
      expect(fixture.nativeElement.textContent).toContain('Producto 20');
      expect(button(fixture)?.textContent).toContain('Reintentar cargar más');
    });

    it('no aparece cuando la lista ya está completa', async () => {
      searchProducts.and.returnValue(
        of({ products: page(1, 5), total: 5, page: 1 }),
      );
      expect(button(await mount())).toBeUndefined();
    });
  });
});
