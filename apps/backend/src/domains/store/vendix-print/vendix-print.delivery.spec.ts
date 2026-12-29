import { randomUUID } from 'crypto';
import { MessageEvent } from '@nestjs/common';
import { buildVendixPrint, inStore } from '../../../testing/vendix-print.fixture';
import { printedItemsKey } from '../print-formats/lib/printed-items-key';
import { VendixPrintController } from './vendix-print.controller';
import { PrintJobsMaintenanceJob } from './print-jobs-maintenance.job';
import { noticesFor } from './utils/print-sheet.util';

/**
 * Como dueño de un restaurante, quiero que cada impresión salga una sola vez
 * aunque se corte internet o se reinicie el PC, y que una falla me avise.
 */
const STORE = 1;
const OTHER = 2;
const MIN = 60_000;

describe('Vendix Print — entrega, confirmación y reconexión', () => {
  let t: ReturnType<typeof buildVendixPrint>;
  let agentId: number;
  let printer: any;
  let spare: any;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-23T18:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] });
    t = buildVendixPrint();
    const linked = t.linkAgent(STORE, 'Caja', 'Barra');
    agentId = linked.agent.id;
    [printer, spare] = linked.printers;
    t.db.add('orders', { id: 50, store_id: STORE, order_number: 'ORD-50' });
    t.route(STORE, 'pos_sale_ticket', printer);
  });
  afterEach(() => jest.useRealTimers());

  const later = (ms: number) => jest.setSystemTime(Date.now() + ms);
  const store = <T>(run: () => Promise<T>) => inStore(STORE, run);
  const send = (over: any = {}) =>
    store(() =>
      t.jobs.enqueue({ format_type: 'pos_sale_ticket', document_id: '50', trigger: 'auto', ...over }),
    );
  const claim = async () => (await store(() => t.agentJobs.claim(agentId))) as any[];
  const start = (job: any) => store(() => t.agentJobs.start(agentId, job.id, job.claim_id));
  const result = (job: any, r: 'printed' | 'failed' | 'unknown', extra: any = {}) =>
    store(() => t.agentJobs.result(agentId, job.id, { claim_id: job.claim_id, result: r, ...extra }));
  const row = () => t.db.rows('print_jobs')[0];

  it('recorrido completo: se envía, se reclama, se imprime y se confirma una sola vez', async () => {
    const { jobs, browser_documents } = await send();
    expect(browser_documents).toEqual([]);
    expect(jobs).toHaveLength(1);
    expect(t.notify).toHaveBeenCalledWith(agentId, 'jobs');

    const [job] = await claim();
    expect(job).toMatchObject({ printer_key: 'Caja', copies: 1, html: '<p>pos_sale_ticket 50</p>' });
    expect(await claim()).toEqual([]);
    expect(await start(job)).toEqual({ can_print: true });
    expect(await result(job, 'printed')).toEqual({ accepted: true, status: 'printed' });
    // Reenvío de la misma confirmación (se perdió la respuesta).
    expect(await result(job, 'printed')).toEqual({ accepted: true, status: 'printed' });
    expect(row().content_html).toBeNull();
    later(24 * 60 * MIN);
    expect(await claim()).toEqual([]);
  });

  it('la misma impresión automática pedida por varias pantallas entra una vez', async () => {
    const all = await Promise.all([send(), send(), send()]);
    expect(t.db.rows('print_jobs')).toHaveLength(1);
    expect(new Set(all.map((r) => r.jobs[0].id)).size).toBe(1);
  });

  it('manual: el reenvío de una pulsación no repite; otra pulsación sí imprime', async () => {
    const request_id = randomUUID();
    await send({ trigger: 'manual', request_id });
    await send({ trigger: 'manual', request_id });
    expect(t.db.rows('print_jobs')).toHaveLength(1);
    await send({ trigger: 'manual', request_id: randomUUID() });
    expect(t.db.rows('print_jobs')).toHaveLength(2);
  });

  it('dos conexiones del mismo equipo no reciben el mismo trabajo', async () => {
    await send();
    const [a, b] = await Promise.all([claim(), claim()]);
    expect(a.length + b.length).toBe(1);
  });

  it('se cortó antes de empezar: vuelve solo a la cola y sale una vez', async () => {
    await send();
    const [lost] = await claim();
    later(61_000);
    const [again] = await claim();
    expect(again.id).toBe(lost.id);
    expect(again.claim_id).not.toBe(lost.claim_id);
    // La entrega vieja ya no puede imprimir.
    expect(await start(lost)).toEqual({ can_print: false });
    expect(await start(again)).toEqual({ can_print: true });
  });

  it('una reserva vencida no deja empezar aunque nadie la haya barrido', async () => {
    await send();
    const [job] = await claim();
    later(61_000);
    expect(await start(job)).toEqual({ can_print: false });
  });

  it('se cortó entre imprimir y confirmar: pregunta y nunca reimprime solo', async () => {
    await send();
    const [job] = await claim();
    await start(job);
    later(4 * MIN);
    expect(await claim()).toEqual([]);
    expect(row()).toMatchObject({ status: 'needs_review', error_code: 'unconfirmed' });
    expect(t.push).toHaveBeenCalledWith(STORE, expect.objectContaining({ type: 'print_job.updated' }));
    later(10 * MIN);
    expect(await claim()).toEqual([]);
  });

  it('vuelve internet y la app confirma tarde: queda impreso sin preguntar más', async () => {
    await send();
    const [job] = await claim();
    await start(job);
    later(10 * MIN);
    await claim();
    expect(await result(job, 'printed')).toEqual({ accepted: true, status: 'printed' });
    expect(row().error_code).toBeNull();
  });

  it('la app se cerró a mitad y no sabe: queda por verificar', async () => {
    await send();
    const [job] = await claim();
    await start(job);
    await result(job, 'unknown');
    expect(row()).toMatchObject({ status: 'needs_review', error_code: 'unconfirmed' });
    await store(() => t.jobs.confirmPrinted(job.id));
    expect(row()).toMatchObject({ status: 'printed', content_html: null });
  });

  it('un trabajo de más de 30 minutos no sale por sorpresa: pide confirmación', async () => {
    await send();
    later(31 * MIN);
    expect(await claim()).toEqual([]);
    expect(row()).toMatchObject({ status: 'needs_review', error_code: 'stale' });
    await store(() => t.jobs.retry(row().id));
    expect(await claim()).toHaveLength(1);
  });

  it('falla la impresora: avisa, no reintenta sola y «Usar otra impresora» la mueve', async () => {
    await send();
    const [job] = await claim();
    await start(job);
    await result(job, 'failed', { error_code: 'paper_out', error_message: 'Sin papel' });
    expect(row()).toMatchObject({ status: 'failed', error_code: 'paper_out' });
    expect(await claim()).toEqual([]);

    await store(() => t.jobs.retry(job.id, spare.id));
    const [moved] = await claim();
    expect(moved).toMatchObject({ id: job.id, printer_key: 'Barra', html: job.html });
    // El resultado tardío de la entrega anterior ya no cuenta.
    expect(await result(job, 'printed')).toEqual({ accepted: false, status: 'sent' });
  });

  it('no se puede reintentar ni descartar mientras se imprime, ni reabrir lo impreso', async () => {
    await send();
    const [job] = await claim();
    await start(job);
    const conflict = { errorCode: 'VENDIX_PRINT_JOB_STATE_001' };
    await expect(store(() => t.jobs.retry(job.id))).rejects.toMatchObject(conflict);
    await expect(store(() => t.jobs.cancel(job.id))).rejects.toMatchObject(conflict);
    await result(job, 'printed');
    await expect(store(() => t.jobs.retry(job.id))).rejects.toMatchObject(conflict);
  });

  it('desvincular el equipo: lo pendiente queda como falla y lo nuevo vuelve al navegador', async () => {
    await send();
    await store(() => t.agents.revokeAgent(agentId));
    expect(row()).toMatchObject({ status: 'failed', error_code: 'agent_revoked' });
    expect(t.notify).toHaveBeenCalledWith(agentId, 'revoked');
    expect(await send({ trigger: 'manual', request_id: randomUUID() })).toEqual({
      jobs: [],
      browser_documents: ['50'],
    });
    await expect(store(() => t.jobs.retry(row().id))).rejects.toMatchObject({
      errorCode: 'VENDIX_PRINT_PRINTER_UNUSABLE_001',
    });
  });

  it('con el equipo desconectado avisa cuántas hojas esperan y se pueden pasar a otra impresora', async () => {
    const summary = () => store(() => t.jobs.summary());
    const awake = t.linkAgent(STORE, 'Cocina').printers[0];
    await send();
    expect(await summary()).toMatchObject({ waiting_offline: 0, needs_attention: 0 });
    t.db.rows('print_agents').find((a) => a.id === agentId)!.last_seen_at = new Date(Date.now() - 3 * MIN);
    expect(await summary()).toMatchObject({ waiting_offline: 1, needs_attention: 0 });
    expect(await inStore(STORE, () => t.jobs.summary(), 9, [])).toMatchObject({ waiting_offline: 0 });
    expect(await inStore(OTHER, () => t.jobs.summary())).toMatchObject({ waiting_offline: 0 });
    await store(() => t.jobs.retry(row().id, awake.id));
    expect(await summary()).toMatchObject({ waiting_offline: 0 });
  });

  it('desactivar la impresora también libera lo que esperaba', async () => {
    await send();
    await store(() => t.agents.updatePrinter(printer.id, { is_active: false }));
    expect(row()).toMatchObject({ status: 'failed', error_code: 'printer_disabled' });
  });

  it('si no se puede armar el documento no queda nada en la cola', async () => {
    t.render.mockRejectedValueOnce(new Error('plantilla rota'));
    await expect(send()).rejects.toThrow('plantilla rota');
    expect(t.db.rows('print_jobs')).toEqual([]);
  });

  describe('el papel dice lo mismo que hoy en el navegador', () => {
    const page = '<html><head><title>x</title></head><body><p>$ 100</p></body></html>';
    const print = async (over: any = {}) => {
      t.render.mockResolvedValueOnce({
        html: page, copies: 1, width_mm: 80, printable_width_mm: 72, content_width_mm: 72, is_roll: true, items_key: 'platos',
      });
      await send(over);
      return (await claim())[0];
    };

    it('la cuenta sin pagar dice «Pre-cuenta», encima de la copia informativa', async () => {
      const { html, layout } = await print({ notices: ['fe_pending', 'pre_bill'] });
      expect(html).toMatch(/<body><div[^>]*>Pre-cuenta<\/div><div[^>]*>COPIA INFORMATIVA[^<]*<\/div><p>/);
      expect(html).toContain('data-vx-print-guard');
      expect(layout).not.toHaveProperty('notices');
    });

    it('sin rótulos no agrega nada al cuerpo', async () => {
      expect((await print()).html).toContain('<body><p>$ 100</p></body>');
    });

    it('un reintento que rearma la hoja conserva el rótulo', async () => {
      const job = await print({ notices: ['pre_bill'] });
      await start(job);
      await result(job, 'failed');
      spare.paper_width_mm = 58;
      t.render.mockResolvedValueOnce({
        html: page, copies: 1, width_mm: 58, printable_width_mm: 48, content_width_mm: 48, is_roll: true, items_key: 'platos',
      });
      await store(() => t.jobs.retry(job.id, spare.id));
      expect((await claim())[0]).toMatchObject({
        html: expect.stringContaining('Pre-cuenta'), layout: { width_mm: 58 },
      });
    });

    it('una factura nunca lleva rótulo', () => {
      expect(noticesFor('pos_electronic_invoice', ['pre_bill', 'fe_pending'])).toEqual([]);
      expect(noticesFor('kitchen_ticket', ['pre_bill'])).toEqual([]);
    });
  });

  describe('reintentar', () => {
    const fail = async () => {
      await send();
      const [job] = await claim();
      await start(job);
      await result(job, 'failed');
      t.render.mockClear();
      return job;
    };

    it('en otra impresora igual de ancha sale lo mismo, sin volver a armarlo', async () => {
      const job = await fail();
      await store(() => t.jobs.retry(job.id, spare.id));
      expect(t.render).not.toHaveBeenCalled();
    });

    it('en una impresora más angosta se arma de nuevo a su ancho', async () => {
      spare.paper_width_mm = 58;
      const job = await fail();
      t.render.mockResolvedValueOnce({
        html: '<p>58</p>', copies: 1, width_mm: 58, printable_width_mm: 48, content_width_mm: 48, is_roll: true, items_key: 'platos',
      });
      await store(() => t.jobs.retry(job.id, spare.id));
      expect(t.render).toHaveBeenCalledWith(STORE, 'pos_sale_ticket', '50', 'html', false, 58);
      expect((await claim())[0]).toMatchObject({ html: '<p>58</p>', layout: { width_mm: 58 } });
    });

    it.each([
      ['sin platos', printedItemsKey([])],
      ['con otros platos', 'otros'],
    ])('si la hoja nueva sale %s, imprime la guardada', async (_case, items_key) => {
      spare.paper_width_mm = 58;
      const job = await fail();
      t.render.mockResolvedValueOnce({
        html: '<p>CORRECCIÓN</p>', copies: 1, width_mm: 58, printable_width_mm: 48, content_width_mm: 48, is_roll: true, items_key,
      });
      await store(() => t.jobs.retry(job.id, spare.id));
      const [again] = await claim();
      expect(again).toMatchObject({ html: job.html, layout: { width_mm: 80 }, paper_width_mm: 58 });
      expect(again.layout).not.toHaveProperty('items_key');
    });

    it('un día después se arma de nuevo: los enlaces de las imágenes ya vencieron', async () => {
      const job = await fail();
      later(24 * 60 * MIN);
      await store(() => t.jobs.retry(job.id));
      expect(t.render).toHaveBeenCalledTimes(1);
    });

    it('si ya no se puede armar, sale lo guardado', async () => {
      const job = await fail();
      later(24 * 60 * MIN);
      t.render.mockRejectedValueOnce(new Error('plantilla rota'));
      await store(() => t.jobs.retry(job.id));
      expect((await claim())[0].html).toBe(job.html);
    });
  });

  /** Cocina no ve dinero (ADR-10): solo maneja comandas, también con `print`. */
  describe('el rol cocina', () => {
    const denied = { errorCode: 'AUTH_PERM_001' };
    const kitchen = <T>(run: () => Promise<T>) =>
      inStore(STORE, run, 9, ['store:vendix_print:print', 'store:kitchen_fire:read']);
    beforeEach(() => {
      t.db.add('kds', { id: 11, store_id: STORE, name: 'Cocina' });
      t.db.add('kitchen_tickets', {
        id: 70, store_id: STORE, order_id: 50, kds_id: 11, daily_number: 7, items: [],
      });
      t.route(STORE, 'kitchen_ticket', spare);
    });
    const comanda = () =>
      t.jobs.enqueue({ format_type: 'kitchen_ticket', document_id: '70', trigger: 'auto' });

    it('imprime, reintenta y descarta comandas', async () => {
      const { jobs } = await kitchen(comanda);
      await kitchen(() => t.jobs.retry(jobs[0].id));
      expect(await kitchen(() => t.jobs.cancel(jobs[0].id))).toMatchObject({ status: 'cancelled' });
    });

    it.each(['pos_sale_ticket', 'pos_electronic_invoice'] as const)('no imprime %s', async (format_type) => {
      await expect(
        kitchen(() => t.jobs.enqueue({ format_type, document_id: '50', trigger: 'auto' })),
      ).rejects.toMatchObject(denied);
      expect(t.db.rows('print_jobs')).toEqual([]);
    });

    it('no ve, reintenta, descarta ni confirma un ticket', async () => {
      await send();
      const { id } = row();
      row().status = 'needs_review';
      await kitchen(comanda);
      await expect(kitchen(() => t.jobs.retry(id, spare.id))).rejects.toMatchObject(denied);
      await expect(kitchen(() => t.jobs.cancel(id))).rejects.toMatchObject(denied);
      await expect(kitchen(() => t.jobs.confirmPrinted(id))).rejects.toMatchObject(denied);
      expect(row()).toMatchObject({ status: 'needs_review', printer_id: printer.id });
      const seen = await kitchen(() => t.jobs.list({}));
      expect(seen.data.map((j) => j.format_type)).toEqual(['kitchen_ticket']);
      expect((await kitchen(() => t.jobs.summary())).needs_attention).toBe(0);
      expect((await store(() => t.jobs.summary())).needs_attention).toBe(1);
    });

    it('en vivo, cada persona recibe solo lo de su tienda y lo que puede ver', async () => {
      const panel = new VendixPrintController(t.agents, t.routes, t.jobs, t.agentJobs, t.destinations, t.hub, {} as any, {} as any);
      const listen = async (storeId: number, permissions?: string[]) => {
        const events: any[] = [];
        const stream = await inStore(storeId, async () => ({ live: panel.stream() }), 9, permissions);
        const sub = stream.live.subscribe((e: MessageEvent) => events.push(e.data));
        return { events, stop: () => sub.unsubscribe() };
      };
      const open = [await listen(STORE), await listen(STORE, []), await listen(OTHER)];
      await send();
      await kitchen(comanda);
      for (const { id } of t.db.rows('print_jobs')) await store(() => t.jobs.cancel(id));
      open.forEach((o) => o.stop());
      expect(open.map((o) => o.events.map((e) => e.data.format_type))).toEqual([
        ['pos_sale_ticket', 'kitchen_ticket'], ['kitchen_ticket'], [],
      ]);
    });
  });

  describe('aislamiento entre tiendas', () => {
    let stranger: number;
    beforeEach(() => {
      stranger = t.linkAgent(OTHER, 'Ajena').agent.id;
    });

    it('un equipo de otra tienda no recibe, empieza ni confirma trabajos ajenos', async () => {
      await send();
      expect(await inStore(OTHER, () => t.agentJobs.claim(stranger))).toEqual([]);
      const [job] = await claim();
      expect(
        await inStore(OTHER, () => t.agentJobs.start(stranger, job.id, job.claim_id)),
      ).toEqual({ can_print: false });
      await expect(
        inStore(OTHER, () =>
          t.agentJobs.result(stranger, job.id, { claim_id: job.claim_id, result: 'printed' }),
        ),
      ).rejects.toMatchObject({ errorCode: 'VENDIX_PRINT_JOB_NOT_FOUND_001' });
      expect(row().status).toBe('sent');
    });

    it('otro equipo de la MISMA tienda tampoco toma lo que no es suyo', async () => {
      const second = t.linkAgent(STORE, 'Cocina').agent.id;
      await send();
      expect(await store(() => t.agentJobs.claim(second))).toEqual([]);
    });

    it('otra tienda no ve, reintenta, descarta ni recibe la impresión', async () => {
      await send();
      const { id } = row();
      const missing = { errorCode: 'VENDIX_PRINT_JOB_NOT_FOUND_001' };
      expect((await inStore(OTHER, () => t.jobs.list({}))).data).toEqual([]);
      await expect(inStore(OTHER, () => t.jobs.retry(id))).rejects.toMatchObject(missing);
      await expect(inStore(OTHER, () => t.jobs.cancel(id))).rejects.toMatchObject(missing);
      const foreign = t.db.rows('print_printers').find((p) => p.name === 'Ajena')!;
      await expect(store(() => t.jobs.retry(id, foreign.id))).rejects.toMatchObject({
        errorCode: 'VENDIX_PRINT_PRINTER_NOT_FOUND_001',
      });
    });
  });

  describe('mantenimiento (worker)', () => {
    const job = () =>
      new PrintJobsMaintenanceJob(t.db.client(false), { runInStoreContext: inStore } as any, t.jobs);

    it('vence lo de cada tienda aunque nadie tenga una pantalla abierta', async () => {
      await send();
      later(31 * MIN);
      await job().settle();
      expect(row().error_code).toBe('stale');
    });

    it('la hoja que se llevó el navegador se borra al día siguiente', async () => {
      await send();
      await store(() => t.jobs.takeForBrowser(row().id, 'a'));
      await job().purge();
      expect(row().content_html).not.toBeNull();
      later(25 * 60 * MIN);
      await job().purge();
      expect(row()).toMatchObject({ status: 'cancelled', content_html: null });
    });

    it('borra el documento sin resolver a los 7 días y lo terminado a los 30', async () => {
      await send();
      const [claimed] = await claim();
      await start(claimed);
      await result(claimed, 'failed');
      later(8 * 24 * 60 * MIN);
      await job().purge();
      expect(row()).toMatchObject({ status: 'cancelled', content_html: null });
      later(31 * 24 * 60 * MIN);
      await job().purge();
      expect(t.db.rows('print_jobs')).toEqual([]);
    });
  });
});
