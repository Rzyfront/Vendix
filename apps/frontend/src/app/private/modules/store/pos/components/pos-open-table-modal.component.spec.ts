import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { NEVER, Observable, of, Subject, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { STORE_TIMEZONE } from '../../../../../shared/services/store-timezone.token';
import type { Table } from '../../restaurant-ops/tables/interfaces';
import type { PosCustomer } from '../services/pos-customer.service';
import { PosRestaurantIntegrationService } from '../services/pos-restaurant-integration.service';
import { PosOpenTableModalComponent, TABLE_PICKER_CHECK_MS, TABLE_PICKER_CLOSE_MS, TABLE_PICKER_REFRESH_MS } from './pos-open-table-modal.component';

@Component({
  standalone: true,
  imports: [PosOpenTableModalComponent],
  template: `
    <app-pos-open-table-modal
      [isOpen]="open()"
      (isOpenChange)="open.set($event)"
      [selectOnly]="selectOnly()"
      [customer]="customer()"
      [currentTableId]="current()"
      (tableSelected)="picked.push($event)"
      (sessionOpened)="opened.push($event)"
    ></app-pos-open-table-modal>
  `,
})
class HostComponent {
  readonly open = signal(true);
  readonly selectOnly = signal(true);
  readonly customer = signal<PosCustomer | null>(null);
  readonly current = signal<number | null>(null);
  readonly picked: Table[] = [];
  readonly opened: unknown[] = [];
}

function table(id: number, status = 'available', extra: Record<string, unknown> = {}): Table {
  return {
    id, name: `Mesa ${id}`, zone: 'Salón', capacity: 4, status, effective_status: status, ...extra,
  } as unknown as Table;
}

const money = (balance: number, state = 'unpaid') => ({ grand_total: 45000, balance_due: balance, payment_state: state });

/** La cuenta abierta de una mesa, como llega en el plano. */
function account(id: number, extra: Record<string, unknown> = {}, sums: unknown = money(45000)): Record<string, unknown> {
  return {
    id, order_id: id + 900, closed_at: null, customer_label: 'Ana Gómez',
    opened_at: new Date(Date.now() - 35 * 60_000).toISOString(),
    account: { item_count: 3, to_fire_count: 0, in_kitchen_count: 0, to_deliver_count: 0, money: sums },
    ...extra,
  };
}

/** Se arma en cada prueba: «35 min» cuenta desde que empieza, no desde que cargó el archivo. */
const newFloor = (): Table[] => [
  table(2, 'occupied', { active_session: account(50) }),
  table(7),
  table(10),
  table(6, 'reserved'),
  table(9, 'cleaning', { zone: 'Terraza' }),
  table(14, 'available', { zone: 'Terraza' }),
];

describe('PosOpenTableModalComponent (QUI-1434)', () => {
  let fixture: ComponentFixture<HostComponent>;
  let host: HostComponent;
  let FLOOR: Table[];
  let floor: Table[];
  let permissions: string[];
  let allowAnonymous: boolean;
  let listTables: jasmine.Spy<() => Observable<Table[]>>;
  let openTableSession: jasmine.Spy;
  let closeTableSession: jasmine.Spy;
  let ownSession: { id: number } | null;
  let toast: jasmine.SpyObj<ToastService>;
  let navigate: jasmine.Spy;
  const frame = window.frameElement as HTMLElement | null;
  const frameStyle = frame?.getAttribute('style') ?? '';

  const root = (): HTMLElement => fixture.nativeElement;
  const all = (selector: string): HTMLElement[] => Array.from(root().querySelectorAll<HTMLElement>(selector));
  const text = (selector: string): string => (root().querySelector(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const card = (id: number): HTMLButtonElement | null => root().querySelector(`[data-table-id="${id}"]`);
  const cardIds = (): number[] => all('.grid:not(#picker-unavailable) .pick').map((el) => Number(el.dataset['tableId']));
  const useButton = (): HTMLButtonElement => root().querySelector('.use button')!;
  const replaceButton = (): HTMLButtonElement | null => root().querySelector('.replace button');
  const status = (): string =>
    root().querySelector<HTMLElement>('.chosen [role="status"]')!.innerText.replace(/\s+/g, ' ').trim();
  const swap = (id: number, row: Table): Table[] => FLOOR.map((it) => (it.id === id ? row : it));
  const button = (label: string): HTMLButtonElement | undefined =>
    all('button').find((el) => el.textContent?.trim() === label) as HTMLButtonElement | undefined;
  const search = async (term: string): Promise<HTMLInputElement> => {
    const field = root().querySelector<HTMLInputElement>('.search input')!;
    field.value = term;
    field.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    return field;
  };
  const pick = async (id: number): Promise<void> => {
    card(id)!.click();
    await fixture.whenStable();
  };
  const use = async (): Promise<void> => {
    useButton().click();
    await fixture.whenStable();
  };

  /**
   * Karma carga como globales las hojas importadas desde TypeScript
   * (`organization/orders/orders-list.component.css`), que en celular recortan
   * todo y deforman los botones. La app no las carga: aquí tampoco.
   */
  const strays = Array.from(document.styleSheets).filter((sheet) =>
    Array.from(sheet.cssRules).some((rule) => rule.cssText.includes('max-width: fit-content !important')),
  );
  const useStrays = (on: boolean): void => strays.forEach((sheet) => (sheet.disabled = !on));

  async function resize(width: number): Promise<void> {
    if (!frame) return;
    frame.style.width = `${width}px`;
    frame.style.height = '780px';
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
    await fixture?.whenStable();
  }

  async function create(setup: (host: HostComponent) => void = () => undefined): Promise<void> {
    fixture = TestBed.createComponent(HostComponent);
    host = fixture.componentInstance;
    setup(host);
    document.body.appendChild(fixture.nativeElement);
    await fixture.whenStable();
  }

  beforeEach(async () => {
    FLOOR = newFloor();
    floor = FLOOR;
    permissions = ['store:tables:create', 'store:table_sessions:update'];
    ownSession = null;
    closeTableSession = jasmine.createSpy('closeTableSession').and.callFake(() => of({ id: 50 }));
    allowAnonymous = true;
    listTables = jasmine.createSpy('listTables').and.callFake(() => of(floor));
    openTableSession = jasmine.createSpy('openTableSession').and.returnValue(of({ session: { id: 1 } }));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'warning', 'error']);
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    useStrays(false);
    await resize(1200);
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [
        { provide: PosRestaurantIntegrationService, useValue: { listTables, openTableSession, closeTableSession, currentTableSession: () => ownSession } },
        { provide: StoreSettingsFacade, useValue: { pos: () => ({ allow_anonymous_sales: allowAnonymous }) } },
        { provide: AuthFacade, useValue: { userPermissions: () => permissions, userRoles: () => [] } },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP'), format: (n: number) => `$ ${n.toLocaleString('es-CO')}` } },
        { provide: ToastService, useValue: toast },
        { provide: Router, useValue: { navigate } },
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
      ],
    });
  });

  afterEach(() => {
    fixture.destroy();
    fixture.nativeElement.remove();
    useStrays(true);
    frame?.setAttribute('style', frameStyle);
    document.documentElement.removeAttribute('data-theme');
  });

  describe('qué se ve', () => {
    it('primero las disponibles, después limpieza y aparte las demás, en el orden del plano', async () => {
      await create();
      expect(cardIds()).toEqual([7, 10, 14, 9]);
      expect(all('.group-title').map((el) => el.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
        'Disponibles 3', 'En limpieza 1 Se pueden usar', 'No disponibles 2',
      ]);
      expect(text('h3 + p')).toBe('3 disponibles de 6');
    });

    it('cada zona muestra sus disponibles y filtra', async () => {
      await create();
      expect(all('.zone').map((el) => el.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
        'Todas 3 disponibles', 'Salón 2 disponibles', 'Terraza 1 disponibles',
      ]);
      all('.zone')[2].click();
      await fixture.whenStable();
      expect(cardIds()).toEqual([14, 9]);
    });

    it('el buscador encuentra por número y Enter elige la única que coincide', async () => {
      await create();
      const enter = async (field: HTMLInputElement): Promise<void> => {
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await fixture.whenStable();
      };
      await enter(await search('mesa'));
      expect(host.picked).toEqual([]);
      const field = await search('10');
      expect(cardIds()).toEqual([10]);
      await enter(field);
      expect(host.picked.map((row) => row.id)).toEqual([10]);
      expect(host.open()).toBeFalse();
    });

    it('sin coincidencias dentro de una zona ofrece buscar en todas', async () => {
      await create();
      all('.zone')[2].click();
      await search('10');
      expect(text('.state p')).toBe('Ninguna mesa coincide con «10» en Terraza.');
      button('Buscar en todas las zonas')!.click();
      await fixture.whenStable();
      expect(cardIds()).toEqual([10]);
    });

    it('sin disponibles lo dice y, en celular, ofrece ver las demás', async () => {
      floor = [table(1, 'occupied'), table(2, 'reserved')];
      await resize(360);
      await create();
      expect(text('.none p')).toBe('No hay mesas disponibles ahora.');
      expect(all('#picker-unavailable > *').length).toBe(0);
      button('Ver las demás')!.click();
      await fixture.whenStable();
      expect(all('#picker-unavailable > *').length).toBe(2);
    });

    it('sin mesas creadas lleva a crearlas; sin permiso, dice a quién pedirlo', async () => {
      floor = [];
      await create();
      button('Crear mesas')!.click();
      expect(navigate).toHaveBeenCalledOnceWith(['/admin/restaurant-ops/tables/manage']);
      expect(host.open()).toBeFalse();

      fixture.destroy();
      permissions = [];
      await create();
      expect(button('Crear mesas')).toBeUndefined();
      expect(text('.state')).toContain('Pídele a un administrador');
    });

    it('si no cargan, no dice que no hay mesas: ofrece reintentar', async () => {
      listTables.and.returnValue(throwError(() => 'Sin conexión'));
      await create();
      expect(text('.state')).toContain('No se pudieron cargar las mesas.');
      expect(toast.error).toHaveBeenCalledOnceWith('Sin conexión');
      listTables.and.callFake(() => of(floor));
      button('Reintentar')!.click();
      await fixture.whenStable();
      expect(cardIds().length).toBe(4);
    });
  });

  describe('un toque elige', () => {
    it('una libre: la entrega, cierra y no hay botón «Usar»', async () => {
      await create();
      expect(useButton()).toBeNull();
      expect(all('.foot button').map((el) => el.textContent!.trim())).toEqual(['Cancelar']);
      await pick(7);
      expect(host.picked.map((row) => row.id)).toEqual([7]);
      expect(host.open()).toBeFalse();
      expect(openTableSession).not.toHaveBeenCalled();
      expect(closeTableSession).not.toHaveBeenCalled();
    });

    it('una en limpieza también', async () => {
      await create();
      await pick(9);
      expect(host.picked.map((row) => row.id)).toEqual([9]);
    });

    it('dos toques seguidos, aunque sean en mesas distintas: una sola comprobación y una sola entrega', async () => {
      await create();
      const answer = new Subject<Table[]>();
      listTables.calls.reset();
      listTables.and.returnValue(answer);
      card(7)!.click();
      card(7)!.click();
      card(10)!.click();
      card(2)!.click();
      await fixture.whenStable();
      expect(status()).toBe('Comprobando la mesa… Mesa 7 · Salón · 4 puestos');
      const late = card(7)!;
      answer.next(floor);
      late.click();
      expect(listTables).toHaveBeenCalledTimes(1);
      expect(host.picked.map((row) => row.id)).toEqual([7]);
    });

    it('cancelar durante la comprobación no deja mesa elegida', async () => {
      await create();
      const answer = new Subject<Table[]>();
      listTables.and.returnValue(answer);
      card(7)!.click();
      button('Cancelar')!.click();
      await fixture.whenStable();
      answer.next(floor);
      expect(host.picked).toEqual([]);
    });

    it('una reservada dice por qué y no es un botón', async () => {
      await create();
      const reserved = all('#picker-unavailable > div');
      expect(reserved.length).toBe(1);
      expect(reserved[0].querySelector('.sr-only')!.textContent).toContain('Mesa 6, Reservada, Salón, 4 puestos. No se puede elegir.');
      expect(reserved[0].querySelector('button, [role="radio"], [tabindex]')).toBeNull();
      reserved[0].querySelector<HTMLElement>('.tile')!.click();
      await fixture.whenStable();
      expect(host.picked).toEqual([]);
      expect(status()).toBe('Toca una mesa para elegirla');
    });

    it('las flechas solo mueven el foco y no llegan al cobro que está debajo', async () => {
      await create();
      const outside = jasmine.createSpy('cobro');
      document.addEventListener('keydown', outside);
      try {
        expect(all('.pick').filter((el) => el.tabIndex === 0).length).toBe(1);
        const press = async (key: string): Promise<void> => {
          (document.activeElement as HTMLElement).dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
          );
          await fixture.whenStable();
        };
        listTables.calls.reset();
        card(7)!.focus();
        await press('ArrowRight');
        expect(document.activeElement).toBe(card(10));
        expect(card(10)!.tabIndex).toBe(0);
        expect(all('.pick').filter((el) => el.tabIndex === 0).length).toBe(1);
        await press('ArrowLeft');
        await press('ArrowDown');
        expect(document.activeElement).toBe(card(9));
        await press('ArrowDown');
        expect(document.activeElement).toBe(card(2));
        expect(all('.pick[aria-checked="true"]').length).toBe(0);
        expect(listTables).not.toHaveBeenCalled();
        expect(host.picked).toEqual([]);
        await press('Enter');
        (document.activeElement as HTMLElement).blur();
        await press('Enter');
        expect(outside).not.toHaveBeenCalled();
        await press('Escape');
        expect(host.open()).toBeFalse();
        expect(host.picked).toEqual([]);
      } finally {
        document.removeEventListener('keydown', outside);
      }
    });
  });

  describe('la mesa que ya tiene la venta', () => {
    it('sale marcada; cancelar la deja y un toque en otra la cambia', async () => {
      await create((h) => h.current.set(10));
      expect(card(10)!.getAttribute('aria-checked')).toBe('true');
      expect(card(10)!.tabIndex).toBe(0);
      expect(status()).toBe('Mesa actual · toca otra para cambiarla Mesa 10 · Salón · 4 puestos');
      button('Cancelar')!.click();
      await fixture.whenStable();
      expect(host.picked).toEqual([]);

      host.open.set(true);
      await fixture.whenStable();
      await pick(7);
      expect(host.picked.map((row) => row.id)).toEqual([7]);
      expect(host.open()).toBeFalse();
    });

    it('si la que se toca se acaba de ocupar, vuelve a quedar marcada la de antes', async () => {
      await create((h) => h.current.set(10));
      floor = swap(7, table(7, 'occupied', { active_session: account(77) }));
      await pick(7);
      expect(text('.notice')).toBe('Mesa 7 se acaba de ocupar. Elige otra.');
      expect(card(10)!.getAttribute('aria-checked')).toBe('true');
      expect(host.picked).toEqual([]);
    });

    it('la cuenta que este mismo cobro tiene abierta no se reemplaza: se vuelve a elegir', async () => {
      ownSession = { id: 50 };
      await create((h) => h.current.set(2));
      expect(replaceButton()).toBeNull();
      expect(status()).toContain('Mesa actual');
      await pick(2);
      expect(host.picked.map((row) => row.id)).toEqual([2]);
      expect(closeTableSession).not.toHaveBeenCalled();
    });
  });

  describe('reemplazar una mesa ocupada', () => {
    const ask = async (id = 2): Promise<void> => {
      await pick(id);
      replaceButton()!.click();
      await fixture.whenStable();
    };
    const confirm = async (): Promise<void> => {
      button('Sí, reemplazar')!.click();
      await fixture.whenStable();
    };

    it('tocarla la marca, dice quién está y cuánto debe, y no hace nada más', async () => {
      await create();
      listTables.calls.reset();
      await pick(2);
      expect(card(2)!.getAttribute('aria-checked')).toBe('true');
      expect(status()).toBe('Mesa 2 está ocupada Ana Gómez · Debe $ 45.000');
      expect(all('.foot button').map((el) => el.textContent!.trim())).toEqual(['Cancelar', 'Reemplazar mesa']);
      expect(host.open()).toBeTrue();
      expect(host.picked).toEqual([]);
      expect(listTables).not.toHaveBeenCalled();
      expect(closeTableSession).not.toHaveBeenCalled();
    });

    it('quien no puede ver montos no los ve, ni en el motivo del servidor', async () => {
      floor = swap(2, table(2, 'occupied', { active_session: account(50, {}, null) }));
      closeTableSession.and.returnValue(throwError(() =>
        'No se puede cerrar la mesa: falta cobrar $20.000. La tienda no permite cerrar mesas sin pago.'));
      await create();
      await ask();
      expect(root().textContent).not.toContain('$');
      expect(text('.ask')).toContain('Si debe algo, sigue por cobrar en Órdenes.');
      await confirm();
      expect(text('.notice')).toBe(
        'No se reemplazó Mesa 2. No se puede cerrar la mesa: tiene saldo por cobrar. La tienda no permite cerrar mesas sin pago.',
      );
    });

    it('pide confirmar; «Volver» no cambia nada', async () => {
      await create();
      await ask();
      expect(text('.ask')).toBe(
        'La cuenta de Ana Gómez (debe $ 45.000) queda sin mesa. Sigue por cobrar en Órdenes. Mesa 2 pasa a esta venta.',
      );
      expect(all('[role="dialog"]')[1].textContent).toContain('¿Reemplazar Mesa 2?');
      button('Volver')!.click();
      await fixture.whenStable();
      expect(root().querySelector('.ask')).toBeNull();
      expect(host.open()).toBeTrue();
      expect(closeTableSession).not.toHaveBeenCalled();
    });

    it('el monto conserva las letras de su moneda', async () => {
      TestBed.overrideProvider(CurrencyFormatService, {
        useValue: { currencyCode: signal('PEN'), format: (n: number) => `S/ ${n}` },
      });
      await create();
      await ask();
      expect(text('.ask')).toContain('Ana Gómez (debe S/ 45000) queda sin mesa');
    });

    it('Escape cierra solo la pregunta', async () => {
      await create();
      await ask();
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await fixture.whenStable();
      expect(root().querySelector('.ask')).toBeNull();
      expect(host.open()).toBeTrue();
    });

    it('confirmar cierra esa cuenta una sola vez, elige la mesa y cierra', async () => {
      await create();
      await ask();
      const answer = new Subject<unknown>();
      closeTableSession.and.returnValue(answer);
      const yes = button('Sí, reemplazar')!;
      yes.click();
      yes.click();
      await fixture.whenStable();
      expect(closeTableSession).toHaveBeenCalledOnceWith(50);
      expect(status()).toContain('Quitando la cuenta de la mesa…');
      // A medias ya no se puede salir: el servidor pudo haberla cerrado.
      expect(button('Cancelar')!.disabled).toBeTrue();
      root().querySelector<HTMLElement>('[aria-label="Cerrar modal"]')!.click();
      expect(host.open()).toBeTrue();
      await pick(7);
      expect(host.picked).toEqual([]);

      answer.next({ id: 50 });
      await fixture.whenStable();
      expect(host.picked.length).toBe(1);
      expect(host.picked[0]).toEqual(jasmine.objectContaining({ id: 2, effective_status: 'cleaning', active_session: null }));
      expect(host.open()).toBeFalse();
      expect(openTableSession).not.toHaveBeenCalled();
    });

    it('la tienda no deja cerrar sin pago: lo dice y no la elige', async () => {
      closeTableSession.and.returnValue(throwError(() => 'No se puede cerrar la mesa: falta cobrar $45.000.'));
      await create();
      await ask();
      await confirm();
      expect(text('.notice')).toBe('No se reemplazó Mesa 2. No se puede cerrar la mesa: falta cobrar $45.000.');
      expect(host.picked).toEqual([]);
      expect(host.open()).toBeTrue();
      expect(button('Cancelar')!.disabled).toBeFalse();
      expect(replaceButton()!.disabled).toBeFalse();
    });

    it('sin permiso lo dice de una vez y no ofrece reemplazar', async () => {
      permissions = [];
      await create();
      await pick(2);
      expect(replaceButton()).toBeNull();
      expect(status()).toContain('No tienes permiso para quitar la cuenta de esta mesa');
    });

    it('ocupada sin cuenta abierta: no hay nada que quitar', async () => {
      floor = swap(2, table(2, 'occupied'));
      await create();
      await pick(2);
      expect(replaceButton()).toBeNull();
      expect(status()).toContain('sin una cuenta abierta');
    });

    it('si la cuenta cambió mientras decidía, no la cierra', async () => {
      await create();
      for (const changed of [account(51), account(50, {}, money(60000)), account(50, { customer_label: 'Luis' })]) {
        floor = FLOOR;
        await ask();
        floor = swap(2, table(2, 'occupied', { active_session: changed }));
        await confirm();
        expect(text('.notice')).toBe('La cuenta de Mesa 2 acaba de cambiar. Revísala antes de reemplazarla.');
        expect(root().querySelector('.ask')).toBeNull();
        expect(replaceButton()!.disabled).toBeFalse();
        // Vuelve al inicio para el caso siguiente.
        host.open.set(false);
        floor = FLOOR;
        await fixture.whenStable();
        host.open.set(true);
        await fixture.whenStable();
      }
      expect(closeTableSession).not.toHaveBeenCalled();
      expect(host.picked).toEqual([]);
    });

    it('si quedó libre mientras decidía, no cierra nada y deja elegirla', async () => {
      await create();
      await ask();
      floor = swap(2, table(2));
      await confirm();
      expect(text('.notice')).toBe('Mesa 2 ya quedó libre. Tócala para elegirla.');
      expect(closeTableSession).not.toHaveBeenCalled();
      expect(host.picked).toEqual([]);
      await pick(2);
      expect(host.picked.map((row) => row.id)).toEqual([2]);
    });

    it('sin conexión al comprobar: no cierra nada', async () => {
      await create();
      await ask();
      listTables.and.returnValue(throwError(() => 'Sin conexión'));
      await confirm();
      expect(text('.notice')).toContain('No pudimos comprobar la cuenta de Mesa 2. No se cambió nada');
      expect(closeTableSession).not.toHaveBeenCalled();
      expect(host.picked).toEqual([]);
    });
  });

  describe('otra persona ocupa la mesa', () => {
    it('al tocarla se comprueba: avisa, la suelta y no la entrega', async () => {
      await create();
      floor = swap(7, table(7, 'occupied', { active_session: account(77) }));
      await pick(7);
      expect(host.picked).toEqual([]);
      expect(host.open()).toBeTrue();
      expect(text('.notice')).toBe('Mesa 7 se acaba de ocupar. Elige otra.');
      expect(cardIds()).not.toContain(7);
      expect(all('.pick[aria-checked="true"]').length).toBe(0);

      await pick(10);
      expect(host.picked.map((row) => row.id)).toEqual([10]);
    });

    it('si no se puede comprobar, no la entrega y deja reintentar', async () => {
      await create();
      listTables.and.returnValue(throwError(() => 'Sin conexión'));
      await pick(7);
      expect(host.picked).toEqual([]);
      expect(text('.notice')).toContain('No pudimos comprobar que Mesa 7 siga libre');
      listTables.and.callFake(() => of(floor));
      await pick(7);
      expect(host.picked.map((row) => row.id)).toEqual([7]);
    });

    describe('con el modal abierto', () => {
      beforeEach(() => jasmine.clock().install());
      afterEach(() => jasmine.clock().uninstall());

      const openNow = (setup: (h: HostComponent) => void = () => undefined): void => {
        fixture = TestBed.createComponent(HostComponent);
        host = fixture.componentInstance;
        setup(host);
        document.body.appendChild(fixture.nativeElement);
        fixture.detectChanges();
      };

      it('se actualiza solo, avisa y deja de leer al cerrar', () => {
        openNow((h) => h.current.set(7));
        floor = swap(7, table(7, 'reserved'));
        jasmine.clock().tick(TABLE_PICKER_REFRESH_MS);
        fixture.detectChanges();
        expect(text('.notice')).toBe('Mesa 7 acaba de quedar reservada. Elige otra.');
        expect(text('h3 + p')).toBe('2 disponibles de 6');

        host.open.set(false);
        fixture.detectChanges();
        listTables.calls.reset();
        jasmine.clock().tick(TABLE_PICKER_REFRESH_MS * 3);
        expect(listTables).not.toHaveBeenCalled();
      });

      it('si la cuenta cambia con la pregunta abierta, la cierra y avisa', () => {
        openNow();
        card(2)!.click();
        fixture.detectChanges();
        replaceButton()!.click();
        fixture.detectChanges();
        expect(root().querySelector('.ask')).not.toBeNull();
        floor = swap(2, table(2, 'occupied', { active_session: account(51) }));
        jasmine.clock().tick(TABLE_PICKER_REFRESH_MS);
        fixture.detectChanges();
        expect(root().querySelector('.ask')).toBeNull();
        expect(text('.notice')).toContain('La cuenta de Mesa 2 acaba de cambiar');
      });

      it('una comprobación que no responde se corta', () => {
        openNow();
        listTables.and.returnValue(NEVER);
        card(7)!.click();
        jasmine.clock().tick(TABLE_PICKER_CHECK_MS);
        fixture.detectChanges();
        expect(text('.notice')).toContain('No pudimos comprobar');
        expect(host.picked).toEqual([]);
      });

      it('un cierre que no responde se corta, no elige la mesa y deja salir', () => {
        openNow();
        closeTableSession.and.returnValue(NEVER);
        card(2)!.click();
        fixture.detectChanges();
        replaceButton()!.click();
        fixture.detectChanges();
        button('Sí, reemplazar')!.click();
        jasmine.clock().tick(TABLE_PICKER_CLOSE_MS);
        fixture.detectChanges();
        expect(text('.notice')).toBe('No se reemplazó Mesa 2. El servidor no respondió: inténtalo otra vez.');
        expect(host.picked).toEqual([]);
        button('Cancelar')!.click();
        expect(host.open()).toBeFalse();
      });
    });
  });

  describe('modo «Abrir mesa»', () => {
    const openMode = (h: HostComponent): void => h.selectOnly.set(false);

    it('abre con comensales y cliente, una sola vez aunque se toque dos', async () => {
      await create((h) => {
        openMode(h);
        h.customer.set({ id: 33 } as unknown as PosCustomer);
      });
      const answer = new Subject<unknown>();
      openTableSession.and.returnValue(answer);
      await pick(7);
      expect(useButton().textContent!.trim()).toBe('Abrir Mesa 7');
      const guests = root().querySelector<HTMLInputElement>('.guests input')!;
      guests.value = '3';
      guests.dispatchEvent(new Event('input'));
      const target = useButton();
      target.click();
      target.click();
      expect(openTableSession).toHaveBeenCalledOnceWith({ table_id: 7, guest_count: 3, customer_id: 33 });
      answer.next({ session: { id: 1 } });
      target.click();
      expect(openTableSession).toHaveBeenCalledTimes(1);
      expect(host.opened.length).toBe(1);
      expect(toast.success).toHaveBeenCalledOnceWith('Mesa abierta correctamente');
      expect(host.open()).toBeFalse();
    });

    it('sin cliente, cuando es obligatorio, lo dice y no deja abrir', async () => {
      allowAnonymous = false;
      await create(openMode);
      await pick(7);
      expect(text('.anon-hint')).toContain('Selecciona un cliente antes de abrir la mesa');
      expect(useButton().disabled).toBeTrue();
    });

    it('aquí un toque solo la marca, y las ocupadas no se pueden tocar', async () => {
      await create(openMode);
      expect(all('#picker-unavailable button').length).toBe(0);
      await pick(7);
      expect(text('.chosen b')).toBe('Mesa 7 · Salón · 4 puestos');
      expect(openTableSession).not.toHaveBeenCalled();
      expect(host.open()).toBeTrue();
    });

    it('al elegir para una venta no pide comensales ni cliente', async () => {
      allowAnonymous = false;
      await create();
      expect(root().querySelector('.guests')).toBeNull();
      await pick(7);
      expect(host.picked.map((row) => row.id)).toEqual([7]);
    });

    it('si el servidor la rechaza porque ya la abrieron, avisa y vuelve a leer', async () => {
      await create(openMode);
      await pick(7);
      openTableSession.and.returnValue(throwError(() => 'La mesa ya está abierta'));
      floor = FLOOR.map((row) => (row.id === 7 ? table(7, 'occupied') : row));
      await use();
      expect(toast.warning).toHaveBeenCalledOnceWith('Esta mesa ya fue abierta por otro mesero.');
      expect(card(7)).toBeNull();
      expect(host.opened).toEqual([]);
    });
  });

  describe('cabe en pantalla', () => {
    const LONG = 'Terraza jardín junto a la fuente grande';
    const many = (count: number): Table[] =>
      Array.from({ length: count }, (_, i) =>
        table(i + 1, ['available', 'available', 'occupied', 'cleaning', 'reserved'][i % 5], {
          zone: ['Salón', 'Terraza', 'Segundo piso'][i % 3],
          ...(i === 0 ? { name: LONG } : i === 1 ? { name: 'Barra' } : {}),
        }),
      );

    for (const width of [360, 820, 1440]) {
      for (const count of [4, 40, 168]) {
        it(`${count} mesas a ${width} px: nada se corta y los botones quedan a la vista`, async () => {
          if (!frame) return pending('sin iframe');
          floor = many(count);
          await resize(width);
          await create((h) => h.current.set(1));
          expect(innerWidth).toBe(width);

          const dialog = root().querySelector('[role="dialog"]')!.getBoundingClientRect();
          if (width === 360) {
            expect([dialog.left, dialog.top, dialog.width, dialog.height]).toEqual([0, 0, 360, innerHeight]);
          }
          const cancel = button('Cancelar')!;
          const box = cancel.getBoundingClientRect();
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(box.bottom).toBeLessThanOrEqual(innerHeight);
          const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          expect(cancel.contains(top)).toBeTrue();

          const scroller = root().querySelector<HTMLElement>('.scroller')!;
          expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
          for (const el of all('.tile .info > *, .chosen b')) {
            expect(el.scrollWidth).withContext(el.textContent!).toBeLessThanOrEqual(el.clientWidth + 1);
          }
          for (const tile of all('.tile')) {
            const bottom = tile.getBoundingClientRect().bottom;
            expect(tile.querySelector('.info')!.getBoundingClientRect().bottom).toBeLessThanOrEqual(bottom + 0.5);
          }
          const mark = card(1)!.querySelector('.mark')!.getBoundingClientRect();
          for (const line of Array.from(card(1)!.querySelectorAll('.info > *'))) {
            const range = document.createRange();
            range.selectNodeContents(line);
            const box = range.getBoundingClientRect();
            const covered = box.right > mark.left && box.bottom > mark.top + 1;
            expect(covered).withContext(`el chulo tapa «${line.textContent}»`).toBeFalse();
          }
          const cardBox = card(1)!.getBoundingClientRect();
          expect(cardBox.left).toBe(card(1)!.parentElement!.getBoundingClientRect().left);
          expect(card(1)!.querySelector('.name')!.textContent).toBe(LONG);
          const number = card(2)!.querySelector('.number')!.getBoundingClientRect();
          expect(card(2)!.querySelector('.number')!.textContent).toBe('Barra');
          expect(number.width).toBeLessThanOrEqual(62);
        });
      }
    }

    const zoned = (count: number): Table[] =>
      Array.from({ length: count }, (_, i) =>
        table(i + 1, 'available', { zone: i === 1 ? 'Salón de eventos y celebraciones del segundo piso' : `Zona ${i + 1}` }),
      );

    for (const width of [360, 820, 1440]) {
      for (const count of [3, 38]) {
        it(`${count} zonas a ${width} px: buscador a todo el ancho y una sola fila que se desliza`, async () => {
          if (!frame) return pending('sin iframe');
          floor = zoned(count);
          await resize(width);
          await create();
          const tools = root().querySelector<HTMLElement>('.tools')!;
          const row = root().querySelector<HTMLElement>('.zones')!;
          const field = root().querySelector('.search')!.getBoundingClientRect();
          const padding = parseFloat(getComputedStyle(tools).paddingLeft);
          expect(field.width).toBeCloseTo(tools.clientWidth - padding * 2, 0);
          expect(row.getBoundingClientRect().top).toBeGreaterThanOrEqual(field.bottom);

          const chips = all('.zone');
          expect(chips.length).toBe(count + 1);
          expect(new Set(chips.map((el) => Math.round(el.getBoundingClientRect().top))).size).toBe(1);
          expect(row.getBoundingClientRect().width).toBeLessThanOrEqual(tools.clientWidth + 1);
          expect(tools.scrollWidth).toBeLessThanOrEqual(tools.clientWidth);
          expect(getComputedStyle(row).overflowX).toBe('auto');

          // Rueda: desliza la fila; si no hay más, deja pasar el gesto.
          const wheel = (deltaY: number): WheelEvent => {
            const event = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
            row.dispatchEvent(event);
            return event;
          };
          expect(wheel(-100).defaultPrevented).toBeFalse();
          const slides = row.scrollWidth > row.clientWidth;
          if (count === 38) expect(slides).toBeTrue();
          expect(wheel(120).defaultPrevented).toBe(slides);
          expect(row.scrollLeft > 0).toBe(slides);

          // Teclado: una sola parada con Tab, Fin llega a la última y se ve entera.
          expect(chips.filter((el) => el.tabIndex === 0).length).toBe(1);
          const press = (key: string): void => {
            document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
          };
          chips[0].focus();
          press('ArrowRight');
          expect(document.activeElement).toBe(chips[1]);
          press('End');
          expect(document.activeElement).toBe(chips[count]);
          expect(chips[0].getAttribute('aria-pressed')).toBe('true');
          const last = chips[count].getBoundingClientRect();
          expect(last.left).toBeGreaterThanOrEqual(row.getBoundingClientRect().left - 1);
          expect(last.right).toBeLessThanOrEqual(row.getBoundingClientRect().right + 1);
          chips[count].click();
          await fixture.whenStable();
          expect(cardIds()).toEqual([count]);
        });
      }

      it(`ocupada marcada y pregunta a ${width} px: nada se corta`, async () => {
        if (!frame) return pending('sin iframe');
        floor = swap(2, table(2, 'occupied', { active_session: account(50, { customer_label: 'María Fernanda Rodríguez de la Hoz' }) }));
        await resize(width);
        await create();
        if (width === 360) root().querySelector<HTMLElement>('.toggle')!.click();
        await fixture.whenStable();
        await pick(2);
        for (const el of all('.foot button')) {
          expect(el.scrollWidth).withContext(el.textContent!).toBeLessThanOrEqual(el.clientWidth + 1);
          expect(el.getBoundingClientRect().bottom).toBeLessThanOrEqual(innerHeight);
        }
        replaceButton()!.click();
        await fixture.whenStable();
        const dialog = all('[role="dialog"]')[1];
        const box = dialog.getBoundingClientRect();
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(innerWidth);
        for (const el of Array.from(dialog.querySelectorAll('button'))) {
          expect(el.scrollWidth).withContext(el.textContent!).toBeLessThanOrEqual(el.clientWidth + 1);
        }
      });
    }
  });
});
