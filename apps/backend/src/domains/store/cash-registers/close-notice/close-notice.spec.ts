import { CashSessionCloseDataProvider } from '../../print-formats/providers/cash-session-close.provider';
import type { CashSessionCloseReport } from '../sessions/interfaces/cash-session-close-report.interface';
import { buildBlindCloseEmail } from '../sessions/blind-close-email.template';
import { buildCloseNotice } from './close-notice.content';
import { CloseNoticeListener } from './close-notice.listener';
import { CloseNoticeProvider } from './close-notice.provider';

async function sampleReport(): Promise<CashSessionCloseReport> {
  const data = await new CashSessionCloseDataProvider({} as never, {} as never).getSampleData();
  return data.custom_variables!.cash_report as unknown as CashSessionCloseReport;
}
const input = async () => ({
  report: await sampleReport(),
  storeName: 'Tienda <Demo>',
  openedAt: '24/12/2026 08:00',
  closedAt: '24/12/2026 18:00',
});

describe('contenido del cierre (QUI-1379)', () => {
  it('lleva las cifras del cierre a cada canal', async () => {
    const content = await buildCloseNotice(await input());
    expect(content.whatsapp_variables).toEqual(['Caja Principal', 'Ana Torres', '$1.280.000', '$895.000', 'Faltante $5.000']);
    for (const value of ['$1.280.000', '$900.000', '$895.000', 'Faltante $5.000']) {
      expect(content.summary_html).toContain(value);
    }
    expect(content.subject).toMatch(/^Cierre de caja · Caja Principal/);
    expect(content.text).not.toContain('ciego');
  });

  it('el detalle trae todos los renglones del generador del cierre', async () => {
    const data = await input();
    const content = await buildCloseNotice(data);
    const [, ...lines] = buildBlindCloseEmail({ ...data, title: 'Cierre de caja' }).lines;
    const plain = content.detail_html.replace(/<\/td><td[^>]*>/g, ': ').replace(/<[^>]+>/g, '\n').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    expect(lines.filter((line) => line && !plain.includes(line))).toEqual([]);
    expect(content.detail_html).not.toContain('<Demo>');
  });

  it('«Ventas» es lo cobrado en esta caja, no el total de sus órdenes', async () => {
    const data = await input();
    // Orden de $100.000 con $40.000 cobrados aquí, y otra de $30.000 cancelada.
    Object.assign(data.report.sales, { orders_count: 2, subtotal: 130000, taxes: 0, grand_total: 130000 });
    Object.assign(data.report.sales_summary, {
      orders_count: 1, subtotal: 85000, taxes: 0, shipping: 10000, tips: 5000,
      grand_total: 40000, orders_grand_total: 100000, cancelled: { count: 1, total: 30000 },
    });
    const content = await buildCloseNotice(data);
    expect(content.whatsapp_variables[2]).toBe('$40.000');
    expect(content.summary_html).toContain('$40.000');
    for (const line of ['Órdenes: 1', 'Subtotal: $85.000', 'Envíos: $10.000', 'Propinas: $5.000', 'Total cobrado: $40.000', 'Cobradas y luego anuladas (1): $30.000']) {
      expect(content.text.split('\n')).toContain(line);
    }
    expect(content.text + content.summary_html + content.detail_html).not.toContain('$130.000');
  });

  it('trae lo esperado por medio de pago y el motivo de cada retiro, sin repetirlo', async () => {
    const { text, detail_html } = await buildCloseNotice(await input());
    expect(text).toContain('LO QUE DEBE HABER\nEfectivo: $900.000\nTarjeta: $430.000\nTotal: $1.330.000\n');
    expect(text).toContain('Retiro $50.000 (Efectivo) · Ana Torres · Pago a proveedor');
    expect(text.match(/Pago a proveedor/g)).toHaveLength(1);
    expect(detail_html).toContain('LO QUE DEBE HABER');
  });

  it('trae promociones, cupones, productos y la nota de descuadre, como el ticket', async () => {
    const data = await input();
    const plain = await buildCloseNotice(data);
    expect(plain.text).toContain('PROMOCIONES Y CUPONES\nPromoción Promo 2x1 (2): $15.000\nCupón BIENVENIDA (1): $5.000\n');
    expect(plain.text).not.toContain('PRODUCTOS VENDIDOS');
    expect(plain.text).not.toContain('no cuadran');
    data.report.integrity = { sales_match: false, notes: [] };
    data.report.products_sold = {
      rows: [
        { name: 'Combo: café', unit: null, net_quantity: 3, net_amount: 30000 },
        { name: 'Queso', unit: 'kg', net_quantity: 1.25, net_amount: 25000 },
      ],
      totals: { net_quantity: null, net_amount: 55000 },
    };
    const { text, detail_html } = await buildCloseNotice(data);
    expect(text).toContain('PRODUCTOS VENDIDOS\n3 Combo:café: $30.000\n1,25 kg Queso: $25.000\nTotal productos: $55.000\n');
    expect(text).toContain('Las ventas no cuadran con los pagos de la sesión.');
    expect(detail_html).toMatch(/3 Combo:café<\/td><td[^>]*>\$30\.000</);
  });

  it('sin canceladas ni devueltas el detalle dice 0 en su propia sección', async () => {
    const { detail_html } = await buildCloseNotice(await input());
    expect(detail_html).toMatch(/>CANCELADAS Y DEVUELTAS<.*?>Canceladas \(0\)<\/td><td[^>]*>\$0<.*?>Devueltas \(0\)<\/td><td[^>]*>\$0</);
  });

  it('adjunta un PDF', async () => {
    const { attachments } = await buildCloseNotice(await input());
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ contentType: 'application/pdf', filename: 'cierre-caja-0.pdf' });
    expect(attachments[0].content.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('un cierre con muchos movimientos ocupa varias páginas sin fallar', async () => {
    const data = await input();
    const [movement] = data.report.outflows;
    data.report.outflows = Array.from({ length: 200 }, () => movement);
    const { attachments } = await buildCloseNotice(data);
    expect(attachments[0].content.toString('latin1').match(/\/Type \/Page\b/g)!.length).toBeGreaterThan(3);
  });

  it('el correo de cierre ciego sale igual que antes', async () => {
    const { subject, text } = buildBlindCloseEmail(await input());
    expect(subject).toMatch(/^Cierre de caja ciego · /);
    expect(text).toMatch(/^Cierre de caja ciego · Sesión #0/);
    expect(text).toMatch(/\n\nEl detalle completo también está en Cajas registradoras\.$/);
  });
});

describe('CloseNoticeProvider (QUI-1379)', () => {
  function setup(session: unknown = { cash_register_id: 1, difference: 0 }) {
    const prisma = {
      cash_register_sessions: { findFirst: jest.fn().mockResolvedValue(session) },
      cash_registers: { count: jest.fn().mockResolvedValue(1) },
    };
    const sessions = { isBlindClose: jest.fn().mockResolvedValue(false) };
    const provider = new CloseNoticeProvider({} as never, prisma as never, {} as never, sessions as never, {} as never);
    return { provider, prisma };
  }

  it('filtra por caja y por diferencia', async () => {
    const even = (await setup().provider.loadSource(5, 9))!;
    expect(even.matches({})).toBe(true);
    expect(even.matches({ cash_register_ids: [2] })).toBe(false);
    expect(even.matches({ cash_register_ids: [1, 2] })).toBe(true);
    expect(even.matches({ only_difference: true })).toBe(false);
    const short = (await setup({ cash_register_id: 1, difference: '-5000' }).provider.loadSource(5, 9))!;
    expect(short.matches({ only_difference: true })).toBe(true);
  });

  it('solo lee cierres ya hechos de esa tienda', async () => {
    const { provider, prisma } = setup(null);
    expect(await provider.loadSource(5, 9)).toBeNull();
    expect(prisma.cash_register_sessions.findFirst.mock.calls[0][0].where).toEqual({ id: 9, store_id: 5, status: 'closed' });
  });

  it('no acepta cajas de otra tienda', async () => {
    const { provider } = setup();
    expect(await provider.normalizeFilters(5, { cash_register_ids: [1, 1], extra: 'x' })).toEqual({ cash_register_ids: [1], only_difference: false });
    await expect(provider.normalizeFilters(5, { cash_register_ids: [1, 99] })).rejects.toMatchObject({ errorCode: 'NOTICE_RECIPIENT_FILTERS_INVALID' });
    await expect(provider.normalizeFilters(5, { cash_register_ids: ['1'] })).rejects.toMatchObject({ errorCode: 'NOTICE_RECIPIENT_FILTERS_INVALID' });
  });

  it('un reenvío de un cierre ciego sigue siendo ciego', async () => {
    const { provider } = setup();
    expect(await provider.resendPayload(5, { blind_close: true })).toEqual({ blind_close: true });
    expect(await provider.resendPayload(5, null)).toEqual({ blind_close: false });
  });
});

describe('CloseNoticeListener (QUI-1379)', () => {
  const event = { session_id: 9, store_id: 5, blind_close: true } as never;

  it('encola el cierre con su modo', async () => {
    const enqueue = jest.fn().mockResolvedValue(1);
    await new CloseNoticeListener({ enqueue } as never).handle(event);
    expect(enqueue).toHaveBeenCalledWith('cash_close_report', 5, 9, { blind_close: true });
  });

  it('un fallo nunca llega al cierre', async () => {
    const enqueue = jest.fn().mockRejectedValue(new Error('sin base'));
    await expect(new CloseNoticeListener({ enqueue } as never).handle(event)).resolves.toBeUndefined();
  });
});
