import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Observable, of, Subject, throwError } from 'rxjs';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import {
  EcommerceProductOptionGroup,
  EcommerceProductOptionsService,
} from '../../services/ecommerce-product-options.service';
import { TableContextService } from '../../services/table-context.service';
import {
  OPTION_GROUPS_LOAD_FAILED_MESSAGE,
  ProductOptionSelectorComponent,
  ProductOptionSelectorState,
} from './product-option-selector.component';

describe('ProductOptionSelectorComponent — carga de adiciones fallida (QUI-1290)', () => {
  let fixture: ComponentFixture<ProductOptionSelectorComponent>;
  let getForProduct: jasmine.Spy<(id: number) => Observable<EcommerceProductOptionGroup[]>>;
  let states: ProductOptionSelectorState[];
  const isActive = signal(false);
  const isOpenTab = signal(false);
  const GROUP: EcommerceProductOptionGroup = {
    id: 1,
    name: 'Cubierta',
    min_select: 1,
    max_select: 1,
    is_required: true,
    scope: 'per_unit',
    options: [{ id: 11, name: 'Chocolate', price_delta: '0' }],
  };

  beforeEach(() => {
    isActive.set(false);
    isOpenTab.set(false);
    states = [];
    getForProduct = jasmine.createSpy('getForProduct');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: EcommerceProductOptionsService, useValue: { getForProduct, mayHaveOptions: () => true } },
        { provide: TableContextService, useValue: { isActive, isOpenTab } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } },
      ],
    });
  });

  async function mount(): Promise<void> {
    fixture = TestBed.createComponent(ProductOptionSelectorComponent);
    fixture.componentRef.setInput('productId', 70);
    fixture.componentInstance.stateChange.subscribe((s) => states.push(s));
    await fixture.whenStable();
  }
  const last = () => states[states.length - 1];
  /** Misma regla que usan el detalle y la vista rápida. */
  const blocked = () => last().hasGroups && !last().valid;
  const el = () => fixture.nativeElement as HTMLElement;

  it('avisa, no deja agregar y permite reintentar', async () => {
    getForProduct.and.returnValue(throwError(() => new Error('red')));
    await mount();
    expect(blocked()).toBeTrue();
    expect(el().querySelector('[role=alert]')?.textContent).toContain(
      OPTION_GROUPS_LOAD_FAILED_MESSAGE,
    );

    getForProduct.and.returnValue(of([GROUP]));
    el().querySelector<HTMLButtonElement>('button')!.click();
    await fixture.whenStable();
    expect(getForProduct).toHaveBeenCalledTimes(2);
    expect(el().querySelector('[role=alert]')).toBeNull();
    expect(el().textContent).toContain('Cubierta');
    expect(blocked()).toBeTrue(); // falta elegir el obligatorio

    fixture.componentInstance.toggle(GROUP, 11);
    await fixture.whenStable();
    expect(blocked()).toBeFalse();
    expect(last().selection?.option_ids).toEqual([11]);
  });

  it('reintento sin grupos: se puede agregar', async () => {
    getForProduct.and.returnValue(throwError(() => new Error('red')));
    await mount();
    getForProduct.and.returnValue(of([]));
    fixture.componentInstance.load();
    await fixture.whenStable();
    expect(blocked()).toBeFalse();
    expect(el().textContent?.trim()).toBe('');
  });

  it('al reintentar el botón queda desactivado y dice «Cargando…» hasta que responde', async () => {
    getForProduct.and.returnValue(throwError(() => new Error('red')));
    await mount();
    const button = () => el().querySelector<HTMLButtonElement>('button')!;
    expect(button().disabled).toBeFalse();
    expect(button().textContent?.trim()).toBe('Reintentar');

    const pending = new Subject<EcommerceProductOptionGroup[]>();
    getForProduct.and.returnValue(pending);
    button().click();
    await fixture.whenStable();
    expect(button().disabled).toBeTrue();
    expect(button().textContent?.trim()).toBe('Cargando…');
    expect(blocked()).toBeTrue();
    button().click(); // desactivado: no reinicia la consulta
    expect(getForProduct).toHaveBeenCalledTimes(2);

    pending.error(new Error('red'));
    await fixture.whenStable();
    expect(button().disabled).toBeFalse();
    expect(button().textContent?.trim()).toBe('Reintentar');
  });

  it('QR con cuenta abierta (QUI-1277): pinta los grupos, exige el obligatorio y manda la elección', async () => {
    isActive.set(true);
    isOpenTab.set(true);
    const paid = { ...GROUP, options: [{ id: 11, name: 'Chocolate', price_delta: '5000' }] };
    getForProduct.and.returnValue(of([paid]));
    await mount();
    expect(el().textContent).toContain('Cubierta');
    expect(el().textContent).not.toContain('pedidos programados');
    expect(blocked()).toBeTrue();

    fixture.componentInstance.toggle(paid, 11);
    await fixture.whenStable();
    expect(blocked()).toBeFalse();
    expect(last().selection).toEqual(jasmine.objectContaining({ option_ids: [11], delta_unit: 5000 }));
    expect(el().textContent).toContain('Adiciones: +5000');
  });

  it('QR con cuenta abierta: no deja agregar mientras llegan los grupos', async () => {
    isActive.set(true);
    isOpenTab.set(true);
    const pending = new Subject<EcommerceProductOptionGroup[]>();
    getForProduct.and.returnValue(pending);
    await mount();
    expect(blocked()).toBeTrue();
    pending.next([]);
    await fixture.whenStable();
    expect(blocked()).toBeFalse();
  });

  it('enlace directo con QR: carga los grupos cuando se resuelve el modo de la mesa', async () => {
    isActive.set(true);
    getForProduct.and.returnValue(of([GROUP]));
    await mount();
    expect(getForProduct).not.toHaveBeenCalled();
    isOpenTab.set(true);
    await fixture.whenStable();
    expect(getForProduct).toHaveBeenCalledTimes(1);
    expect(blocked()).toBeTrue();
  });

  it('mesa sin cuenta abierta: no consulta adiciones ni bloquea', async () => {
    isActive.set(true);
    await mount();
    expect(getForProduct).not.toHaveBeenCalled();
    expect(blocked()).toBeFalse();
  });
});

describe('ProductOptionSelectorComponent — a quién bloquea una falla (QUI-1290)', () => {
  let fixture: ComponentFixture<ProductOptionSelectorComponent>;
  let service: EcommerceProductOptionsService;
  let http: HttpTestingController;
  let last: ProductOptionSelectorState | undefined;

  beforeEach(() => {
    last = undefined;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => ({ store_id: 1 }) } },
        { provide: TableContextService, useValue: { isActive: signal(false), isOpenTab: signal(false) } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } },
      ],
    });
    service = TestBed.inject(EcommerceProductOptionsService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  const unavailable = { status: 503, statusText: 'Error' };
  const listRequest = () => http.expectOne((r) => r.url.endsWith('/product-options'));
  const blocked = () => !!last && last.hasGroups && !last.valid;
  const alert = () => (fixture.nativeElement as HTMLElement).querySelector('[role=alert]');

  /** Abre la ficha del producto 70 y la consulta de sus grupos da 503. */
  async function openWithFailure(): Promise<void> {
    fixture = TestBed.createComponent(ProductOptionSelectorComponent);
    fixture.componentRef.setInput('productId', 70);
    fixture.componentInstance.stateChange.subscribe((s) => (last = s));
    await fixture.whenStable();
    http.expectOne((r) => r.url.endsWith('/product-options/70')).flush({}, unavailable);
    await fixture.whenStable();
  }

  it('tienda que no ofrece adiciones: se puede comprar', async () => {
    service.markNotOffered();
    await openWithFailure();
    expect(blocked()).toBeFalse();
    expect(alert()).toBeNull();
  });

  it('lista cargada y producto sin adiciones: se puede comprar', async () => {
    service.loadProductIds().subscribe();
    listRequest().flush({ data: [5] });
    await openWithFailure();
    expect(blocked()).toBeFalse();
    expect(alert()).toBeNull();
  });

  it('lista cargada y producto con adiciones: bloquea', async () => {
    service.loadProductIds().subscribe();
    listRequest().flush({ data: [70] });
    await openWithFailure();
    expect(blocked()).toBeTrue();
    expect(alert()).not.toBeNull();
  });

  it('lista fallida: bloquea', async () => {
    service.loadProductIds().subscribe();
    listRequest().flush({}, unavailable);
    await openWithFailure();
    expect(blocked()).toBeTrue();
  });

  it('página pública sin el layout de la tienda (nadie averiguó la lista): bloquea', async () => {
    await openWithFailure();
    expect(blocked()).toBeTrue();
    expect(alert()).not.toBeNull();
  });

  it('enlace directo, la tienda aún no confirma: bloquea y se libera al confirmar que no ofrece', async () => {
    service.markPending(); // lo hace el layout antes de montar la ficha
    await openWithFailure();
    expect(blocked()).toBeTrue();
    service.markNotOffered();
    await fixture.whenStable();
    expect(blocked()).toBeFalse();
    expect(alert()).toBeNull();
  });

  it('la lista llega después de la falla: libera sin adiciones y sigue bloqueando con ellas', async () => {
    service.loadProductIds().subscribe();
    await openWithFailure();
    expect(blocked()).toBeTrue();
    listRequest().flush({ data: [5] });
    await fixture.whenStable();
    expect(blocked()).toBeFalse();

    service.loadProductIds().subscribe();
    listRequest().flush({ data: [70] });
    await fixture.whenStable();
    expect(blocked()).toBeTrue();
  });
});
