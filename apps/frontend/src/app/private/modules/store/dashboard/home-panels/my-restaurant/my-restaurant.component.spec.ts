import {
  Component,
  forwardRef,
  inject,
  input,
  output,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  ORDERS_LIST_EMBEDDED,
  OrdersListComponent,
} from '../../../orders/components/orders-list/orders-list.component';
import { TablesFloorPageComponent } from '../../../restaurant-ops/tables/pages/tables-floor-page/tables-floor-page.component';
import { HOME_PANEL_ID } from '../home-panel-memory.service';
import { HomePanelService } from '../home-panel.service';
import { MyRestaurantComponent } from './my-restaurant.component';

@Component({
  selector: 'app-tables-floor-page',
  standalone: true,
  template: 'mesas',
  // La vista lo busca por la clase real (`viewChild`).
  providers: [
    { provide: TablesFloorPageComponent, useExisting: forwardRef(() => FloorStubComponent) },
  ],
})
class FloorStubComponent {
  readonly embedded = input(false);
  readonly statsLabel = signal('3 disponibles · 2 ocupadas');
  readonly refitFloor = jasmine.createSpy('refitFloor');
}

@Component({ selector: 'app-orders-list', standalone: true, template: 'ordenes' })
class OrdersStubComponent {
  readonly embedded = inject(ORDERS_LIST_EMBEDDED, { optional: true });
  readonly canBulkOperations = input(false);
  readonly canCreateKitchenFire = input(false);
  readonly dispatchMethods = input<unknown[]>([]);
  readonly viewOrder = output<string>();
  readonly create = output<void>();
}

describe('MyRestaurantComponent (QUI-1328)', () => {
  let sections: ReturnType<typeof signal<string[]>>;
  let fixture: ComponentFixture<MyRestaurantComponent>;
  const q = (id: string): HTMLElement | null =>
    fixture.nativeElement.querySelector(`[data-testid="my-restaurant-${id}"]`);

  beforeEach(async () => {
    sections = signal(['tables', 'orders']);
    await TestBed.configureTestingModule({
      imports: [MyRestaurantComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: HomePanelService, useValue: { visibleSectionIds: () => sections() } },
        {
          provide: AuthFacade,
          useValue: {
            hasPermission: (p: string) => p === 'store:kitchen_fire:create',
            userStore: signal({ id: 5 }),
            userId: signal(1),
          },
        },
        { provide: StoreSettingsFacade, useValue: { dispatch: signal(null) } },
        { provide: HOME_PANEL_ID, useValue: 'my_restaurant' },
      ],
    })
      .overrideComponent(MyRestaurantComponent, {
        remove: { imports: [TablesFloorPageComponent, OrdersListComponent] },
        add: { imports: [FloorStubComponent, OrdersStubComponent] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(MyRestaurantComponent);
    await fixture.whenStable();
  });

  /** `display` calculado con la ventana a ese ancho (el marco de Karma). */
  const frame = window.frameElement as HTMLElement | null;
  const frameWidth = frame?.style.width ?? '';
  const displayAt = (width: number, id: string): string => {
    frame!.style.width = `${width}px`;
    expect(window.innerWidth).toBe(width);
    return getComputedStyle(q(id)!).display;
  };
  afterEach(() => {
    if (frame) frame.style.width = frameWidth;
  });

  const child = <T>(type: new () => T): T =>
    fixture.debugElement.query((el) => el.componentInstance instanceof type)
      .componentInstance as T;

  it('con los dos permisos monta las dos mitades incrustadas, 50/50 desde 1024 px', () => {
    expect(q('tables')).not.toBeNull();
    expect(q('orders')).not.toBeNull();
    expect(q('tables')!.parentElement!.classList).toContain('lg:grid-cols-2');
    expect(child(FloorStubComponent).embedded()).toBeTrue();
    expect(child(OrdersStubComponent).embedded).toBeTrue();
    expect(child(OrdersStubComponent).canCreateKitchenFire()).toBeTrue();
    expect(child(OrdersStubComponent).canBulkOperations()).toBeFalse();
  });

  it('los totales de mesas van en la fila del título, que sigue viva', async () => {
    expect(q('tables-stats')!.textContent?.trim()).toBe('3 disponibles · 2 ocupadas');
    child(FloorStubComponent).statsLabel.set('2 disponibles · 3 ocupadas');
    await fixture.whenStable();
    expect(q('tables-stats')!.textContent?.trim()).toBe('2 disponibles · 3 ocupadas');
  });

  it('la barra de pestañas solo se ve por debajo de 1024 px (display calculado)', () => {
    expect(displayAt(1024, 'tabs')).toBe('none');
    expect(displayAt(1440, 'tabs')).toBe('none');
    expect(displayAt(1023, 'tabs')).toBe('block');
    // Con las pestañas ocultas se ven las dos mitades; si no, solo la elegida.
    expect(displayAt(1024, 'orders')).toBe('flex');
    expect(displayAt(1023, 'orders')).toBe('none');
  });

  it('en angosto cambia de mitad con las pestañas sin desmontar la otra', async () => {
    const floor = child(FloorStubComponent);
    expect(q('orders')!.classList).toContain('hidden');
    fixture.componentInstance.selectHalf('orders');
    await fixture.whenStable();
    expect(q('tables')!.classList).toContain('hidden');
    expect(q('tables')!.classList).toContain('lg:flex');
    expect(q('orders')!.classList).not.toContain('hidden');
    expect(child(FloorStubComponent)).toBe(floor);
  });

  for (const [only, other] of [
    ['tables', 'orders'],
    ['orders', 'tables'],
  ]) {
    it(`con permiso solo a ${only} lo muestra a ancho completo y no monta lo demás`, async () => {
      sections.set([only]);
      await fixture.whenStable();
      expect(q(other)).toBeNull();
      expect(q(only)!.classList).not.toContain('hidden');
      expect(q(only)!.parentElement!.classList).not.toContain('lg:grid-cols-2');
      expect(fixture.nativeElement.querySelector('app-scrollable-tabs')).toBeNull();
    });
  }

  it('abrir una orden navega a su detalle y «Nueva orden» al POS', () => {
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    child(OrdersStubComponent).viewOrder.emit('12');
    child(OrdersStubComponent).create.emit();
    expect(navigate.calls.allArgs()).toEqual([[['/admin/orders', '12']], [['/admin/pos']]]);
  });

  it('al volver recuerda la mitad que se veía en angosto', async () => {
    expect(fixture.componentInstance.half()).toBe('tables');
    fixture.componentInstance.selectHalf('orders');
    await fixture.whenStable();
    fixture.destroy();
    fixture = TestBed.createComponent(MyRestaurantComponent);
    await fixture.whenStable();
    expect(fixture.componentInstance.half()).toBe('orders');
  });
});
