import { buildVendixPrint, inStore } from '../../../testing/vendix-print.fixture';
import { visibleJobs } from './utils/print-access.util';
import { PRINT_CHOICES_EVENT } from './vendix-print.constants';
import { VendixPrintController } from './vendix-print.controller';

/**
 * QUI-1494 — cada equipo elige qué imprime. Precedencia: regla de área o caja, lo que
 * eligió un equipo, «Todo», respaldo, navegador. Y el respaldo nunca saca dos veces.
 */
const STORE = 1;
const DEVICE = '11111111-1111-4111-8111-111111111111';
let request = 0;
const uuid = () => `7b1f3c1e-6a53-4c0e-9a51-${String(++request).padStart(12, '0')}`;

function setup() {
  const t = buildVendixPrint();
  const caja = t.linkAgent(STORE, 'Caja');
  const cocina = t.linkAgent(STORE, 'Cocina');
  const bodega = t.linkAgent(STORE, 'Bodega');
  t.db.add('kds', { id: 11, store_id: STORE, name: 'Cocina', is_active: true, is_default: true });
  t.db.add('kds', { id: 12, store_id: STORE, name: 'Barra', is_active: true, is_default: false });
  t.db.add('cash_registers', { id: 31, store_id: STORE, name: 'Caja 1', is_active: true });
  t.db.add('cash_registers', { id: 32, store_id: STORE, name: 'Caja 2', is_active: true });
  t.db.add('orders', { id: 50, store_id: STORE, order_number: 'ORD-50' });
  t.db.add('store_settings', { store_id: STORE, settings: { restaurant: { kitchen_mode: 'physical' } } });
  t.db.add('kitchen_tickets', {
    id: 70, store_id: STORE, order_id: 50, kds_id: 11, daily_number: 7,
    items: [{ id: 1, status: 'pending', product: { kds_id: null } }],
  });
  const at = <T>(run: () => Promise<T>, user?: number, permissions?: string[]) =>
    inStore(STORE, run, user, permissions);
  const send = (format_type: string, user?: number, extra: Record<string, unknown> = {}) =>
    at(
      () =>
        t.jobs.enqueue({
          format_type: format_type as any,
          document_id: format_type === 'kitchen_ticket' ? '70' : '50',
          trigger: 'manual',
          request_id: uuid(),
          ...extra,
        }),
      user,
    );
  const bill = (user?: number) =>
    at(
      () =>
        t.jobs.enqueueLocal({
          document: 'pre_bill', document_id: 'cart', title: 'Cuenta', html: '<html><body>1</body></html>',
          copies: 1, width_mm: 80, printable_width_mm: 72, content_width_mm: 72, request_id: uuid(),
        }),
      user,
    );
  const names = (jobs: any[]) => jobs.map((job) => job.printer.name);
  /** El principal deja de reportarse. */
  const turnOff = (agent: any) => (agent.last_seen_at = new Date(Date.now() - 10 * 60_000));
  const jobs = () => t.db.rows('print_jobs');
  return { ...t, caja, cocina, bodega, at, send, bill, names, turnOff, printJobs: jobs };
}

describe('qué imprime cada equipo (QUI-1494)', () => {
  it('la caja en «Todo»: cuenta, ticket y comanda de un mesero salen ahí, una vez cada una', async () => {
    const t = setup();
    t.caja.agent.prints_all = true;
    const ticket = await t.send('pos_sale_ticket', 9);
    const comanda = await t.send('kitchen_ticket', 9);
    const { job } = await t.bill(9);
    expect(t.names([...ticket.jobs, ...comanda.jobs, job])).toEqual(['Caja', 'Caja', 'Caja']);
    expect([...ticket.browser_documents, ...comanda.browser_documents]).toEqual([]);
    expect(t.printJobs()).toHaveLength(3);
  });

  it('con «Solo comandas de cocina» el ticket no sale ahí', async () => {
    const t = setup();
    t.route(STORE, 'kitchen_ticket', t.caja.printers[0]);
    expect(t.names((await t.send('kitchen_ticket')).jobs)).toEqual(['Caja']);
    expect(await t.send('pos_sale_ticket')).toEqual({ jobs: [], browser_documents: ['50'] });
  });

  it('precedencia: caja, elección del equipo, «Todo», respaldo, navegador', async () => {
    const t = setup();
    const at31 = { cash_register_id: 31 };
    const where = async () => t.names((await t.send('pos_sale_ticket', undefined, at31)).jobs);
    expect(await where()).toEqual([]);
    t.bodega.agent.is_backup = true;
    expect(await where()).toEqual(['Bodega']);
    t.caja.agent.prints_all = true;
    expect(await where()).toEqual(['Caja']);
    t.route(STORE, 'pos_sale_ticket', t.cocina.printers[0]);
    expect(await where()).toEqual(['Cocina']);
    t.route(STORE, 'pos_sale_ticket', t.bodega.printers[0], at31);
    expect(await where()).toEqual(['Bodega']);
  });

  it('la cuenta sigue a los tickets hasta que alguien la elige aparte', async () => {
    const t = setup();
    t.route(STORE, 'pos_sale_ticket', t.caja.printers[0]);
    expect((await t.bill()).job?.printer.name).toBe('Caja');
    await t.at(() => t.routes.save({ format_type: 'bill', printer_id: t.cocina.printers[0].id }));
    expect((await t.bill()).job?.printer.name).toBe('Cocina');
    // La precuenta que arma el servidor es la misma cuenta.
    expect(t.names((await t.send('pos_sale_ticket', 1, { notices: ['pre_bill'] })).jobs)).toEqual(['Cocina']);
    expect(t.names((await t.send('pos_sale_ticket')).jobs)).toEqual(['Caja']);
  });

  it('con la caja en «Todo», elegir tickets en otro equipo no se lleva las cuentas ni las reservas', async () => {
    const t = setup();
    t.route(STORE, 'pos_sale_ticket', t.bodega.printers[0]);
    // Sin nadie en «Todo», siguen a los tickets como siempre.
    expect((await t.bill(9)).job?.printer.name).toBe('Bodega');
    t.caja.agent.prints_all = true;
    expect(t.names((await t.send('pos_sale_ticket', 9)).jobs)).toEqual(['Bodega']);
    expect((await t.bill(9)).job?.printer.name).toBe('Caja');
    expect(t.names((await t.send('pos_sale_ticket', 9, { notices: ['pre_bill'] })).jobs)).toEqual(['Caja']);
    const rows = await t.at(() => t.destinations.overview());
    const where = (format: string) =>
      rows.filter((r) => r.format_type === format).map((r) => r.places[0]?.printer_name);
    expect([where('pos_sale_ticket'), where('bill'), where('reservation')]).toEqual([['Bodega'], ['Caja'], ['Caja']]);
    // Si la caja no recibe de esa persona, la cuenta vuelve a seguir a los tickets.
    t.caja.agent.only_user_ids = [8];
    expect((await t.bill(9)).job?.printer.name).toBe('Bodega');
  });

  it('volver a encender una impresora avisa: las comandas que la esperaban la buscan', async () => {
    const t = setup();
    const events = { emit: jest.fn() };
    const responses = { updated: (data: unknown) => data };
    const controller = new VendixPrintController(
      t.agents, t.routes, t.jobs, t.agentJobs, t.destinations, t.hub, responses as any, events as any,
    );
    t.caja.printers[0].is_active = false;
    await t.at(() => controller.updatePrinter(t.caja.printers[0].id, { is_active: true }));
    expect(events.emit).toHaveBeenCalledWith(PRINT_CHOICES_EVENT, { store_id: STORE });
  });

  it('«Desde dónde»: solo recibe de las personas, cajas y áreas elegidas', async () => {
    const t = setup();
    Object.assign(t.caja.agent, { prints_all: true, only_user_ids: [9], only_cash_register_ids: [31] });
    const from = async (user: number, cash_register_id: number) =>
      t.names((await t.send('pos_sale_ticket', user, { cash_register_id })).jobs);
    expect(await from(9, 31)).toEqual(['Caja']);
    expect(await from(8, 31)).toEqual([]);
    expect(await from(9, 32)).toEqual([]);
    // Una comanda no tiene caja: ese límite no la frena.
    expect(t.names((await t.send('kitchen_ticket', 9)).jobs)).toEqual(['Caja']);
    t.caja.agent.only_kds_ids = [12];
    expect(t.names((await t.send('kitchen_ticket', 9)).jobs)).toEqual([]);
  });

  describe('dos equipos eligen lo mismo', () => {
    it('pregunta cuál manda antes de poner el segundo en «Todo»', async () => {
      const t = setup();
      t.caja.agent.prints_all = true;
      const set = (dto: object) => t.at(() => t.agents.setCoverage(t.bodega.agent.id, { mode: 'all', ...dto }));
      await expect(set({})).rejects.toMatchObject({ errorCode: 'VENDIX_PRINT_CONFLICT_001' });
      expect(t.bodega.agent.prints_all).toBe(false);
      await set({ other_all: 'replace' });
      expect([t.caja.agent.prints_all, t.bodega.agent.prints_all]).toEqual([false, true]);
      expect(t.names((await t.send('pos_sale_ticket')).jobs)).toEqual(['Bodega']);
    });

    it('con copia a propósito sale una en cada uno, y repetir el envío no saca más', async () => {
      const t = setup();
      const save = (printer: any, copy?: boolean) =>
        t.at(() => t.routes.save({ format_type: 'pos_sale_ticket', printer_id: printer.id, copy }));
      await save(t.caja.printers[0]);
      await save(t.bodega.printers[0], true);
      const request_id = uuid();
      const first = await t.send('pos_sale_ticket', 1, { request_id });
      const again = await t.send('pos_sale_ticket', 1, { request_id });
      expect(t.names(first.jobs)).toEqual(['Caja', 'Bodega']);
      expect(again.jobs.map((j) => j.id)).toEqual(first.jobs.map((j) => j.id));
      expect(t.printJobs()).toHaveLength(2);
      // Sin copia, manda la última elegida.
      await save(t.cocina.printers[0]);
      expect(t.names((await t.send('pos_sale_ticket')).jobs)).toEqual(['Cocina']);
    });

    it('«Todo» puede respetar lo que otro ya tiene elegido, o quedarse con todo', async () => {
      const t = setup();
      t.route(STORE, 'kitchen_ticket', t.cocina.printers[0]);
      const set = (dto: object) => t.at(() => t.agents.setCoverage(t.caja.agent.id, { mode: 'all', ...dto }));
      await expect(set({})).rejects.toMatchObject({ errorCode: 'VENDIX_PRINT_CONFLICT_001' });
      await set({ other_rules: 'keep' });
      expect(t.names((await t.send('kitchen_ticket')).jobs)).toEqual(['Cocina']);
      await set({ other_rules: 'replace' });
      expect(t.names((await t.send('kitchen_ticket')).jobs)).toEqual(['Caja']);
    });
  });

  it('si «Pasan aquí» falla a la mitad, este equipo ya quedó en «Todo» y nada se queda sin salir', async () => {
    const t = setup();
    t.bodega.agent.prints_all = true;
    t.route(STORE, 'kitchen_ticket', t.cocina.printers[0]);
    jest.spyOn(t.routes, 'releaseOthers').mockRejectedValueOnce(new Error('sin base'));
    await expect(
      t.at(() =>
        t.agents.setCoverage(t.caja.agent.id, { mode: 'all', other_all: 'replace', other_rules: 'replace' }),
      ),
    ).rejects.toThrow('sin base');
    expect(t.names((await t.send('pos_sale_ticket')).jobs)).toEqual(['Caja']);
    expect(t.names((await t.send('kitchen_ticket')).jobs)).toEqual(['Cocina']);
  });

  describe('una caja de rollo y una oficina con impresora de hojas', () => {
    const office = () => {
      const t = setup();
      t.papers.quotation = 'sheet';
      const render = t.render.getMockImplementation()!;
      t.render.mockImplementation(async (...args) => ({
        ...(await render(...args)),
        ...(args[1] === 'quotation' && {
          html: '<style>@page { size: 215.9mm 279.4mm; margin: 18mm; }</style>', width_mm: 215.9, is_roll: false,
        }),
      }));
      const laser = t.db.add('print_printers', {
        store_id: STORE, agent_id: t.bodega.agent.id, printer_key: 'laser', name: 'Láser', connection: 'windows',
        paper_width_mm: 216,
      });
      t.db.add('quotations', { id: 50, store_id: STORE, quotation_number: 'COT-50' });
      const all = (dto: object) => t.at(() => t.agents.setCoverage(t.caja.agent.id, { mode: 'all', ...dto }));
      const where = async (format: string) => t.names((await t.send(format)).jobs);
      return { ...t, laser, all, where };
    };

    it('«Pasan aquí» se lleva los tickets y deja las hojas donde estaban', async () => {
      const t = office();
      t.route(STORE, 'pos_sale_ticket', t.bodega.printers[0]);
      t.route(STORE, 'quotation', t.laser);
      await t.all({ other_rules: 'replace' });
      expect(await t.where('pos_sale_ticket')).toEqual(['Caja']);
      expect(await t.where('quotation')).toEqual(['Láser']);
    });

    it('si el otro solo tiene hojas no hay nada que preguntar', async () => {
      const t = office();
      t.route(STORE, 'quotation', t.laser);
      await t.all({});
      expect(await t.where('quotation')).toEqual(['Láser']);
    });

    it('«Solo este» no deja las hojas sin equipo ni repite los tickets', async () => {
      const t = office();
      t.bodega.agent.prints_all = true;
      await t.all({ other_all: 'replace' });
      expect(t.bodega.agent.prints_all).toBe(false);
      expect(await t.where('pos_sale_ticket')).toEqual(['Caja']);
      expect(await t.where('quotation')).toEqual(['Láser']);
      // Al volver a elegirlo no se pierde lo que quedó allá.
      await t.all({ other_rules: 'replace' });
      expect(await t.where('quotation')).toEqual(['Láser']);
    });
  });

  describe('respaldo', () => {
    it('con el principal apagado sale en el respaldo, una sola vez', async () => {
      const t = setup();
      t.route(STORE, 'pos_sale_ticket', t.caja.printers[0]);
      t.bodega.agent.is_backup = true;
      t.turnOff(t.caja.agent);
      expect(t.names((await t.send('pos_sale_ticket')).jobs)).toEqual(['Bodega']);
      expect(t.printJobs()).toHaveLength(1);
    });

    it('lo que ya esperaba al principal pasa al respaldo y el principal no lo recibe al volver', async () => {
      const t = setup();
      t.route(STORE, 'pos_sale_ticket', t.caja.printers[0]);
      const { jobs } = await t.send('pos_sale_ticket');
      t.bodega.agent.is_backup = true;
      t.turnOff(t.caja.agent);
      await t.at(() => t.jobs.settleOverdue());
      t.caja.agent.last_seen_at = new Date();
      expect(await t.at(() => t.agentJobs.claim(t.caja.agent.id))).toEqual([]);
      const taken = (await t.at(() => t.agentJobs.claim(t.bodega.agent.id))) as any[];
      expect(taken.map((job) => job.id)).toEqual([jobs[0].id]);
      expect(t.printJobs()).toHaveLength(1);
    });

    it('sin papel y ya fallada: la toma el respaldo; si también falla, ahí se queda', async () => {
      const t = setup();
      t.route(STORE, 'pos_sale_ticket', t.caja.printers[0]);
      t.bodega.agent.is_backup = true;
      await t.send('pos_sale_ticket');
      const fail = async (agent: any) => {
        const [job] = (await t.at(() => t.agentJobs.claim(agent.id))) as any[];
        await t.at(() => t.agentJobs.start(agent.id, job.id, job.claim_id));
        return t.at(() => t.agentJobs.result(agent.id, job.id, { claim_id: job.claim_id, result: 'failed' }));
      };
      expect(await fail(t.caja.agent)).toEqual({ accepted: true, status: 'failed' });
      expect(t.printJobs()).toMatchObject([{ status: 'pending', agent_id: t.bodega.agent.id }]);
      await fail(t.bodega.agent);
      await t.at(() => t.jobs.settleOverdue());
      expect(t.printJobs()).toMatchObject([{ status: 'failed', agent_id: t.bodega.agent.id }]);
    });

    it('si pudo salir queda «por verificar» y el respaldo no la toca', async () => {
      const t = setup();
      t.route(STORE, 'pos_sale_ticket', t.caja.printers[0]);
      t.bodega.agent.is_backup = true;
      await t.send('pos_sale_ticket');
      const [job] = (await t.at(() => t.agentJobs.claim(t.caja.agent.id))) as any[];
      await t.at(() => t.agentJobs.start(t.caja.agent.id, job.id, job.claim_id));
      t.turnOff(t.caja.agent);
      t.printJobs()[0].lease_expires_at = new Date(0);
      await t.at(() => t.jobs.settleOverdue());
      expect(t.printJobs()).toMatchObject([{ status: 'needs_review', agent_id: t.caja.agent.id }]);
      expect(await t.at(() => t.agentJobs.claim(t.bodega.agent.id))).toEqual([]);
    });

    it('si el respaldo ya saca su copia, no saca además la del principal', async () => {
      const t = setup();
      t.route(STORE, 'pos_sale_ticket', t.caja.printers[0], { copy_printer_ids: [t.bodega.printers[0].id] });
      t.bodega.agent.is_backup = true;
      t.turnOff(t.caja.agent);
      await t.send('pos_sale_ticket');
      await t.at(() => t.jobs.settleOverdue());
      expect(t.printJobs().map((j) => j.agent_id)).toEqual([t.caja.agent.id, t.bodega.agent.id]);
    });

    it('una comanda 7 en el respaldo no se confunde con la 70', async () => {
      const t = setup();
      t.bodega.agent.is_backup = true;
      const job = (document_id: string, agent: any, printer: any) =>
        t.db.add('print_jobs', {
          store_id: STORE, format_type: 'kitchen_ticket', document_id, title: document_id, content_html: '<p>x</p>',
          content_meta: { width_mm: 80, is_roll: true }, dedupe_key: `auto|kitchen_ticket|${document_id}`,
          agent_id: agent.id, printer_id: printer.id, expires_at: new Date(Date.now() + 60_000),
        });
      job('70', t.bodega.agent, t.bodega.printers[0]);
      const waiting = job('7', t.caja.agent, t.caja.printers[0]);
      t.turnOff(t.caja.agent);
      await t.at(() => t.jobs.settleOverdue());
      expect(waiting.agent_id).toBe(t.bodega.agent.id);
    });

    it('uno por tienda: elegir otro reemplaza al anterior', async () => {
      const t = setup();
      await t.at(() => t.agents.updateAgent(t.caja.agent.id, { is_backup: true }));
      await t.at(() => t.agents.updateAgent(t.bodega.agent.id, { is_backup: true }));
      expect([t.caja.agent.is_backup, t.bodega.agent.is_backup]).toEqual([false, true]);
    });
  });

  describe('equipo con navegador', () => {
    it('imprime como los demás y solo recibe lo que esa persona puede ver', async () => {
      const t = setup();
      const agent = await t.at(() => t.agents.registerBrowser(DEVICE, 'Mostrador'));
      await t.at(() => t.agents.setCoverage(agent.id, { mode: 'all' }));
      await t.send('pos_sale_ticket');
      await t.send('kitchen_ticket');
      const claim = (permissions: string[]) =>
        t.at(() => t.agentJobs.claim(agent.id, 5, visibleJobs()), 1, permissions) as Promise<any[]>;
      expect((await claim(['store:vendix_print:print'])).map((j) => j.format_type)).toEqual(['kitchen_ticket']);
      expect((await claim(['store:pos:access'])).map((j) => j.format_type)).toEqual(['pos_sale_ticket']);
    });

    it('lo que su navegador no pide, porque quien lo usa no puede verlo, pasa al respaldo', async () => {
      const t = setup();
      const agent = await t.at(() => t.agents.registerBrowser(DEVICE, 'Mostrador'));
      await t.at(() => t.agents.setCoverage(agent.id, { mode: 'all' }));
      t.bodega.agent.is_backup = true;
      await t.send('pos_sale_ticket');
      const [job] = t.printJobs();
      await t.at(() => t.jobs.settleOverdue());
      expect(job.agent_id).toBe(agent.id);
      job.updated_at = new Date(Date.now() - 3 * 60_000);
      await t.at(() => t.jobs.settleOverdue());
      expect(t.printJobs()).toMatchObject([{ status: 'pending', agent_id: t.bodega.agent.id }]);
    });

    it('al registrarlo otra vez es el mismo equipo, y su clave no sale en la lista', async () => {
      const t = setup();
      await t.at(() => t.agents.registerBrowser(DEVICE, 'Mostrador'));
      await t.at(() => t.agents.registerBrowser(DEVICE, 'Caja 2'));
      const list = await t.at(() => t.agents.listAgents(DEVICE));
      expect(list.filter((a) => a.is_this).map((a) => a.name)).toEqual(['Caja 2']);
      expect(JSON.stringify(list.map(({ printers: _p, ...a }) => ({ ...a, installation_id: undefined })))).not.toContain(DEVICE);
    });
  });

  it('un equipo no puede limitarse a una caja de otra tienda', async () => {
    const t = setup();
    t.db.add('cash_registers', { id: 99, store_id: 2, name: 'Ajena' });
    await expect(
      t.at(() => t.agents.updateAgent(t.caja.agent.id, { only_cash_register_ids: [99] })),
    ).rejects.toMatchObject({ errorCode: 'VENDIX_PRINT_ROUTE_INVALID_001' });
  });

  describe('«Qué sale y dónde»', () => {
    const rowsOf = async (t: ReturnType<typeof setup>, format: string) =>
      (await t.at(() => t.destinations.overview())).filter((row) => row.format_type === format);

    it('dice lo que nadie imprime antes de que falle', async () => {
      const t = setup();
      t.route(STORE, 'kitchen_ticket', t.cocina.printers[0]);
      expect(await rowsOf(t, 'kitchen_ticket')).toMatchObject([{ issue: null, source: 'choice', scope_name: null }]);
      expect(await rowsOf(t, 'pos_sale_ticket')).toMatchObject([{ issue: 'nobody', places: [] }]);
    });

    it('la impresora de tickets cuenta para las comandas solo si salen solas', async () => {
      const t = setup();
      t.route(STORE, 'pos_sale_ticket', t.caja.printers[0]);
      const { settings } = t.db.rows('store_settings')[0];
      // Apagada «Enviar a cocina al pedir»: tocar «Imprimir comanda» abre el navegador.
      expect(await rowsOf(t, 'kitchen_ticket')).toMatchObject([{ issue: 'nobody', source: 'browser', places: [] }]);
      expect((await t.send('kitchen_ticket')).jobs).toEqual([]);
      settings.restaurant.kitchen_auto_fire = { enabled: true };
      expect(await rowsOf(t, 'kitchen_ticket')).toMatchObject([
        { issue: 'auto_only', source: 'register', places: [{ printer_name: 'Caja' }] },
      ]);
      // Con respaldo, la que se imprime a mano también tiene por dónde salir.
      t.bodega.agent.is_backup = true;
      expect(await rowsOf(t, 'kitchen_ticket')).toMatchObject([
        { issue: null, source: 'register', backup: { printer_name: 'Bodega' } },
      ]);
      expect(t.names((await t.send('kitchen_ticket')).jobs)).toEqual(['Bodega']);
    });

    it('separa por área o caja solo si salen distinto', async () => {
      const t = setup();
      t.caja.agent.prints_all = true;
      expect(await rowsOf(t, 'pos_sale_ticket')).toHaveLength(1);
      t.route(STORE, 'pos_sale_ticket', t.bodega.printers[0], { cash_register_id: 32 });
      const rows = await rowsOf(t, 'pos_sale_ticket');
      expect(rows.map((r) => [r.scope_name, r.places[0].printer_name])).toEqual([
        ['Caja 1', 'Caja'], ['Caja 2', 'Bodega'], [null, 'Caja'],
      ]);
    });

    it('las reservas siguen a los tickets de cada caja: no dice que nadie las imprime', async () => {
      const t = setup();
      t.route(STORE, 'pos_sale_ticket', t.caja.printers[0], { cash_register_id: 31 });
      t.route(STORE, 'pos_sale_ticket', t.bodega.printers[0], { cash_register_id: 32 });
      const rows = await rowsOf(t, 'reservation');
      expect(rows.map((r) => [r.scope_name, r.issue])).toEqual([['Caja 1', null], ['Caja 2', null], [null, 'nobody']]);
    });

    it('avisa si el principal no puede imprimir y muestra el respaldo', async () => {
      const t = setup();
      t.route(STORE, 'pos_sale_ticket', t.caja.printers[0]);
      t.turnOff(t.caja.agent);
      expect(await rowsOf(t, 'pos_sale_ticket')).toMatchObject([{ issue: 'not_ready' }]);
      t.bodega.agent.is_backup = true;
      expect(await rowsOf(t, 'pos_sale_ticket')).toMatchObject([
        { issue: null, source: 'backup', places: [{ printer_name: 'Bodega' }] },
      ]);
    });
  });
});
