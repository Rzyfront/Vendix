/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { ImportWorld, type WorldCut, type WorldStore } from '../apply/import-apply.load.fakes-spec';
import { useImportScope } from '../contracts/testing/import-scope.testing';

/**
 * u3-22 · empleados, membresías, habitaciones y segmentos: continuar una
 * carga cortada (odd/tasks/importador-universal.md §13.4; D21, S12).
 *
 * Como dueño de una tienda, quiero que si el servidor se cae mientras cargo mi
 * gente o mis habitaciones y pulso «Continuar», cada uno quede una sola vez y
 * pueda deshacerlo, para no revisar uno por uno qué alcanzó a entrar.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/interrupted-import-targets.postgres.spec.ts
 */
describeDestructiveE2E('u3-22 · a cut load of people, rooms and segments goes on without repeating nor losing anything (Postgres)', () => {
  jest.setTimeout(180_000);
  // A later phase lights them (O5).
  useImportScope();
  const w = new ImportWorld();
  let a: WorldStore;

  beforeAll(async () => {
    assertDisposableDatabase();
    await w.start();
    a = await w.createStore('A', ['hospitality', 'gym']);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => w.stop());

  const segment = (name: string) => w.db().crm_segments.create({ data: { store_id: a.store_id, name, filter: { op: 'and', rules: [] }, is_dynamic: false } });
  const membersOf = async (segment_id: number): Promise<number[]> =>
    (await w.db().crm_segment_members.findMany({ where: { segment_id }, orderBy: { customer_id: 'asc' } })).map((m: any) => m.customer_id);

  describe.each<WorldCut>(['before', 'after'])('corte «%s» de escribir', (cut) => {
    it('empleados: creados una sola vez, con su acceso, y deshacer los retira', async () => {
      const documents = [w.digits(), w.digits(), w.digits()];
      const rows = documents.map((document_number, i) => ({
        first_name: `Empleado ${i}`, last_name: w.uid(), document_type: 'CC', document_number, hire_date: '2026-01-15', contract_type: 'Indefinido', base_salary: 2_500_000, position: 'Mesero',
        ...(i === 0 ? { is_user: 'Sí', email: `e-${w.uid()}@harness.test` } : { is_user: 'No', email: '' }),
      }));
      const run = await w.preview(a, [{ target: 'employees', rows }]);
      await w.cut(a, run, 'employees', cut);
      const saved = () => w.db().employees.findMany({ where: { organization_id: a.organization_id, document_number: { in: documents } }, orderBy: { id: 'asc' } });
      expect(await saved()).toHaveLength(cut === 'after' ? 3 : 0);

      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 3, errors: 0 } });
      const employees = await saved();
      expect(employees).toHaveLength(3);
      expect((await w.items(run, 'employees')).map((item) => item.entity_id).sort()).toEqual(employees.map((e: any) => e.id).sort());
      const [{ user_id }] = employees;
      expect(user_id).not.toBeNull();
      expect((await w.effects(run)).filter((effect) => effect.kind === 'user_provisioning')).toHaveLength(1);

      expect(await w.undo(a, run)).toBe('reverted');
      expect((await saved()).every((e: any) => e.status !== 'active')).toBe(true);
      expect(await w.db().store_users.count({ where: { store_id: a.store_id, user_id } })).toBe(0);
    });

    it('membresías: cada persona con su plan una sola vez, y deshacer retira membresías, plan y clientes', async () => {
      const plan_name = `Mensual ${w.uid()}`;
      const documents = [w.digits(), w.digits(), w.digits()];
      const rows = documents.map((document_number, i) => ({
        full_name: `Socio${i} Apellido`, document_type: 'CC', document_number, email: `m-${w.uid()}@harness.test`, plan_name, price: 80_000, start_date: '2026-12-01', end_date: '2026-12-31',
      }));
      const run = await w.preview(a, [{ target: 'memberships', rows }]);
      await w.cut(a, run, 'memberships', cut);
      const active = async () => {
        const plans = await w.db().membership_plans.findMany({ where: { store_id: a.store_id, name: plan_name } });
        return w.db().memberships.count({ where: { plan_id: { in: plans.map((plan: any) => plan.id) }, status: { not: 'cancelled' } } });
      };
      expect(await active()).toBe(cut === 'after' ? 3 : 0);

      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      expect(await active()).toBe(3);
      const people = await w.db().users.findMany({ where: { document_number: { in: documents } } });
      expect(people).toHaveLength(3);
      expect((await w.items(run)).map((item) => `${item.entity}:${item.action}`).sort()).toEqual([
        ...Array(3).fill('customers:created'), 'membership_plans:created', ...Array(3).fill('memberships:created'),
      ]);

      expect(await w.undo(a, run)).toBe('reverted');
      expect(await active()).toBe(0);
      expect(await w.db().membership_plans.count({ where: { store_id: a.store_id, name: plan_name, is_active: true } })).toBe(0);
      expect(await w.db().users.count({ where: { document_number: { in: documents }, state: { not: 'archived' } } })).toBe(0);
    });

    it('habitaciones: creadas una sola vez, con su ítem, y deshacer las desactiva', async () => {
      const type = `Doble ${w.uid()}`;
      const product = await w.product(a, { name: `Noche ${type}` });
      await w.db().lodging_unit_types.create({ data: { store_id: a.store_id, product_id: product.id, name: type, max_adults: 2, max_occupancy: 2 } });
      const rows = Array.from({ length: 4 }, () => ({ code: `H${w.digits()}`, unit_type: type, floor: '1' }));
      const run = await w.preview(a, [{ target: 'rooms', rows }]);
      await w.cut(a, run, 'rooms', cut);
      const rooms = () => w.db().lodging_units.findMany({ where: { store_id: a.store_id, code: { in: rows.map((row) => row.code) } }, orderBy: { id: 'asc' } });
      expect(await rooms()).toHaveLength(cut === 'after' ? 4 : 0);

      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 4, errors: 0 } });
      const saved = await rooms();
      expect(saved).toHaveLength(4);
      expect((await w.items(run, 'rooms')).map((item) => item.entity_id)).toEqual(saved.map((room: any) => room.id));

      expect(await w.undo(a, run)).toBe('reverted');
      expect((await rooms()).map((room: any) => room.is_active)).toEqual([false, false, false, false]);
    });

    it('segmento: los agregados quedan con su ítem y deshacer los quita; quien ya era miembro sigue', async () => {
      const vip = await segment(`VIP ${w.uid()}`);
      const [old, ...fresh] = [await w.customer(a), await w.customer(a), await w.customer(a)];
      await w.db().crm_segment_members.create({ data: { store_id: a.store_id, segment_id: vip.id, customer_id: old.id, created_by_user_id: a.user_id, created_at: new Date(Date.now() - 86_400_000) } });
      const run = await w.preview(a, [{ target: 'crm_segment_members', rows: [old, ...fresh].map((user) => ({ document: user.document_number, segment: vip.name })) }]);
      await w.cut(a, run, 'crm_segment_members', cut);
      expect(await membersOf(vip.id)).toHaveLength(cut === 'after' ? 3 : 1);

      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      expect(await membersOf(vip.id)).toHaveLength(3);
      expect((await w.items(run)).map((item) => item.entity_id).sort()).toEqual(fresh.map((user) => user.id).sort());

      expect(await w.undo(a, run)).toBe('reverted');
      expect(await membersOf(vip.id)).toEqual([old.id]);
    });
  });

  it('segmento: a quien otra persona agregó durante el corte no se le adopta, y la fila lo dice', async () => {
    const vip = await segment(`VIP ${w.uid()}`);
    const [one, two] = [await w.customer(a), await w.customer(a)];
    const other = await w.customer(a);
    const run = await w.preview(a, [{ target: 'crm_segment_members', rows: [one, two].map((user) => ({ document: user.document_number, segment: vip.name })) }]);
    await w.cut(a, run, 'crm_segment_members', 'before');
    await w.db().crm_segment_members.create({ data: { store_id: a.store_id, segment_id: vip.id, customer_id: one.id, created_by_user_id: other.id } });
    await w.load(a, run);
    expect((await w.items(run)).map((item) => item.entity_id)).toEqual([two.id]);
    expect((await w.codes(run))[0].length).toBeGreaterThan(0);
    await w.undo(a, run);
    expect(await membersOf(vip.id)).toEqual([one.id]);
  });

  it('un libro con clientes nuevos y la hoja que los mete a un segmento: todos creados y dentro, y deshacer revierte ambos', async () => {
    const vip = await segment(`Nuevos ${w.uid()}`);
    const people = [0, 1, 2].map((i) => ({ first_name: `Nuevo${i}`, last_name: 'Cliente', document_type: 'CC', document_number: w.digits() }));
    const run = await w.preview(a, [
      { target: 'crm_segment_members', rows: people.map(({ document_number }) => ({ document: document_number, segment: vip.name })) },
      { target: 'customers', rows: people },
    ]);
    // The sheet of the segment comes first and was reviewed before the other: nobody is in error.
    expect((await w.rows(run)).filter((row) => row.action === 'error')).toEqual([]);
    expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    const created = await w.db().users.findMany({ where: { document_number: { in: people.map((p) => p.document_number) } }, orderBy: { id: 'asc' } });
    expect(created).toHaveLength(3);
    expect(await membersOf(vip.id)).toEqual(created.map((user: any) => user.id));

    expect(await w.undo(a, run)).toBe('reverted');
    expect(await membersOf(vip.id)).toEqual([]);
    expect(await w.db().users.count({ where: { id: { in: created.map((user: any) => user.id) }, state: 'archived' } })).toBe(3);
  });

  it('un teléfono igual al documento de otro cliente no lo empareja, ni al revés', async () => {
    const vip = await segment(`Cruce ${w.uid()}`);
    const number = `3${w.digits()}`;
    const byDocument = await w.customer(a, { document_number: number });
    const byPhone = await w.customer(a, { phone: `3${w.digits()}` });
    const run = await w.preview(a, [{ target: 'crm_segment_members', rows: [{ phone: number, document: '', segment: vip.name }, { phone: '', document: byPhone.phone, segment: vip.name }] }]);
    await w.load(a, run);
    expect((await w.rows(run)).map((row) => row.status)).toEqual(['error', 'error']);
    expect(await membersOf(vip.id)).toEqual([]);
    expect(byDocument.id).not.toBe(byPhone.id);
  });
});
