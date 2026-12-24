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
      stores: { findUnique: jest.fn().mockResolvedValue({ organization_id: 7 }) },
      users: { findMany: jest.fn().mockResolvedValue([{ email: 'Dueno@demo.co' }]) },
    };
    const sessions = { isBlindClose: jest.fn().mockResolvedValue(false) };
    const policy = { resolveFlow: jest.fn().mockResolvedValue({ email_enabled: true }) };
    const provider = new CloseNoticeProvider({} as never, prisma as never, {} as never, sessions as never, policy as never, {} as never);
    return { provider, prisma, policy };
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

  it('a ciegas, el dueño ya cubierto por su correo no se repite', async () => {
    const { provider, policy } = setup();
    expect(await provider.coveredEmails(5, { blind_close: true })).toEqual(['dueno@demo.co']);
    expect(await provider.coveredEmails(5, { blind_close: false })).toEqual([]);
    policy.resolveFlow.mockResolvedValue({ email_enabled: false });
    expect(await provider.coveredEmails(5, { blind_close: true })).toEqual([]);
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
