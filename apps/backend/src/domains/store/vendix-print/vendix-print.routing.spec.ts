import { buildVendixPrint, inStore } from '../../../testing/vendix-print.fixture';
import { kitchenCorrectionDocumentId } from '../kitchen-fire/kitchen-correction-document.util';

/**
 * Como dueño de un restaurante, quiero que cada comanda salga en la impresora
 * de su área y cada factura en la de su caja; sin reglas, todo como hoy.
 */
const STORE = 1;
const COCINA = 11;
const BARRA = 12;
const SALON = 13;
const TICKET = 70;

describe('Vendix Print — reglas de destino', () => {
  let t: ReturnType<typeof buildVendixPrint>;
  let cocina: any;
  let barra: any;
  let caja: any;

  beforeEach(() => {
    t = buildVendixPrint();
    [cocina, barra, caja] = t.linkAgent(STORE, 'Cocina', 'Barra', 'Caja').printers;
    t.db.add('kds', { id: COCINA, store_id: STORE, name: 'Cocina' });
    t.db.add('kds', { id: BARRA, store_id: STORE, name: 'Barra' });
    t.db.add('kds', { id: SALON, store_id: STORE, name: 'Salón' });
    setMode('physical');
    // Física: el ticket queda en la estación por defecto (Cocina).
    ticket(TICKET, [item(1, null), item(2, BARRA)]);
    t.db.add('cash_registers', { id: 31, store_id: STORE, name: 'Principal' });
    t.db.add('cash_registers', { id: 32, store_id: STORE, name: 'Terraza' });
    t.db.add('orders', { id: 50, store_id: STORE, order_number: 'ORD-50' });
  });

  const item = (id: number, kds_id: number | null, status = 'in_preparation') => ({
    id, status, product: { kds_id },
  });
  const ticket = (id: number, items: any[], kds_id = COCINA) =>
    t.db.add('kitchen_tickets', { id, store_id: STORE, order_id: 50, kds_id, daily_number: 7, items });
  const setMode = (kitchen_mode: string) => {
    t.db.tables.store_settings = [{ id: 1, store_id: STORE, settings: { restaurant: { kitchen_mode } } }];
  };
  const send = (over: any = {}, userId?: number) =>
    inStore(
      STORE,
      () =>
        t.jobs.enqueue({
          format_type: 'kitchen_ticket', document_id: String(TICKET), trigger: 'auto', ...over,
        }),
      userId,
    );
  const sent = () =>
    t.db.rows('print_jobs').map((j) => [
      j.document_id,
      t.db.rows('print_printers').find((p) => p.id === j.printer_id)!.name,
    ]);
  const TODAY = (id: string) => ({ jobs: [], browser_documents: [id] });

  it('la pantalla ofrece las áreas y cajas activas, y el área apagada que aún tiene productos', async () => {
    t.db.rows('kds').forEach((k) => (k.is_active = k.id !== BARRA));
    t.db.rows('cash_registers').forEach((c) => (c.is_active = true));
    t.db.rows('kds').forEach((k) => (k.products = k.id === SALON ? [{ id: 1 }] : []));
    t.db.rows('kds').find((k) => k.id === SALON)!.is_active = false;
    t.db.add('kds', { id: 14, store_id: 2, name: 'Ajena', is_active: true, products: [{ id: 2 }] });
    expect(await inStore(STORE, () => t.routes.scopes())).toMatchObject({
      stations: [
        { id: COCINA, name: 'Cocina', is_active: true },
        { id: SALON, name: 'Salón', is_active: false },
      ],
      cash_registers: [{ id: 31, name: 'Principal' }, { id: 32, name: 'Terraza' }],
    });
  });

  describe('sin configurar, todo como hoy', () => {
    it('sin equipo ni reglas devuelve el mismo documento y no arma ni guarda nada', async () => {
      expect(await send()).toEqual(TODAY('70'));
      expect(t.render).not.toHaveBeenCalled();
      expect(t.db.rows('print_jobs')).toEqual([]);
    });

    it('con regla solo para tickets, la comanda sigue en el navegador', async () => {
      t.route(STORE, 'pos_sale_ticket', caja);
      expect(await send()).toEqual(TODAY('70'));
    });

    it('con regla de otra área solamente, la hoja vuelve entera al navegador', async () => {
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      ticket(71, [item(5, null)]);
      expect(await send({ document_id: '71' })).toEqual(TODAY('71'));
    });
  });

  describe('comandas', () => {
    it('física con reglas por estación: cada área recibe solo su hoja', async () => {
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      const { jobs, browser_documents } = await send();
      expect(sent()).toEqual([
        ['70:station:11', 'Cocina'],
        ['70:station:12', 'Barra'],
      ]);
      expect(jobs.map((j) => j.title)).toEqual(['Comanda #7 · Cocina', 'Comanda #7 · Barra']);
      expect(browser_documents).toEqual([]);
    });

    describe('QUI-1512 — cambió una nota o «Para llevar»', () => {
      const changed = (payload: any, barStatus = 'in_preparation') => {
        t.db.tables.kitchen_tickets = [];
        ticket(TICKET, [
          { ...item(1, null), order_item_id: 101 },
          { ...item(2, BARRA, barStatus), order_item_id: 102 },
        ]);
        t.db.add('order_events', {
          id: 7, store_id: STORE, order_id: 50, event_type: 'kitchen_corrected', payload,
        });
        t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
        t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
        return send({ document_id: '70:correction:details:7' });
      };

      it('la corrección va solo al área del plato', async () => {
        await changed({ lines: [{ order_item_id: 102, note: { before: null, after: 'sin hielo' } }] });
        expect(sent()).toEqual([['70:correction:details:7:12', 'Barra']]);
      });

      it('la nota de la orden llega a todas las áreas con platos', async () => {
        await changed({ lines: [], order_note: { before: null, after: 'todo junto' } });
        expect(sent()).toEqual([
          ['70:correction:details:7:11', 'Cocina'],
          ['70:correction:details:7:12', 'Barra'],
        ]);
      });

      // El plato queda entregado al enviarse, pero cocina apenas lo prepara.
      it.each([
        ['con «Entregas automáticas», también a las de platos ya entregados', true, ['11', '12']],
        ['sin ellas, un área con todo entregado no la recibe', false, ['11']],
      ])('nota de la orden %s', async (_label, auto_delivery, areas) => {
        t.db.tables.store_settings = [{
          id: 1, store_id: STORE, settings: { restaurant: { kitchen_mode: 'physical', auto_delivery } },
        }];
        t.db.add('stores', { id: STORE, store_id: STORE, industries: ['restaurant'] });
        await changed(
          { lines: [], order_note: { before: null, after: 'alergia al maní' } },
          'delivered',
        );
        expect(sent().map(([id]) => id)).toEqual(areas.map((a) => `70:correction:details:7:${a}`));
      });
    });

    it('física con regla general: una sola hoja, como hoy', async () => {
      t.route(STORE, 'kitchen_ticket', cocina);
      await send();
      expect(sent()).toEqual([['70', 'Cocina']]);
    });

    it('la regla de una estación borrada no separa la comanda: una sola hoja', async () => {
      t.route(STORE, 'kitchen_ticket', cocina);
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: 99 });
      await send();
      expect(sent()).toEqual([['70', 'Cocina']]);
    });

    it('copias: las de la plantilla; si la regla dice otra cosa, las de la regla', async () => {
      const real = t.render.getMockImplementation()!;
      t.render.mockImplementation(async (...args) => ({ ...(await real(...args)), copies: 2 }));
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA, copies: 3 });
      expect((await send()).jobs.map((j) => j.copies)).toEqual([2, 3]);
      // La corrección sale en tantas copias como la original.
      const { jobs } = await send({ document_id: kitchenCorrectionDocumentId(TICKET, 2, 1, 3) });
      expect(jobs[0].copies).toBe(3);
    });

    it('la hoja se arma al ancho de la impresora que le toca', async () => {
      barra.paper_width_mm = 58;
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      await send();
      expect(t.render.mock.calls.map((c) => [c[2], c[5]])).toEqual([
        ['70:station:11', 80],
        ['70:station:12', 58],
      ]);
    });

    it.each(['99999999999', '70:station:99999999999'])('un id imposible (%s) no existe', async (id) => {
      t.route(STORE, 'kitchen_ticket', cocina);
      await expect(send({ document_id: id })).rejects.toMatchObject({
        errorCode: 'PRINT_DOCUMENT_NOT_FOUND_001',
      });
    });

    it('el área sin impresora vuelve al navegador, solo con su parte', async () => {
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      const { browser_documents } = await send();
      expect(sent()).toEqual([['70:station:12', 'Barra']]);
      expect(browser_documents).toEqual(['70:station:11']);
    });

    describe('resumen de una venta con platos de dos áreas', () => {
      const request_id = '7b1f3c1e-6a53-4c0e-9a51-0f4d1a3f6f10';
      const print = (document_id: string) => send({ document_id, trigger: 'manual', request_id });
      beforeEach(() => {
        setMode('hybrid');
        ticket(71, [item(5, BARRA)], BARRA);
      });

      it('solo un área con impresora: esa sale directo y la otra, por el navegador', async () => {
        t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
        expect((await print('70')).browser_documents).toEqual([]);
        expect(await print('71')).toEqual(TODAY('71'));
        expect(sent()).toEqual([['70', 'Cocina']]);
      });

      it('con «Todas las áreas», las dos salen directo', async () => {
        t.route(STORE, 'kitchen_ticket', cocina);
        await print('70');
        await print('71');
        expect(sent()).toEqual([['70', 'Cocina'], ['71', 'Cocina']]);
      });
    });

    it('desvincular el equipo de un área devuelve sus comandas al navegador, nunca a otra', async () => {
      setMode('hybrid');
      const linked = t.linkAgent(STORE, 'Barra 2');
      ticket(71, [item(5, BARRA)], BARRA);
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', linked.printers[0], { kds_id: BARRA });
      await inStore(STORE, () => t.agents.revokeAgent(linked.agent.id));
      expect(await send({ document_id: '71' })).toEqual(TODAY('71'));
      // Tampoco si además se apaga el área.
      Object.assign(t.db.rows('kds').find((k) => k.id === COCINA)!, { is_default: true });
      Object.assign(t.db.rows('kds').find((k) => k.id === BARRA)!, { is_active: false });
      expect(await send({ document_id: '71' })).toEqual(TODAY('71'));
      await send();
      expect(sent()).toEqual([['70', 'Cocina']]);
    });

    it('apagar la impresora de un área no manda sus comandas a la de otra', async () => {
      setMode('hybrid');
      ticket(71, [item(5, BARRA)], BARRA);
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      barra.is_active = false;
      expect(await send({ document_id: '71' })).toEqual(TODAY('71'));
      await send();
      expect(sent()).toEqual([['70', 'Cocina']]);
    });

    it('un área apagada que aún recibe platos sale por la del área principal', async () => {
      setMode('hybrid');
      t.db.rows('kds').forEach((k) => {
        k.is_default = k.id === COCINA;
        k.is_active = k.id !== SALON;
      });
      ticket(71, [item(5, SALON)], SALON);
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      await send({ document_id: '71' });
      expect(sent()).toEqual([['71', 'Cocina']]);
    });

    it('segunda ronda: automática solo al área con platos nuevos; manual, a todas', async () => {
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      ticket(71, [item(3, BARRA), item(4, COCINA, 'cancelled')]);
      await send({ document_id: '71' });
      expect(sent()).toEqual([['71:station:12', 'Barra']]);
      await send({
        document_id: '71', trigger: 'manual', request_id: '7b1f3c1e-6a53-4c0e-9a51-0f4d1a3f6f10',
      });
      expect(sent().slice(1).map(([, name]) => name)).toEqual(['Cocina', 'Barra']);
    });

    it.each(['virtual', 'hybrid'])('%s: la comanda va entera a la impresora de su estación', async (mode) => {
      setMode(mode);
      ticket(72, [item(6, null), item(7, COCINA)], BARRA);
      t.route(STORE, 'kitchen_ticket', cocina);
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      await send({ document_id: '72' });
      expect(sent()).toEqual([['72', 'Barra']]);
    });

    it('la corrección va al área del plato, aunque ya no queden unidades vivas', async () => {
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      const id = kitchenCorrectionDocumentId(TICKET, 2, 1, 3);
      const { jobs } = await send({ document_id: id });
      expect(sent()).toEqual([[id, 'Barra']]);
      expect(jobs[0].title).toBe('Corrección de comanda #7 · Barra');
    });

    it('la corrección sigue a la original si alguien la pasó a otra impresora', async () => {
      t.route(STORE, 'kitchen_ticket', cocina, { kds_id: COCINA });
      t.route(STORE, 'kitchen_ticket', barra, { kds_id: BARRA });
      const { jobs } = await send();
      await inStore(STORE, () => t.jobs.retry(jobs[1].id, caja.id));
      const id = kitchenCorrectionDocumentId(TICKET, 2, 1, 3);
      await send({ document_id: id });
      expect(sent()).toContainEqual([id, 'Caja']);
    });
  });

  describe('ticket y factura POS', () => {
    let terraza: any;
    beforeEach(() => {
      [terraza] = t.linkAgent(STORE, 'Terraza').printers;
      t.route(STORE, 'pos_sale_ticket', caja, { cash_register_id: 31 });
      t.route(STORE, 'pos_sale_ticket', terraza, { cash_register_id: 32 });
    });
    const pos = (over: any = {}, userId?: number) =>
      send({ format_type: 'pos_sale_ticket', document_id: '50', ...over }, userId);

    it('la caja que indica la pantalla', async () => {
      await pos({ cash_register_id: 32 });
      expect(sent()).toEqual([['50', 'Terraza']]);
    });

    it('sin indicarla, la que cobró; no la que tenga abierta quien imprime', async () => {
      t.db.add('cash_register_movements', {
        store_id: STORE, order_id: 50, type: 'sale', session: { cash_register_id: 32 },
      });
      t.db.add('cash_register_sessions', {
        store_id: STORE, opened_by: 9, status: 'open', cash_register_id: 31,
      });
      await pos({}, 9);
      expect(sent()).toEqual([['50', 'Terraza']]);
    });

    it('sin cobro todavía, la caja abierta por quien imprime', async () => {
      t.db.add('cash_register_sessions', {
        store_id: STORE, opened_by: 9, status: 'open', cash_register_id: 31,
      });
      await pos({}, 9);
      expect(sent()).toEqual([['50', 'Caja']]);
    });

    it('sin caja conocida ni regla general: navegador', async () => {
      expect(await pos({}, 9)).toEqual(TODAY('50'));
    });

    it('sin caja conocida y con una sola impresora activa: navegador, no se adivina', async () => {
      terraza.is_active = false;
      expect(await pos({}, 9)).toEqual(TODAY('50'));
    });

    it('la factura usa la caja que cobró su orden', async () => {
      t.route(STORE, 'pos_electronic_invoice', terraza, { cash_register_id: 32 });
      t.db.add('invoices', { id: 900, store_id: STORE, order_id: 50, invoice_number: 'FE-9' });
      t.db.add('cash_register_movements', {
        store_id: STORE, order_id: 50, type: 'sale', session: { cash_register_id: 32 },
      });
      const { jobs } = await pos({ format_type: 'pos_electronic_invoice', document_id: '900' });
      expect(jobs[0].title).toBe('Factura FE-9');
      expect(sent()).toEqual([['900', 'Terraza']]);
    });

    it('un documento o una caja de otra tienda no se imprime', async () => {
      t.db.add('orders', { id: 51, store_id: 2, order_number: 'AJENA' });
      t.db.add('cash_registers', { id: 41, store_id: 2, name: 'Ajena' });
      await expect(pos({ document_id: '51' })).rejects.toMatchObject({
        errorCode: 'PRINT_DOCUMENT_NOT_FOUND_001',
      });
      await expect(pos({ cash_register_id: 41 })).rejects.toMatchObject({
        errorCode: 'VENDIX_PRINT_ROUTE_INVALID_001',
      });
      expect(t.db.rows('print_jobs')).toEqual([]);
    });
  });

  describe('despacho y cierre de caja', () => {
    const request_id = '7b1f3c1e-6a53-4c0e-9a51-0f4d1a3f6f10';
    const print = (format_type: string, document_id: string) =>
      send({ format_type, document_id, trigger: 'manual', request_id });

    it('el tiquete de despacho y la remisión salen por la impresora de despacho', async () => {
      t.route(STORE, 'dispatch_ticket', barra);
      t.route(STORE, 'dispatch_note', barra);
      t.db.add('dispatch_notes', { id: 80, store_id: STORE, dispatch_number: 'REM-8' });
      await print('dispatch_ticket', '50');
      await print('dispatch_note', '80');
      expect(sent()).toEqual([['50', 'Barra'], ['80', 'Barra']]);
      expect(t.db.rows('print_jobs').map((j) => j.title)).toEqual(['Despacho ORD-50', 'Remisión REM-8']);
    });

    it('el tiquete de una remisión recién creada va a la misma impresora y conserva su id', async () => {
      t.route(STORE, 'dispatch_ticket', barra);
      await print('dispatch_ticket', '50:note:80');
      expect(sent()).toEqual([['50:note:80', 'Barra']]);
      expect(t.db.rows('print_jobs')[0]).toMatchObject({ title: 'Despacho ORD-50', source_id: 50 });
    });

    it('el cierre sale en la impresora de su propia caja', async () => {
      t.route(STORE, 'cash_session_close', caja, { cash_register_id: 31 });
      t.route(STORE, 'cash_session_close', barra, { cash_register_id: 32 });
      t.db.add('cash_register_sessions', { id: 90, store_id: STORE, cash_register_id: 32, status: 'closed' });
      await print('cash_session_close', '90');
      expect(sent()).toEqual([['90', 'Barra']]);
    });

    it('con la plantilla en hoja carta sigue en el navegador', async () => {
      const real = t.render.getMockImplementation()!;
      t.render.mockImplementation(async (...args) => ({ ...(await real(...args)), is_roll: false }));
      t.route(STORE, 'dispatch_ticket', barra);
      expect(await print('dispatch_ticket', '50')).toEqual(TODAY('50'));
      expect(t.db.rows('print_jobs')).toEqual([]);
    });
  });

  describe('hojas que arma la pantalla', () => {
    const local = (over: any = {}, userId?: number) =>
      inStore(
        STORE,
        () =>
          t.jobs.enqueueLocal({
            document: 'pre_bill', document_id: 'cart', title: 'Pre-cuenta', html: '<html><body>1 café</body></html>',
            copies: 2, width_mm: 80, printable_width_mm: 72, content_width_mm: 72,
            request_id: '7b1f3c1e-6a53-4c0e-9a51-0f4d1a3f6f10', ...over,
          }),
        userId,
      );

    it('sin impresora de tickets la imprime el navegador, como hoy', async () => {
      t.route(STORE, 'kitchen_ticket', cocina);
      expect(await local()).toEqual({ job: null });
      expect(t.db.rows('print_jobs')).toEqual([]);
    });

    it('sale una sola vez por la impresora de tickets, con sus copias y su papel', async () => {
      t.route(STORE, 'pos_sale_ticket', caja);
      const [first, again] = [await local(), await local()];
      expect(again.job!.id).toBe(first.job!.id);
      expect(first.job).toMatchObject({ copies: 2, title: 'Pre-cuenta' });
      expect(t.db.rows('print_jobs')).toHaveLength(1);
      expect(t.db.rows('print_jobs')[0].content_meta).toMatchObject({ width_mm: 80, is_roll: true });
    });

    it('una cuenta dividida sale en la caja que cobró la orden', async () => {
      t.route(STORE, 'pos_sale_ticket', caja, { cash_register_id: 31 });
      t.route(STORE, 'pos_sale_ticket', barra, { cash_register_id: 32 });
      t.db.add('cash_register_movements', {
        store_id: STORE, order_id: 50, type: 'sale', session: { cash_register_id: 32 },
      });
      await local({ document: 'split_ticket', document_id: '4', order_id: 50 });
      expect(sent()).toEqual([['split_ticket:4', 'Barra']]);
    });

    it('no guarda una hoja con código', async () => {
      t.route(STORE, 'pos_sale_ticket', caja);
      // Se rechaza: la pantalla dice que no se pudo recibir, no que falta impresora.
      await expect(local({ html: '<body><script>1</script></body>' })).rejects.toMatchObject({
        errorCode: 'VENDIX_PRINT_SHEET_INVALID_001',
      });
      expect(t.db.rows('print_jobs')).toEqual([]);
      expect((await local({ html: '<body>Profile: Ana</body>' })).job).not.toBeNull();
    });

    it('«Imprimir desde el navegador» la saca de la cola y nunca sale dos veces', async () => {
      t.route(STORE, 'pos_sale_ticket', caja);
      const { job } = await local();
      const take = (requestId: string) =>
        inStore(STORE, () => t.jobs.takeForBrowser(job!.id, requestId));
      const sheet = { html: '<html><body>1 café</body></html>', copies: 2 };
      expect(await take('a')).toEqual(sheet);
      // Se perdió la respuesta: el mismo intento la vuelve a recibir.
      expect(await take('a')).toEqual(sheet);
      expect(await inStore(STORE, () => t.agentJobs.claim(caja.agent_id))).toEqual([]);
      await expect(take('b')).rejects.toMatchObject({ errorCode: 'VENDIX_PRINT_JOB_STATE_001' });
    });

    it('si la app ya la está imprimiendo, no se entrega al navegador', async () => {
      t.route(STORE, 'pos_sale_ticket', caja);
      const { job } = await local();
      await inStore(STORE, () => t.agentJobs.claim(caja.agent_id));
      await expect(inStore(STORE, () => t.jobs.takeForBrowser(job!.id, 'a'))).rejects.toMatchObject({
        errorCode: 'VENDIX_PRINT_JOB_STATE_001',
      });
    });
  });

  describe('guardar reglas', () => {
    const save = (dto: any) => inStore(STORE, () => t.routes.save(dto));
    const invalid = { errorCode: 'VENDIX_PRINT_ROUTE_INVALID_001' };

    it('guardar dos veces el mismo destino cambia la regla, no la duplica', async () => {
      await save({ format_type: 'kitchen_ticket', kds_id: BARRA, printer_id: cocina.id });
      await save({ format_type: 'kitchen_ticket', kds_id: BARRA, printer_id: barra.id, copies: 2 });
      expect(t.db.rows('print_routes')).toHaveLength(1);
      expect(t.db.rows('print_routes')[0]).toMatchObject({ printer_id: barra.id, copies: 2 });
    });

    it('caja en una comanda o estación en un ticket: rechazado', async () => {
      await expect(
        save({ format_type: 'kitchen_ticket', cash_register_id: 31, printer_id: cocina.id }),
      ).rejects.toMatchObject(invalid);
      await expect(
        save({ format_type: 'pos_sale_ticket', kds_id: COCINA, printer_id: caja.id }),
      ).rejects.toMatchObject(invalid);
    });

    it('estación o impresora de otra tienda: rechazado', async () => {
      t.db.add('kds', { id: 99, store_id: 2, name: 'Ajena' });
      const [foreign] = t.linkAgent(2, 'Ajena').printers;
      await expect(
        save({ format_type: 'kitchen_ticket', kds_id: 99, printer_id: cocina.id }),
      ).rejects.toMatchObject(invalid);
      await expect(
        save({ format_type: 'kitchen_ticket', printer_id: foreign.id }),
      ).rejects.toMatchObject({ errorCode: 'VENDIX_PRINT_PRINTER_NOT_FOUND_001' });
    });

    it('una estación borrada: su regla ya no se lista', async () => {
      await save({ format_type: 'kitchen_ticket', kds_id: BARRA, printer_id: barra.id });
      t.db.tables.kds = t.db.rows('kds').filter((k) => k.id !== BARRA);
      expect(await inStore(STORE, () => t.routes.list())).toEqual([]);
    });
  });
});
