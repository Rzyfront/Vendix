import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { Table, TableAccountSummary, TableSessionSummary } from '../../interfaces';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { HOME_PANEL_ID } from '../../../../dashboard/home-panels/home-panel-memory.service';
import { OccupiedTablesBoardComponent } from './occupied-tables-board.component';

const NOW = new Date('2026-12-20T18:00:00.000Z').getTime();

function account(patch: Partial<TableAccountSummary> = {}): TableAccountSummary {
  return {
    item_count: 3,
    to_fire_count: 0,
    in_kitchen_count: 0,
    to_deliver_count: 0,
    money: { grand_total: 50000, balance_due: 50000, payment_state: 'unpaid' },
    ...patch,
  };
}

function table(
  id: number,
  patch: Partial<Table> = {},
  session: Partial<TableSessionSummary> | null = {},
): Table {
  return {
    id,
    store_id: 1,
    name: `Mesa ${id}`,
    zone: 'Salón',
    capacity: 4,
    status: 'occupied',
    pos_x: null,
    pos_y: null,
    created_at: '',
    updated_at: '',
    active_session: session && {
      id: id * 10,
      order_id: id * 100,
      opened_by: 7,
      waiter: { id: 7, first_name: 'Luisa', last_name: 'Pérez' },
      opened_at: '2026-12-20T16:48:00.000Z',
      closed_at: null,
      guest_count: 2,
      customer_label: null,
      account: account(),
      ...session,
    },
    ...patch,
  };
}

/** 1 libre; 9 marcada ocupada por el QR pero sin cuenta; las demás, abiertas. */
const TABLES = [
  table(1, { status: 'available' }, null),
  table(9, { status: 'occupied', effective_status: 'occupied' }, null),
  table(2, { zone: 'Terraza' }, { customer_label: 'Señora de rojo' }),
  table(3, {}, { account: account({ in_kitchen_count: 2, to_deliver_count: 1 }) }),
  table(4, {}, {
    waiter: { id: 8, first_name: 'Andrés', last_name: 'Núñez' },
    account: account({ money: { grand_total: 50000, balance_due: 20000, payment_state: 'partial' } }),
  }),
];

describe('OccupiedTablesBoardComponent (QUI-1326)', () => {
  let fixture: ComponentFixture<OccupiedTablesBoardComponent>;

  const el = () => fixture.nativeElement as HTMLElement;
  const texts = (id: string) =>
    Array.from(el().querySelectorAll(`[data-testid="${id}"]`)).map((node) =>
      (node.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
  const names = () => fixture.componentInstance.visibleCards().map((card) => card.name);
  const show = async (tables: Table[], inputs: Record<string, unknown> = {}) => {
    fixture.componentRef.setInput('tables', tables);
    for (const [key, value] of Object.entries(inputs)) fixture.componentRef.setInput(key, value);
    await fixture.whenStable();
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [OccupiedTablesBoardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: HOME_PANEL_ID, useValue: 'my_restaurant' },
        { provide: AuthFacade, useValue: { userStore: signal({ id: 5 }), userId: signal(1) } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            loadCurrency: () => undefined,
            format: (value: number) => `$${value}`,
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(OccupiedTablesBoardComponent);
  });

  it('muestra solo las mesas con cuenta abierta, con todos sus datos', async () => {
    await show(TABLES);
    const cards = texts('occupied-card');
    expect(cards.length).toBe(3);
    for (const piece of [
      'Mesa 2', 'Terraza', 'Señora de rojo', 'Mesero: Luisa Pérez', 'Lista para cobrar',
      'Personas2/4', 'Productos3', 'Total$50000', 'Saldo pendiente$50000',
    ]) {
      expect(cards[0]).toContain(piece);
    }
    expect(cards[1]).toContain('En cocina2');
    expect(cards[1]).toContain('Por entregar1');
    expect(cards[2]).toContain('Pago parcial');
    expect(cards[2]).toContain('Saldo pendiente$20000');
  });

  it('deriva el estado de la cuenta', async () => {
    const cases: Array<[Partial<TableSessionSummary>, string]> = [
      [{ account: account({ item_count: 0 }) }, 'ordering'],
      [{ account: account({ to_fire_count: 1, to_deliver_count: 1 }) }, 'ordering'],
      [{ account: account({ to_fire_count: 1, in_kitchen_count: 1 }) }, 'in_kitchen'],
      [{ account: account({ to_deliver_count: 1 }) }, 'to_deliver'],
      [{ account: account() }, 'to_charge'],
      [{ account: account({ in_kitchen_count: 1, money: { grand_total: 1, balance_due: 0, payment_state: 'paid' } }) }, 'paid'],
      [{ account: account({ money: { grand_total: 1, balance_due: 0, payment_state: 'credit' } }) }, 'credit'],
      [{ account: account({ money: null }), paid_at: '2026-12-20T17:00:00.000Z' }, 'paid'],
    ];
    await show(cases.map(([session], i) => table(i + 1, {}, session)));
    expect(fixture.componentInstance.cards().map((card) => String(card.status))).toEqual(
      cases.map(([, status]) => status),
    );
  });

  it('el aviso de pago la muestra pagada y sin saldo; si agregan productos, manda el saldo', async () => {
    const partial = account({ money: { grand_total: 90000, balance_due: 40000, payment_state: 'partial' } });
    await show([table(1), table(2, {}, { account: partial })], { paidSessionIds: new Set([10, 20]) });
    const [paid, reopened] = fixture.componentInstance.cards();
    expect([paid.status, paid.money?.balance_due]).toEqual(['paid', 0]);
    expect([reopened.status, reopened.money?.balance_due]).toEqual(['partial', 40000]);
  });

  it('una marca vieja de un cobro anulado no la muestra pagada; una cuenta de $0, sí', async () => {
    const paid_at = '2026-12-20T17:00:00.000Z';
    const free = account({ money: { grand_total: 0, balance_due: 0, payment_state: 'unpaid' } });
    await show([table(1, {}, { paid_at }), table(2, {}, { paid_at, account: free })]);
    expect(fixture.componentInstance.cards().map((card) => String(card.status))).toEqual(['to_charge', 'paid']);
  });

  it('busca por mesa, zona, mesero, cliente o alias sin distinguir tildes ni mayúsculas', async () => {
    await show(TABLES);
    const page = fixture.componentInstance;
    const expected: Array<[string, string[]]> = [
      ['MESA 3', ['Mesa 3']],
      ['terraza', ['Mesa 2']],
      ['SALON', ['Mesa 3', 'Mesa 4']],
      ['nunez', ['Mesa 4']],
      ['senora rojo', ['Mesa 2']],
      ['no existe', []],
    ];
    for (const [term, found] of expected) {
      page.search.set(term);
      expect(names()).withContext(term).toEqual(found);
    }
  });

  it('el buscador de la pantalla filtra, y «Limpiar filtros» lo vacía', async () => {
    await show(TABLES);
    const box = el().querySelector('input') as HTMLInputElement;
    box.value = 'zzz';
    box.dispatchEvent(new Event('input'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    await fixture.whenStable();
    expect(texts('occupied-card')).toEqual([]);
    expect(el().textContent).toContain('Ninguna mesa ocupada coincide');

    fixture.componentInstance.clearFilters();
    await fixture.whenStable();
    expect(box.value).toBe('');
    expect(texts('occupied-card').length).toBe(3);
  });

  it('filtra por estado con sus cantidades, como Estaciones', async () => {
    await show(TABLES);
    expect(texts('occupied-filter')).toEqual([
      'Todas (3)', 'En cocina (1)', 'Lista para cobrar (1)', 'Pago parcial (1)',
    ]);
    (el().querySelectorAll('[data-testid="occupied-filter"]')[1] as HTMLElement).click();
    await fixture.whenStable();
    expect(names()).toEqual(['Mesa 3']);
  });

  it('agrupa por zona con su conteo, «Sin zona» al final y sin grupos vacíos al filtrar', async () => {
    await show([table(5, { zone: null }), table(6, { zone: '  ' }), ...TABLES]);
    const zones = () =>
      Array.from(el().querySelectorAll('[data-testid="occupied-zone"]')).map((node) => [
        node.querySelector('h2')?.textContent?.trim(),
        node.querySelector('h2 + p')?.textContent?.replace(/\s+/g, ' ').trim(),
        Array.from(node.querySelectorAll('[data-testid="occupied-zone-status"]')).map((chip) =>
          chip.textContent?.replace(/\s+/g, ' ').trim(),
        ),
        node.querySelectorAll('[data-testid="occupied-card"]').length,
      ]);
    expect(zones()).toEqual([
      ['Terraza', '1 mesa', ['1 Lista para cobrar'], 1],
      ['Salón', '2 mesas', ['1 En cocina', '1 Pago parcial'], 2],
      ['Sin zona', '2 mesas', ['2 Lista para cobrar'], 2],
    ]);

    fixture.componentInstance.search.set('mesa 3');
    await fixture.whenStable();
    expect(zones()).toEqual([['Salón', '1 mesa', ['1 En cocina'], 1]]);
  });

  it('el buscador sigue a la vista con su texto aunque se cierre la última mesa', async () => {
    await show(TABLES);
    const box = el().querySelector('input') as HTMLInputElement;
    box.value = 'terraza';
    box.dispatchEvent(new Event('input'));
    await new Promise((resolve) => setTimeout(resolve, 250));

    await show([TABLES[0]]);
    expect(el().textContent).toContain('No hay mesas ocupadas');
    await show(TABLES);
    expect(el().querySelector('input')).toBe(box);
    expect(box.value).toBe('terraza');
    expect(names()).toEqual(['Mesa 2']);
  });

  it('cuenta el tiempo como cronómetro, con un solo reloj', async () => {
    jasmine.clock().install();
    try {
      jasmine.clock().mockDate(new Date(NOW));
      fixture.componentRef.setInput('tables', []); // `TestBed.tick()` también pinta este.
      const clocked = TestBed.createComponent(OccupiedTablesBoardComponent);
      clocked.componentRef.setInput('tables', TABLES);
      TestBed.tick();
      const opened = new Date('2026-12-20T16:48:00.000Z').getTime();
      expect(clocked.componentInstance.elapsed(opened)).toBe('01:12:00');
      expect(clocked.nativeElement.textContent).toContain('01:12:00');
      jasmine.clock().tick(2000);
      expect(clocked.componentInstance.elapsed(opened)).toBe('01:12:02');
      clocked.destroy();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('cada estado lleva su punto; «Por entregar» y «Pago parcial» no se confunden', async () => {
    await show(TABLES);
    expect(el().querySelectorAll('[data-testid="occupied-filter-dot"]').length).toBe(3);
    const meta = fixture.componentInstance.statusMeta;
    expect(meta.to_deliver.border).not.toBe(meta.ordering.border);
    expect(meta.to_deliver.dot).not.toBe(meta.ordering.dot);
    expect(meta.partial.variant).toBe('warning');
  });

  describe('abrir la cuenta y opciones', () => {
    let opened: number[];
    let options: number[];
    const find = (selector: string) => el().querySelector(selector) as HTMLElement;

    beforeEach(async () => {
      await show(TABLES, { actionTableIds: new Set([2, 3]) });
      opened = [];
      options = [];
      fixture.componentInstance.tableClicked.subscribe((t) => opened.push(t.id));
      fixture.componentInstance.tableOptions.subscribe(({ table: t, anchor }) => {
        options.push(t.id);
        expect(anchor.getAttribute('aria-label')).toBe(`Opciones de ${t.name}`);
      });
    });

    it('sin acciones permitidas la tarjeta no lleva «⋯» (QUI-1389)', () => {
      expect(find('[aria-label="Ver cuenta de Mesa 4"]')).not.toBeNull();
      expect(find('[aria-label="Opciones de Mesa 4"]')).toBeNull();
    });

    it('el pie lleva «Ver cuenta» y el menú «⋯»', () => {
      const buttons = find('[data-testid="occupied-card"]').querySelectorAll('button');
      expect(Array.from(buttons).map((b) => b.getAttribute('aria-label'))).toEqual([
        'Ver cuenta de Mesa 2',
        'Opciones de Mesa 2',
      ]);
      expect(buttons[0].textContent).toContain('Ver cuenta');
    });

    it('tocar la tarjeta abre la cuenta una sola vez, por dentro o por el borde', () => {
      find('[data-testid="occupied-card-open"] span').click();
      expect(opened).toEqual([2]);
      find('[data-testid="occupied-card"]').click();
      expect(opened).toEqual([2, 2]);
    });

    it('«Ver cuenta» abre la cuenta una sola vez', () => {
      find('[aria-label="Ver cuenta de Mesa 2"]').click();
      expect(opened).toEqual([2]);
      expect(options).toEqual([]);
    });

    it('el «⋯» pide las opciones y no abre la cuenta', () => {
      find('[aria-label="Opciones de Mesa 2"]').click();
      expect(options).toEqual([2]);
      expect(opened).toEqual([]);
    });

    it('con el teclado, Enter y Espacio abren la cuenta; en los botones del pie no', () => {
      const card = find('[data-testid="occupied-card-open"]');
      expect(card.getAttribute('role')).toBe('button');
      expect(card.tabIndex).toBe(0);
      expect(card.querySelector('button')).toBeNull();
      const press = (target: HTMLElement, key: string) => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        return event.defaultPrevented;
      };
      expect(press(card, 'Enter')).toBeTrue();
      expect(press(card, ' ')).toBeTrue();
      expect(opened).toEqual([2, 2]);
      press(find('[aria-label="Opciones de Mesa 2"]'), 'Enter');
      expect(opened).toEqual([2, 2]);
    });
  });

  it('muestra personas sobre capacidad y lo que falta enviar a cocina', async () => {
    await show([
      table(2, {}, { account: account({ to_fire_count: 2 }) }),
      table(3, { capacity: null }, { guest_count: null }),
    ]);
    const cards = texts('occupied-card');
    expect(cards[0]).toContain('Personas2/4');
    expect(cards[0]).toContain('Sin enviar a cocina2');
    expect(cards[1]).toContain('Personas—/∞');
    expect(cards[1]).not.toContain('Sin enviar a cocina');
  });

  it('sin permiso para ver montos, la tarjeta no pinta total ni saldo', async () => {
    await show([table(2, {}, { account: account({ money: null }) })]);
    expect(texts('occupied-card')[0]).not.toContain('Total');
    expect(texts('occupied-card')[0]).not.toContain('Saldo');
  });

  it('distingue carga, error y vacío, y recargar no borra lo que ya se ve', async () => {
    await show([], { loading: true });
    expect(el().textContent).toContain('Cargando mesas ocupadas');
    await show([], { loading: false, failed: true });
    expect(el().textContent).toContain('No se pudo cargar el mapa de mesas');
    await show([TABLES[0]], { failed: false });
    expect(el().textContent).toContain('No hay mesas ocupadas');
    await show(TABLES, { loading: true });
    expect(texts('occupied-card').length).toBe(3);
  });

  it('QUI-1328: en media pantalla las columnas salen del ancho propio', async () => {
    await show(TABLES);
    const grid = () => el().querySelector<HTMLElement>('[data-testid="occupied-card"]')!.parentElement!;
    expect(grid().classList).toContain('xl:grid-cols-4');
    expect(grid().style.gridTemplateColumns).toBe('');
    await show(TABLES, { compact: true });
    expect(grid().classList).not.toContain('xl:grid-cols-4');
    expect(grid().style.gridTemplateColumns).toContain('auto-fill');
  });

  it('en el Panel principal recuerda la búsqueda y el estado al volver', async () => {
    await show(TABLES);
    fixture.componentInstance.search.set('terraza');
    fixture.componentInstance.statusFilter.set('to_charge');
    await fixture.whenStable();
    fixture.destroy();
    fixture = TestBed.createComponent(OccupiedTablesBoardComponent);
    await show(TABLES);
    expect(texts('occupied-card').length).toBe(1);
    expect(fixture.componentInstance.statusFilter()).toBe('to_charge');
    // El texto se ve en el buscador: no queda un filtro invisible.
    expect(fixture.nativeElement.querySelector('app-inputsearch input').value).toBe('terraza');
  });
});
