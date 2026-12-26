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
import { PosOpenTableModalComponent, TABLE_PICKER_CHECK_MS, TABLE_PICKER_REFRESH_MS } from './pos-open-table-modal.component';

@Component({
  standalone: true,
  imports: [PosOpenTableModalComponent],
  template: `
    <app-pos-open-table-modal
      [isOpen]="open()"
      (isOpenChange)="open.set($event)"
      [selectOnly]="selectOnly()"
      [customer]="customer()"
      (tableSelected)="picked.push($event)"
      (sessionOpened)="opened.push($event)"
    ></app-pos-open-table-modal>
  `,
})
class HostComponent {
  readonly open = signal(true);
  readonly selectOnly = signal(true);
  readonly customer = signal<PosCustomer | null>(null);
  readonly picked: Table[] = [];
  readonly opened: unknown[] = [];
}

function table(id: number, status = 'available', extra: Record<string, unknown> = {}): Table {
  return {
    id, name: `Mesa ${id}`, zone: 'Salón', capacity: 4, status, effective_status: status, ...extra,
  } as unknown as Table;
}

/** Se arma en cada prueba: «35 min» cuenta desde que empieza, no desde que cargó el archivo. */
const newFloor = (): Table[] => [
  table(2, 'occupied', { active_session: { opened_at: new Date(Date.now() - 35 * 60_000).toISOString() } }),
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
  let toast: jasmine.SpyObj<ToastService>;
  let navigate: jasmine.Spy;
  const frame = window.frameElement as HTMLElement | null;
  const frameStyle = frame?.getAttribute('style') ?? '';

  const root = (): HTMLElement => fixture.nativeElement;
  const all = (selector: string): HTMLElement[] => Array.from(root().querySelectorAll<HTMLElement>(selector));
  const text = (selector: string): string => (root().querySelector(selector)?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const card = (id: number): HTMLButtonElement | null => root().querySelector(`[data-table-id="${id}"]`);
  const cardIds = (): number[] => all('.pick').map((el) => Number(el.dataset['tableId']));
  const useButton = (): HTMLButtonElement => root().querySelector('.use button')!;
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
    permissions = ['store:tables:create'];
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
        { provide: PosRestaurantIntegrationService, useValue: { listTables, openTableSession } },
        { provide: StoreSettingsFacade, useValue: { pos: () => ({ allow_anonymous_sales: allowAnonymous }) } },
        { provide: AuthFacade, useValue: { userPermissions: () => permissions, userRoles: () => [] } },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP') } },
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

    it('el buscador encuentra por número y Enter marca la única que coincide, sin usarla', async () => {
      await create();
      const field = await search('10');
      expect(cardIds()).toEqual([10]);
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await fixture.whenStable();
      expect(text('.chosen b')).toBe('Mesa 10 · Salón · 4 puestos');
      expect(host.picked).toEqual([]);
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
      expect(all('#picker-unavailable li').length).toBe(0);
      button('Ver las demás')!.click();
      await fixture.whenStable();
      expect(all('#picker-unavailable li').length).toBe(2);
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

  describe('qué se puede elegir', () => {
    it('ocupadas y reservadas salen con su motivo y no son botones', async () => {
      await create();
      const items = all('#picker-unavailable li');
      expect(items[0].querySelector('.sr-only')!.textContent).toContain('Mesa 2, Ocupada 35 min, Salón, 4 puestos');
      expect(items.every((li) => !li.querySelector('button, [role="radio"], [tabindex]'))).toBeTrue();
      items[0].click();
      items[0].querySelector<HTMLElement>('.tile')!.click();
      await fixture.whenStable();
      expect(useButton().disabled).toBeTrue();
    });

    it('la marca, la nombra en el botón y no hace nada hasta tocarlo', async () => {
      await create();
      await pick(7);
      expect(card(7)!.getAttribute('aria-checked')).toBe('true');
      expect(card(7)!.querySelector('.mark')).not.toBeNull();
      expect(text('.chosen b')).toBe('Mesa 7 · Salón · 4 puestos');
      expect(useButton().textContent!.trim()).toBe('Usar Mesa 7');
      expect(listTables).toHaveBeenCalledTimes(1);
      expect(host.picked).toEqual([]);

      await use();
      expect(host.picked.map((row) => row.id)).toEqual([7]);
      expect(openTableSession).not.toHaveBeenCalled();
      expect(host.open()).toBeFalse();
    });

    it('una mesa en limpieza se puede usar', async () => {
      await create();
      await pick(9);
      await use();
      expect(host.picked.map((row) => row.id)).toEqual([9]);
    });

    it('las flechas pasan de una mesa a otra y no llegan al cobro que está debajo', async () => {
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
        card(7)!.focus();
        await press('ArrowRight');
        expect(document.activeElement).toBe(card(10));
        expect(text('.chosen b')).toContain('Mesa 10');
        await press('ArrowLeft');
        await press('ArrowDown');
        expect(document.activeElement).toBe(card(9));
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

  describe('otra persona ocupa la mesa', () => {
    it('al usarla se comprueba: avisa, la suelta y no la entrega', async () => {
      await create();
      await pick(7);
      floor = FLOOR.map((row) => (row.id === 7 ? table(7, 'occupied') : row));
      await use();
      expect(host.picked).toEqual([]);
      expect(host.open()).toBeTrue();
      expect(text('.notice')).toBe('Mesa 7 se acaba de ocupar. Elige otra.');
      expect(card(7)).toBeNull();
      expect(useButton().disabled).toBeTrue();

      await pick(10);
      expect(root().querySelector('.notice')).toBeNull();
      await use();
      expect(host.picked.map((row) => row.id)).toEqual([10]);
    });

    it('si no se puede comprobar, no la entrega y deja reintentar', async () => {
      await create();
      await pick(7);
      listTables.and.returnValue(throwError(() => 'Sin conexión'));
      await use();
      expect(host.picked).toEqual([]);
      expect(text('.notice')).toContain('No pudimos comprobar que Mesa 7 siga libre');
      expect(useButton().disabled).toBeFalse();
    });

    it('doble toque: una sola comprobación y una sola entrega', async () => {
      await create();
      await pick(7);
      const answer = new Subject<Table[]>();
      listTables.calls.reset();
      listTables.and.returnValue(answer);
      const target = useButton();
      target.click();
      target.click();
      await fixture.whenStable();
      expect(useButton().textContent!.trim()).toBe('Comprobando…');
      await pick(10);
      expect(text('.chosen b')).toContain('Mesa 7');
      answer.next(floor);
      target.click();
      expect(listTables).toHaveBeenCalledTimes(1);
      expect(host.picked.map((row) => row.id)).toEqual([7]);
    });

    it('cancelar durante la comprobación no deja mesa elegida', async () => {
      await create();
      await pick(7);
      const answer = new Subject<Table[]>();
      listTables.and.returnValue(answer);
      useButton().click();
      button('Cancelar')!.click();
      await fixture.whenStable();
      answer.next(floor);
      expect(host.picked).toEqual([]);
    });

    describe('con el modal abierto', () => {
      beforeEach(() => jasmine.clock().install());
      afterEach(() => jasmine.clock().uninstall());

      const openNow = (): void => {
        fixture = TestBed.createComponent(HostComponent);
        host = fixture.componentInstance;
        document.body.appendChild(fixture.nativeElement);
        fixture.detectChanges();
      };

      it('se actualiza solo, avisa y deja de leer al cerrar', () => {
        openNow();
        card(7)!.click();
        fixture.detectChanges();
        floor = FLOOR.map((row) => (row.id === 7 ? table(7, 'reserved') : row));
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

      it('una comprobación que no responde se corta', () => {
        openNow();
        card(7)!.click();
        listTables.and.returnValue(NEVER);
        useButton().disabled = false;
        fixture.detectChanges();
        useButton().click();
        jasmine.clock().tick(TABLE_PICKER_CHECK_MS);
        fixture.detectChanges();
        expect(text('.notice')).toContain('No pudimos comprobar');
        expect(host.picked).toEqual([]);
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

    it('el modo «solo elegir» no pide comensales ni cliente', async () => {
      allowAnonymous = false;
      await create();
      await pick(7);
      expect(root().querySelector('.guests')).toBeNull();
      expect(useButton().disabled).toBeFalse();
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
        it(`${count} mesas a ${width} px: nada se corta y el botón queda a la vista`, async () => {
          if (!frame) return pending('sin iframe');
          floor = many(count);
          await resize(width);
          await create();
          await pick(1);
          expect(innerWidth).toBe(width);

          const dialog = root().querySelector('[role="dialog"]')!.getBoundingClientRect();
          if (width === 360) {
            expect([dialog.left, dialog.top, dialog.width, dialog.height]).toEqual([0, 0, 360, innerHeight]);
          }
          const box = useButton().getBoundingClientRect();
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(box.bottom).toBeLessThanOrEqual(innerHeight);
          const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          expect(useButton().contains(top)).toBeTrue();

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
  });
});
