import { classifyReversalReason } from '../../utils/reversal-reason.util';
import { buildReviewSignals } from './sale-reversals.signals';
import { UNKNOWN_PERSON, type ReversalRow, type SaleContext } from './sale-reversals.types';

const ana = { id: 7, name: 'Ana' };
const luis = { id: 8, name: 'Luis' };
const t = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00Z`);

const row = (partial: Partial<ReversalRow>): ReversalRow => ({
  key: 'k',
  kind: 'cancellation',
  scope: 'item',
  whole_order: false,
  order_id: 1,
  order_item_id: 1,
  product_id: 1,
  product_name: 'Café',
  quantity: 1,
  amount: 1000,
  base: 1000,
  tax: 0,
  at: t('12:00'),
  reason: 'Demora',
  reason_category: 'delay',
  person: ana,
  tags: [],
  stage: 'before_send',
  delivered_at: null,
  delivered_by: null,
  food: null,
  station: null,
  unexplained: false,
  explanation: null,
  cost: null,
  refund_id: null,
  refund_method: null, refund_paid_by: [], refund_other: 0, refund_cash: 0, refund_unrecorded: 0,
  minutes_since_payment: null,
  items: [],
  ...partial,
});

const sales = (partial: Partial<SaleContext> = {}) =>
  new Map<number, SaleContext>(
    Array.from({ length: 20 }, (_, i) => [
      i + 1,
      {
        order_id: i + 1,
        order_number: `ORD-${i + 1}`,
        created_at: t('10:00'),
        state: 'finished',
        grand_total: 5000,
        sold_total: 5000,
        customer_name: null,
        seller: ana,
        collector: ana,
        paid_at: t('11:00'),
        payment_methods: [],
        payments: [], given_back: [],
        paid_in_cash: false,
        table_name: null,
        session_closings: [],
        ...partial,
      },
    ]),
  );

const types = (rows: ReversalRow[], context = sales()) =>
  buildReviewSignals(rows, context).map((s) => s.type);

describe('QUI-1349 · «Para revisar»', () => {
  it('una cancelación normal no aparece', () => {
    expect(types([row({})])).toEqual([]);
  });

  it('entregado y luego cancelado: un caso por venta, y dice si fue con efectivo', () => {
    const signals = buildReviewSignals(
      [row({ stage: 'delivered' }), row({ stage: 'delivered', product_name: 'Torta', amount: 500 })],
      sales({ paid_in_cash: true }),
    );
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      title: 'Entregado y luego cancelado, en una venta con efectivo',
      explanation: 'Café, Torta: se canceló después de haberse entregado.',
      amount: 1500,
      person: 'Ana',
      orders: [{ order_id: 1, order_number: 'ORD-1' }],
    });
  });

  it('misma persona que cobró, en la última hora antes del cierre', () => {
    const near = sales({ session_closings: [t('12:59')] });
    expect(types([row({ kind: 'refund' })], near)).toEqual(['same_person_near_close']);
    expect(types([row({ person: luis })], near)).toEqual([]);
    expect(types([row({})], sales({ session_closings: [t('13:01')] }))).toEqual([]);
    expect(types([row({})], sales({ session_closings: [t('11:59')] }))).toEqual([]);
  });

  it('cancela mucho más que el resto del equipo', () => {
    const many = [1, 2, 3, 4, 5].map((id) =>
      row({ order_id: id, reason: `motivo ${'abcde'[id - 1]}rio`, at: t(`1${id}:00`) }),
    );
    expect(types(many)).toEqual([]); // sin equipo con quien comparar
    const signals = buildReviewSignals([...many, row({ order_id: 9, person: luis })], sales());
    expect(signals.map((s) => s.type)).toEqual(['above_team']);
    expect(signals[0].explanation).toBe(
      'Canceló en 5 ventas; las demás personas que cancelaron promedian 1.',
    );
  });

  it('filtrar por la persona no esconde el caso: se compara con todo el período', () => {
    const mine = [1, 2, 3, 4, 5].map((id) => row({ order_id: id, at: t(`1${id}:00`) }));
    const period = [...mine, row({ order_id: 9, person: luis })];
    const [signal] = buildReviewSignals(mine, sales(), period);
    expect(signal).toMatchObject({ type: 'above_team', person: 'Ana' });
    // Y quien no está en el filtro tampoco aparece.
    expect(buildReviewSignals([period[5]], sales(), period)).toEqual([]);
  });

  it('una sola persona cancela todo: es un caso solo si alguien más trabaja en la tienda', () => {
    const mine = [1, 2, 3, 4, 5].map((id) => row({ order_id: id, at: t(`1${id}:00`) }));
    expect(types(mine)).toEqual([]);
    const [signal] = buildReviewSignals(mine, sales({ seller: luis }));
    expect(signal).toMatchObject({
      type: 'above_team',
      title: 'Una sola persona hizo todas las cancelaciones',
    });
    expect(types(mine.slice(1), sales({ seller: luis }))).toEqual([]);
  });

  it('no señala a nadie por repetir un texto que escribe el sistema', () => {
    const run = (reason: string) =>
      [1, 2, 3].map((id) =>
        row({ order_id: id, at: t(`12:0${id}`), reason, reason_category: classifyReversalReason(reason) }),
      );
    expect(types(run('Cancelado en cocina'))).toEqual([]);
    expect(types(run('Pago en línea no completado en 2 horas: cancelación automática'))).toEqual([]);
    expect(types(run('Agotado'))).toEqual(['repeated_reason']);
  });

  it('tres ventas seguidas con el mismo motivo, no tres productos de la misma', () => {
    const run = [1, 2, 3].map((id) => row({ order_id: id, at: t(`12:0${id}`) }));
    expect(types(run)).toEqual(['repeated_reason']);
    expect(types(run.map((r) => ({ ...r, order_id: 1 })))).toEqual([]);
    expect(types([run[0], run[1], row({ order_id: 3, at: t('14:00') })])).toEqual([]);
  });

  it('motivo sin sentido', () => {
    expect(types([row({ reason: 'asdf' })])).toEqual(['meaningless_reason']);
  });

  it('nunca señala por equipo, cierre o repetición a quien no quedó registrado', () => {
    const rows = Array.from({ length: 6 }, (_, i) =>
      row({ order_id: i + 1, person: UNKNOWN_PERSON }),
    );
    expect(types(rows, sales({ session_closings: [t('12:30')], collector: UNKNOWN_PERSON }))).toEqual([]);
  });

  it('no usa palabras que acusen', () => {
    const text = JSON.stringify(
      buildReviewSignals(
        [1, 2, 3, 4, 5, 6].map((id) => row({ order_id: id, stage: 'delivered', reason: 'xx' }))
          .concat(row({ order_id: 7, person: luis })),
        sales({ session_closings: [t('12:30')] }),
      ),
    );
    expect(text).not.toMatch(/fraude|robo|sospech/i);
  });
});
