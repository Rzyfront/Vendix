import { buildVendixPrint, inStore } from '../../../testing/vendix-print.fixture';
import { kitchenCorrectionDocumentId } from '../kitchen-fire/kitchen-correction-document.util';

/**
 * QUI-1494 — «Una tienda con reglas actuales imprime exactamente igual después de
 * actualizar». El resultado esperado (`__snapshots__`) se generó con el código de
 * ANTES del cambio (8768d78301): no se regenera para que pase.
 */
const STORE = 1;
const COCINA = 11;
const BARRA = 12;
const REQUEST = '7b1f3c1e-6a53-4c0e-9a51-0f4d1a3f6f10';

type Rule = 'general' | number;
const KITCHEN_RULES: Record<string, Rule[]> = {
  'sin reglas': [],
  general: ['general'],
  cocina: [COCINA],
  barra: [BARRA],
  'cocina y barra': [COCINA, BARRA],
  'general y barra': ['general', BARRA],
  'área borrada y general': ['general', 99],
};
const REGISTER_RULES: Record<string, Rule[]> = {
  'sin reglas': [],
  general: ['general'],
  'caja 31': [31],
  'cajas 31 y 32': [31, 32],
  'general y caja 32': ['general', 32],
  'caja borrada': [99],
};
const PRINTER_STATES: Record<string, (printer: any, agent: any) => void> = {
  lista: () => undefined,
  apagada: (printer) => (printer.is_active = false),
  'sin papel': (printer) => (printer.is_available = false),
  'sin conexión': (_printer, agent) => (agent.last_seen_at = new Date(0)),
};

function store() {
  const t = buildVendixPrint();
  const principal = t.linkAgent(STORE, 'Principal');
  const area = t.linkAgent(STORE, 'Propia');
  t.db.add('kds', { id: COCINA, store_id: STORE, name: 'Cocina', is_active: true, is_default: true });
  t.db.add('kds', { id: BARRA, store_id: STORE, name: 'Barra', is_active: true, is_default: false });
  t.db.add('cash_registers', { id: 31, store_id: STORE, name: 'Caja 1' });
  t.db.add('cash_registers', { id: 32, store_id: STORE, name: 'Caja 2' });
  t.db.add('orders', { id: 50, store_id: STORE, order_number: 'ORD-50' });
  t.db.add('dispatch_notes', { id: 60, store_id: STORE, dispatch_number: 'R-60' });
  const ticket = (id: number, kds_id: number, items: any[]) =>
    t.db.add('kitchen_tickets', { id, store_id: STORE, order_id: 50, kds_id, daily_number: 7, items });
  const item = (id: number, kds_id: number | null) => ({ id, status: 'pending', product: { kds_id } });
  ticket(70, COCINA, [item(1, null), item(2, BARRA)]);
  ticket(71, BARRA, [item(3, BARRA)]);
  return { ...t, principal, area };
}

const name = (t: ReturnType<typeof store>, job: any) =>
  `${job.document_id}→${t.db.rows('print_printers').find((p) => p.id === job.printer_id)!.name}×${job.copies}`;

/** Qué hojas salieron directo y cuáles quedan para el navegador, en una línea. */
async function outcome(
  t: ReturnType<typeof store>,
  run: () => Promise<{ browser_documents?: string[]; job?: unknown }>,
  userId?: number,
): Promise<string> {
  t.db.tables.print_jobs = [];
  const sent = await inStore(STORE, run, userId);
  const browser = sent.browser_documents ?? (sent.job ? [] : ['local']);
  return [
    ...t.db.rows('print_jobs').map((job) => name(t, job)),
    ...browser.map((id) => `${id}→navegador`),
  ].join(' ');
}

describe('QUI-1494 — las reglas actuales dan el mismo resultado', () => {
  describe.each(['physical', 'hybrid'])('comandas, cocina %s', (kitchen_mode) => {
    it.each(Object.keys(KITCHEN_RULES))('%s', async (rules) => {
      const results: Record<string, string[]> = {};
      for (const [state, apply] of Object.entries(PRINTER_STATES)) {
        for (const kitchen_to_register of [false, true]) {
          const t = store();
          t.db.add('store_settings', { store_id: STORE, settings: { restaurant: { kitchen_mode } } });
          for (const rule of KITCHEN_RULES[rules]) {
            const [printer] = (rule === BARRA ? t.area : t.principal).printers;
            t.route(STORE, 'kitchen_ticket', printer, rule === 'general' ? {} : { kds_id: rule, copies: 2 });
          }
          if (kitchen_to_register) t.route(STORE, 'pos_sale_ticket', t.principal.printers[0]);
          apply(t.area.printers[0], t.area.agent);
          const send = (document_id: string, trigger: 'auto' | 'manual') =>
            outcome(t, () =>
              t.jobs.enqueue(
                { format_type: 'kitchen_ticket', document_id, trigger, request_id: REQUEST },
                { kitchen_to_register },
              ),
            );
          const key = `Barra ${state}${kitchen_to_register ? ', sale sola' : ''}`;
          results[key] = [
            await send('70', 'auto'),
            await send('70', 'manual'),
            await send('71:round', 'auto'),
            await send(kitchenCorrectionDocumentId(70, 2, 1, 3), 'manual'),
          ];
        }
      }
      expect(results).toMatchSnapshot();
    });
  });

  it.each(Object.keys(REGISTER_RULES))('tickets, cierres y hojas de pantalla: %s', async (rules) => {
    const results: Record<string, string[]> = {};
    for (const [state, apply] of Object.entries(PRINTER_STATES)) {
      const t = store();
      t.db.add('cash_register_sessions', { id: 81, store_id: STORE, opened_by: 9, status: 'open', cash_register_id: 32 });
      for (const format of ['pos_sale_ticket', 'cash_session_close']) {
        for (const rule of REGISTER_RULES[rules]) {
          const [printer] = (rule === 32 ? t.area : t.principal).printers;
          t.route(STORE, format, printer, rule === 'general' ? {} : { cash_register_id: rule });
        }
      }
      if (rules === 'general') t.route(STORE, 'dispatch_note', t.area.printers[0]);
      apply(t.area.printers[0], t.area.agent);
      const send = (format_type: any, document_id: string, cash_register_id?: number, userId?: number) =>
        outcome(
          t,
          () => t.jobs.enqueue({ format_type, document_id, trigger: 'manual', request_id: REQUEST, cash_register_id }),
          userId,
        );
      results[`Propia ${state}`] = [
        await send('pos_sale_ticket', '50', 31),
        await send('pos_sale_ticket', '50', 32),
        await send('pos_sale_ticket', '50'),
        await send('pos_sale_ticket', '50', undefined, 9),
        await send('cash_session_close', '81'),
        await send('dispatch_note', '60'),
        await outcome(
          t,
          () =>
            t.jobs.enqueueLocal({
              document: 'pre_bill', document_id: 'cart', title: 'Cuenta', html: '<html><body>1</body></html>',
              copies: 1, width_mm: 80, printable_width_mm: 72, content_width_mm: 72, request_id: REQUEST,
            }),
          9,
        ),
      ];
    }
    expect(results).toMatchSnapshot();
  });
});
