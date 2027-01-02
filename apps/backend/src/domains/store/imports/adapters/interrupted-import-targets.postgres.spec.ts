/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { DefaultPanelUIService } from '../../../../common/services/default-panel-ui.service';
import { StaffProvisioningService } from '../../../../common/services/staff-provisioning.service';
import { UserRoleAssignmentService } from '../../../../common/services/user-role-assignment.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { CustomersService } from '../../customers/customers.service';
import { CrmSegmentMembersService } from '../../customers/crm/segments/crm-segment-members.service';
import { MembershipsService } from '../../memberships/memberships.service';
import { EmployeesService } from '../../payroll/employees/employees.service';
import { ImportWorld, type WorldCut, type WorldStore } from '../apply/import-apply.load.fakes-spec';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';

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
      // An account of the load has no other access than the one the load gave.
      expect((await w.codes(run)).flat()).not.toContain('account_access_unknown');

      expect(await w.undo(a, run)).toBe('reverted');
      // Salen de la tienda; la ficha es de la organización y no se desactiva.
      expect(await w.db().employee_stores.count({ where: { store_id: a.store_id, employee_id: { in: (await saved()).map((e: any) => e.id) } } })).toBe(0);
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

  it('un cliente repetido y hallado por un solo dato: la fila dice las dos cosas y entra una sola vez', async () => {
    const vip = await segment(`Repetido ${w.uid()}`);
    const ana = await w.customer(a, { phone: `3${w.digits()}` });
    const run = await w.preview(a, [
      { target: 'crm_segment_members', rows: [{ document: ana.document_number, phone: '', segment: vip.name }, { document: w.digits(), phone: ana.phone, segment: vip.name }] },
    ]);
    expect((await w.rows(run)).map((row) => row.action)).toEqual(['create', 'skip']);
    expect(await w.codes(run)).toEqual([[], ['duplicate_in_file', 'partial_match']]);
    expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    expect(await membersOf(vip.id)).toEqual([ana.id]);
    expect(await w.items(run)).toHaveLength(1);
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

  // ─── u5-30: what was left before lighting these targets ───────────────────

  const employee = (extra: Record<string, unknown>) => ({
    first_name: 'Empleado', last_name: w.uid(), document_type: 'CC', document_number: w.digits(), hire_date: '2026-01-15', contract_type: 'Indefinido', base_salary: 2_500_000, position: 'Mesero', is_user: 'No', email: '', ...extra,
  });

  describe('un empleado que ya tenía cuenta en la organización', () => {
    // Outside the graph of the importer: here what it writes is the point.
    beforeAll(() => {
      const prisma = w.app.get(GlobalPrismaService, { strict: false });
      (w.registry.require('employees') as any).writer.staffProvisioning = new StaffProvisioningService(prisma, new DefaultPanelUIService(prisma), new UserRoleAssignmentService(prisma));
    });

    /** Works in a sister store: starts there, with another app type. */
    const withAccount = async () => {
      const store = await w.db().stores.create({ data: { organization_id: a.organization_id, name: `Hermana ${w.uid()}`, slug: `h-${w.uid()}`.toLowerCase(), tax_id: w.digits() } });
      const tag = w.uid();
      const user = await w.db().users.create({
        data: {
          organization_id: a.organization_id, username: `u-${tag}`, email: `u-${tag}@harness.test`, first_name: 'Ana', last_name: tag, password: 'not-a-real-hash', state: 'active',
          document_type: 'CC', document_number: w.digits(), main_store_id: store.id,
        },
      });
      await w.db().user_settings.create({ data: { user_id: user.id, app_type: 'ORG_ADMIN', config: {} } });
      await w.db().store_users.create({ data: { store_id: store.id, user_id: user.id } });
      return { user, row: employee({ first_name: 'Ana', last_name: tag, document_number: user.document_number, is_user: 'Sí', email: user.email }) };
    };
    const defaults = async (id: number) => {
      const user = await w.db().users.findUniqueOrThrow({ where: { id }, include: { user_settings: true } });
      return [user.main_store_id, user.user_settings.app_type];
    };

    it.each([['sin corte', null], ['corte antes', 'before'], ['corte después de escribir', 'after']] as const)(
      '%s: deshacer le devuelve su tienda de inicio y su tipo de app',
      async (_how, cut) => {
        const { user, row } = await withAccount();
        const run = await w.preview(a, [{ target: 'employees', rows: [row as any, employee({}) as any] }]);
        if (cut) await w.cut(a, run, 'employees', cut);
        expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
        expect(await defaults(user.id)).toEqual([a.store_id, 'STORE_ADMIN']);
        expect((await w.codes(run)).flat()).not.toContain('account_before_unknown');
        // Cut after giving it, nobody can tell it from one given by hand.
        expect(await warned(run)).toEqual([cut === 'after', false]);
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await defaults(user.id)).toEqual([user.main_store_id, 'ORG_ADMIN']);
        expect(await accesses(user.id)).toBe(0);
      },
    );

    it('la carga se cortó entre su acceso y su ficha: nadie puede saber quién cambió su cuenta, y la fila lo dice', async () => {
      const { user, row } = await withAccount();
      const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
      const spy = jest.spyOn(EmployeesService.prototype, 'createOrAssociate').mockRejectedValue(new Error('sin conexión'));
      // The writer that dies does not take back the access it gave.
      const writer = (w.registry.require('employees') as any).writer;
      const withdraw = jest.spyOn(writer, 'withdrawFailedRowAccess').mockResolvedValue(false);
      await w.cut(a, run, 'employees', 'after');
      spy.mockRestore();
      withdraw.mockRestore();
      expect(await defaults(user.id)).toEqual([a.store_id, 'STORE_ADMIN']);
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 1, errors: 0 } });
      expect(await told(run)).toEqual([true]);
      expect(await warned(run)).toEqual([true]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await defaults(user.id)).toEqual([a.store_id, 'STORE_ADMIN']);
      expect(await accesses(user.id)).toBe(0);
    });

    // u5-47: the page is cut when it already said how the account was, and before touching it.
    const cutBeforeTouching = async (run: any) => {
      const spy = jest.spyOn((w.registry.require('employees') as any).writer, 'uploadEmployees').mockRejectedValue(new Error('sin conexión'));
      await w.cut(a, run, 'employees', 'after');
      spy.mockRestore();
    };
    const told = async (run: any) => (await w.codes(run)).map((codes) => codes.includes('account_change_unknown'));
    /** The rows that say, before undoing, that the access to this store goes away and who gave it is not known. */
    const warned = async (run: any) => (await w.rows(run)).map((row) => (row.errors ?? []).some((issue: any) => issue.message.includes('ese acceso se retira')));
    const accesses = (id: number, store_id = a.store_id): Promise<number> => w.db().store_users.count({ where: { store_id, user_id: id } });
    const byHand = async (id: number, { store = false, app = false, link = false }) => {
      if (store) await w.db().users.update({ where: { id }, data: { main_store_id: a.store_id } });
      if (app) await w.db().user_settings.update({ where: { user_id: id }, data: { app_type: 'STORE_ADMIN' } });
      if (link) await w.db().store_users.create({ data: { store_id: a.store_id, user_id: id } });
    };

    describe.each([
      ['la tienda de inicio', { store: true }],
      ['el tipo de app', { app: true }],
      ['los dos, con su acceso a la tienda', { store: true, app: true, link: true }],
    ])('una persona le cambia a mano %s entre el corte y «Continuar»', (_what, change: { store?: boolean; app?: boolean; link?: boolean }) => {
      it.each([[false], [true]])('deshacer conserva el cambio y la fila lo dice (otro corte tras escribir: %s)', async (again) => {
        const { user, row } = await withAccount();
        const run = await w.preview(a, [{ target: 'employees', rows: [row as any, employee({}) as any] }]);
        await cutBeforeTouching(run);
        expect(await defaults(user.id)).toEqual([user.main_store_id, 'ORG_ADMIN']);
        await byHand(user.id, change);
        if (again) await w.cut(a, run, 'employees', 'after');
        expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
        expect(await told(run)).toEqual([true, false]);
        expect(await warned(run)).toEqual([again || !!change.link, false]);
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await accesses(user.id)).toBe(0);
        // What the load did change goes back; what the person changed stays.
        expect(await defaults(user.id)).toEqual([change.store ? a.store_id : user.main_store_id, change.app ? 'STORE_ADMIN' : 'ORG_ADMIN']);
      });
    });

    it('si nadie la tocó entre el corte y «Continuar», no hay aviso y deshacer le devuelve lo suyo', async () => {
      const { user, row } = await withAccount();
      const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
      await cutBeforeTouching(run);
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 1, errors: 0 } });
      expect(await told(run)).toEqual([false]);
      expect(await warned(run)).toEqual([false]);
      expect(await defaults(user.id)).toEqual([a.store_id, 'STORE_ADMIN']);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await defaults(user.id)).toEqual([user.main_store_id, 'ORG_ADMIN']);
    });

    // u5-49: the access to this store, given by a person while the load was cut.
    it.each([[false], [true]])('una persona le da a mano solo el acceso a la tienda: la fila avisa antes de deshacer que se retira (otro corte tras escribir: %s)', async (again) => {
      const { user, row } = await withAccount();
      const run = await w.preview(a, [{ target: 'employees', rows: [row as any, employee({}) as any] }]);
      await cutBeforeTouching(run);
      await byHand(user.id, { link: true });
      if (again) await w.cut(a, run, 'employees', 'after');
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
      expect(await told(run)).toEqual([false, false]);
      expect(await warned(run)).toEqual([true, false]);
      const [said] = (await w.rows(run))[0].errors.filter((issue: any) => issue.code === 'account_access_unknown');
      expect(said.message).toContain('ese acceso se retira');
      expect(said.message).toContain('vuelve a dárselo en Usuarios');
      expect(await accesses(user.id)).toBe(1);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await accesses(user.id)).toBe(0);
      expect(await accesses(user.id, user.main_store_id)).toBe(1);
      expect(await defaults(user.id)).toEqual([user.main_store_id, 'ORG_ADMIN']);
    });

    it('el primer intento murió antes de mirar la cuenta y luego le dan el acceso: no se sabe, y la fila lo dice', async () => {
      const { user, row } = await withAccount();
      const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
      await w.cut(a, run, 'employees', 'before');
      await byHand(user.id, { link: true });
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 1, errors: 0 } });
      expect(await warned(run)).toEqual([true]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await accesses(user.id)).toBe(0);
    });

    /** Given when the page had already started and before the load read the account: its date says nothing. */
    const givenAtTheStart = (id: number) => {
      const target = w.registry.require('employees') as any;
      const real = target.keepAccounts.bind(target);
      jest.spyOn(target, 'keepAccounts').mockImplementationOnce(async (...args: unknown[]) => {
        await byHand(id, { link: true });
        return real(...args);
      });
    };

    describe.each([['antes de cargar', false], ['al empezar la página, antes del primer intento de escribir', true]])('ya tenía el acceso a la tienda (%s)', (_when, atTheStart) => {
      it.each([['antes de escribir', false], ['después de escribir', true]])('corte %s: sin aviso, y deshacer lo conserva', async (_how, after) => {
        const { user, row } = await withAccount();
        const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
        if (atTheStart) givenAtTheStart(user.id);
        else await byHand(user.id, { link: true });
        if (after) await w.cut(a, run, 'employees', 'after');
        else await cutBeforeTouching(run);
        expect(await accesses(user.id)).toBe(1);
        expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 1, errors: 0 } });
        expect(await warned(run)).toEqual([false]);
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await accesses(user.id)).toBe(1);
        expect(await defaults(user.id)).toEqual([user.main_store_id, 'ORG_ADMIN']);
      });

      it('la marca de una versión anterior no lo dice: solo cuenta la fecha del acceso', async () => {
        const { user, row } = await withAccount();
        const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
        if (atTheStart) givenAtTheStart(user.id);
        else await byHand(user.id, { link: true });
        await cutBeforeTouching(run);
        const [table] = await w.db().import_tables.findMany({ where: { run_id: run.id } });
        const mark = table.page_mark as any;
        for (const photo of Object.values<any>(mark.evidence)) {
          expect(photo[user.id].member_at_start).toBe(true);
          delete photo[user.id].member_at_start;
        }
        await w.db().import_tables.update({ where: { id: table.id }, data: { page_mark: mark } });
        await w.load(a, run);
        expect(await warned(run)).toEqual([atTheStart]);
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await accesses(user.id)).toBe(atTheStart ? 0 : 1);
      });
    });

    // u5-51: undone without «Continuar».
    const undoNotices = async (run: any): Promise<string[]> => (await w.undoPreview(a, run)).preview.notices.filter((n: string) => n.includes('de Empleados'));

    it('corte, acceso a mano y «Deshacer» sin «Continuar»: la vista previa ya lo dice, una vez y con sus filas, y no escribe nada', async () => {
      const people = [await withAccount(), await withAccount()];
      const run = await w.preview(a, [{ target: 'employees', rows: [...people.map(({ row }) => row as any), employee({}) as any] }]);
      await cutBeforeTouching(run);
      for (const { user } of people) await byHand(user.id, { link: true });
      await w.cut(a, run, 'employees', 'after');
      const now = Date.now();
      await w.db().import_runs.update({ where: { id: run.id }, data: { status: 'partial', apply_job_id: null, completed_at: new Date(now), undo_until: new Date(now + 86_400_000) } });
      const kept = async () => JSON.stringify([await w.items(run), await w.rows(run), await w.db().import_tables.findMany({ where: { run_id: run.id } })], (_, v) => (typeof v === 'bigint' ? `${v}` : v));
      const before = await kept();
      const [said, ...more] = await undoNotices(run);
      expect(more).toEqual([]);
      expect(said).toMatch(/^En 2 filas de Empleados: .*ese acceso se retira/);
      for (const { user } of people) expect(said).not.toContain(user.last_name);
      expect(await kept()).toBe(before);
      // What is undone does not change.
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await Promise.all(people.map(({ user }) => accesses(user.id)))).toEqual([0, 0]);
    });

    it('sin corte, la vista previa del deshacer no dice nada nuevo', async () => {
      const { row } = await withAccount();
      const run = await w.preview(a, [{ target: 'employees', rows: [row as any, employee({}) as any] }]);
      await w.load(a, run);
      expect(await undoNotices(run)).toEqual([]);
    });

    it('el vínculo que tenía se quita y la carga lo crea de nuevo entre dos cortes: se retira y la fila lo dice; el mismo de antes se conserva', async () => {
      const people = [await withAccount(), await withAccount()];
      const run = await w.preview(a, [{ target: 'employees', rows: people.map(({ row }) => row as any) }]);
      const [again, same] = people.map(({ user }) => user);
      for (const { id } of [again, same]) await byHand(id, { link: true });
      await cutBeforeTouching(run);
      await w.db().store_users.deleteMany({ where: { store_id: a.store_id, user_id: again.id } });
      await w.cut(a, run, 'employees', 'after');
      expect([await accesses(again.id), await accesses(same.id)]).toEqual([1, 1]);
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
      expect(await warned(run)).toEqual([true, false]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect([await accesses(again.id), await accesses(same.id)]).toEqual([0, 1]);
    });

    it('una marca sin el id del vínculo se lee como hasta hoy', async () => {
      const { user, row } = await withAccount();
      const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
      givenAtTheStart(user.id);
      await cutBeforeTouching(run);
      const [table] = await w.db().import_tables.findMany({ where: { run_id: run.id } });
      const mark = table.page_mark as any;
      for (const photo of Object.values<any>(mark.evidence)) {
        expect(photo[user.id].member_link_id).toEqual(expect.any(Number));
        delete photo[user.id].member_link_id;
      }
      await w.db().import_tables.update({ where: { id: table.id }, data: { page_mark: mark } });
      await w.load(a, run);
      expect(await warned(run)).toEqual([false]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await accesses(user.id)).toBe(1);
    });

    it('dos tiendas: la misma persona con cuenta en otra organización queda como estaba', async () => {
      const b = await w.createStore('B', ['gym']);
      const { user, row } = await withAccount();
      const tag = w.uid();
      const theirs = await w.db().users.create({
        data: { organization_id: b.organization_id, username: `b-${tag}`, email: `b-${tag}@harness.test`, first_name: 'Ana', last_name: tag, password: 'not-a-real-hash', state: 'active', document_type: 'CC', document_number: user.document_number, main_store_id: b.store_id },
      });
      await w.db().user_settings.create({ data: { user_id: theirs.id, app_type: 'ORG_ADMIN', config: {} } });
      await w.db().store_users.create({ data: { store_id: b.store_id, user_id: theirs.id } });
      const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
      await cutBeforeTouching(run);
      await byHand(user.id, { store: true, link: true });
      await w.load(a, run);
      expect(await warned(run)).toEqual([true]);
      await w.undo(a, run);
      expect([await accesses(user.id), await accesses(user.id, user.main_store_id), await accesses(theirs.id, b.store_id)]).toEqual([0, 1, 1]);
      expect(await defaults(user.id)).toEqual([a.store_id, 'ORG_ADMIN']);
      expect(await defaults(theirs.id)).toEqual([b.store_id, 'ORG_ADMIN']);
      const [{ page_mark }] = await w.db().import_tables.findMany({ where: { run_id: run.id } });
      expect(JSON.stringify(page_mark ?? {})).not.toContain(`"${theirs.id}"`);
    });

    it('si nadie puede saber cómo estaba su cuenta, la fila lo dice y no se adivina', async () => {
      const { user, row } = await withAccount();
      const run = await w.preview(a, [{ target: 'employees', rows: [row as any, employee({}) as any] }]);
      await w.cut(a, run, 'employees', 'after');
      await w.db().$executeRaw`UPDATE "import_tables" SET "page_mark" = "page_mark" - 'evidence' WHERE "run_id" = ${run.id}`;
      await w.load(a, run);
      expect((await w.codes(run)).map((codes) => codes.includes('account_before_unknown'))).toEqual([true, false]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await defaults(user.id)).toEqual([a.store_id, 'STORE_ADMIN']);
    });
  });

  it('una cuenta nueva que quedó sin su empleado por el corte: continuar la usa y deshacer la retira', async () => {
    const row = employee({ is_user: 'Sí', email: `n-${w.uid()}@harness.test` });
    const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
    const spy = jest.spyOn(EmployeesService.prototype, 'createOrAssociate').mockRejectedValue(new Error('sin conexión'));
    const withdraw = jest.spyOn((w.registry.require('employees') as any).writer, 'withdrawFailedRowAccess').mockResolvedValue(false);
    await w.cut(a, run, 'employees', 'after');
    spy.mockRestore();
    withdraw.mockRestore();
    const [user] = await w.db().users.findMany({ where: { document_number: row.document_number } });
    expect(user).toBeDefined();
    expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 1, errors: 0 } });
    expect(await w.db().users.count({ where: { document_number: row.document_number } })).toBe(1);
    expect((await w.codes(run)).flat()).not.toContain('account_access_unknown');
    expect(await w.undo(a, run)).toBe('reverted');
    expect((await w.db().users.findUniqueOrThrow({ where: { id: user.id } })).state).toBe('inactive');
  });

  it('una cuenta que creó la carga y la persona activó antes de «Continuar»: el aviso no dice que ya la tenía, y deshacer la deja activa y sin acceso (u5-51)', async () => {
    const row = employee({ is_user: 'Sí', email: `n-${w.uid()}@harness.test` });
    const run = await w.preview(a, [{ target: 'employees', rows: [row as any] }]);
    const spy = jest.spyOn(EmployeesService.prototype, 'createOrAssociate').mockRejectedValue(new Error('sin conexión'));
    const withdraw = jest.spyOn((w.registry.require('employees') as any).writer, 'withdrawFailedRowAccess').mockResolvedValue(false);
    await w.cut(a, run, 'employees', 'after');
    spy.mockRestore();
    withdraw.mockRestore();
    const [user] = await w.db().users.findMany({ where: { document_number: row.document_number } });
    expect(user.state).toBe('pending_verification');
    await w.db().users.update({ where: { id: user.id }, data: { state: 'active' } });
    expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 1, errors: 0 } });
    const said = (await w.rows(run))[0].errors.map((issue: any) => issue.message).join(' ');
    expect(said).toContain('se creó durante una carga que se interrumpió y ya está en uso');
    expect(said).not.toContain('ya tenía cuenta');
    expect(await w.undo(a, run)).toBe('reverted');
    expect((await w.db().users.findUniqueOrThrow({ where: { id: user.id } })).state).toBe('active');
    expect(await w.db().store_users.count({ where: { store_id: a.store_id, user_id: user.id } })).toBe(0);
  });

  it('empleados cortados a mitad de página: cada uno una sola vez', async () => {
    const rows = [employee({}), employee({}), employee({})] as any[];
    const run = await w.preview(a, [{ target: 'employees', rows }]);
    const real = EmployeesService.prototype.createOrAssociate;
    let calls = 0;
    const spy = jest.spyOn(EmployeesService.prototype, 'createOrAssociate').mockImplementation(function (this: EmployeesService, ...args) {
      return ++calls > 1 ? Promise.reject(new Error('sin conexión')) : real.apply(this, args);
    });
    await w.cut(a, run, 'employees', 'after');
    spy.mockRestore();
    const saved = () => w.db().employees.count({ where: { document_number: { in: rows.map((row) => row.document_number) }, employee_stores: { some: { store_id: a.store_id, status: 'active' } } } });
    expect(await saved()).toBe(1);
    expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 3, errors: 0 } });
    expect(await saved()).toBe(3);
    expect(await w.undo(a, run)).toBe('reverted');
    expect(await saved()).toBe(0);
  });

  it('un socio que quedó sin su membresía por el corte: no se repite la persona y deshacer la retira', async () => {
    const rows = [0, 1].map((i) => ({
      full_name: `Socio${i} Medio`, document_type: 'CC', document_number: w.digits(), email: `sm-${w.uid()}@harness.test`, plan_name: `Medio ${w.uid()}`, price: 80_000, start_date: '2026-12-01', end_date: '2026-12-31',
    }));
    rows[1].plan_name = rows[0].plan_name;
    const run = await w.preview(a, [{ target: 'memberships', rows }]);
    const spy = jest.spyOn(MembershipsService.prototype, 'createFromImport').mockRejectedValue(new Error('sin conexión'));
    await w.cut(a, run, 'memberships', 'after');
    spy.mockRestore();
    const people = () => w.db().users.count({ where: { document_number: { in: rows.map((row) => row.document_number) }, state: { not: 'archived' } } });
    await w.load(a, run);
    expect(await people()).toBe(2);
    const plans = await w.db().membership_plans.findMany({ where: { store_id: a.store_id, name: rows[0].plan_name } });
    expect(plans).toHaveLength(1);
    expect(await w.db().memberships.count({ where: { plan_id: plans[0].id, status: { not: 'cancelled' } } })).toBe(2);
    expect(await w.undo(a, run)).toBe('reverted');
    expect(await people()).toBe(0);
  });

  describe('segmentos: a quién metió la importación', () => {
    const sheet = (vip: { name: string }, people: { document_number: string }[]) => ({ target: 'crm_segment_members' as const, rows: people.map((user) => ({ document: user.document_number, segment: vip.name })) });
    const members = () => w.app.get(CrmSegmentMembersService, { strict: false });

    it('quien subió el archivo agrega a alguien a mano tras el corte: no se le adopta, la fila lo dice y sigue al deshacer', async () => {
      const vip = await segment(`Mano ${w.uid()}`);
      const [one, two] = [await w.customer(a), await w.customer(a)];
      const run = await w.preview(a, [sheet(vip, [one, two])]);
      await w.cut(a, run, 'crm_segment_members', 'before');
      await w.inStore(a, () => members().add(one.id, vip.id));
      await w.load(a, run);
      expect((await w.items(run)).map((item) => item.entity_id)).toEqual([two.id]);
      expect((await w.rows(run)).map((row) => row.status === 'error')).toEqual([true, false]);
      await w.undo(a, run);
      expect(await membersOf(vip.id)).toEqual([one.id]);
    });

    it('la quitó y la volvió a agregar a mano tras el corte: ya no es de la importación', async () => {
      const vip = await segment(`Vuelta ${w.uid()}`);
      const [one, two] = [await w.customer(a), await w.customer(a)];
      const run = await w.preview(a, [sheet(vip, [one, two])]);
      await w.cut(a, run, 'crm_segment_members', 'after');
      await w.inStore(a, () => members().remove(one.id, vip.id));
      await w.inStore(a, () => members().add(one.id, vip.id));
      await w.load(a, run);
      await w.undo(a, run);
      expect(await membersOf(vip.id)).toEqual([one.id]);
    });

    it('quien subió el archivo agrega a alguien a mano mientras carga: nadie sabe a quién metió cada uno, las filas lo dicen y nadie sale', async () => {
      const vip = await segment(`A la vez ${w.uid()}`);
      const [one, two] = [await w.customer(a), await w.customer(a)];
      const run = await w.preview(a, [sheet(vip, [one, two])]);
      const real = CrmSegmentMembersService.prototype.addMany;
      const spy = jest.spyOn(CrmSegmentMembersService.prototype, 'addMany').mockImplementation(async function (this: CrmSegmentMembersService, ...args) {
        await members().add(one.id, vip.id);
        return real.apply(this, args);
      });
      await w.load(a, run);
      spy.mockRestore();
      expect(await membersOf(vip.id)).toEqual([one.id, two.id]);
      expect((await w.items(run)).map((item) => item.entity_id)).toEqual([]);
      expect((await w.codes(run)).every((codes) => codes.includes('member_author_unknown'))).toBe(true);
    });

    it('varias páginas y un miembro a mano: salen solo los de la importación y el conteo queda bien', async () => {
      const vip = await segment(`Páginas ${w.uid()}`);
      const people = await Promise.all(Array.from({ length: 230 }, () => w.customer(a)));
      const byHand = await w.customer(a);
      await w.inStore(a, () => members().add(byHand.id, vip.id));
      const run = await w.preview(a, [sheet(vip, people)]);
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 230, errors: 0 } });
      expect((await w.db().crm_segments.findUniqueOrThrow({ where: { id: vip.id } })).last_count).toBe(231);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await membersOf(vip.id)).toEqual([byHand.id]);
      expect((await w.db().crm_segments.findUniqueOrThrow({ where: { id: vip.id } })).last_count).toBe(1);
    });

    describe('un cliente nuevo del mismo libro que comparte teléfono con un miembro', () => {
      const setup = async (own: Record<string, string>) => {
        const vip = await segment(`Casa ${w.uid()}`);
        const phone = `3${w.digits()}`;
        const ana = await w.customer(a, { phone });
        await w.inStore(a, () => members().add(ana.id, vip.id));
        const fresh = { first_name: 'Hija', last_name: 'Nueva', document_type: 'CC', document_number: w.digits(), ...(own.phone === 'same' ? { phone } : {}) };
        const run = await w.preview(a, [
          { target: 'customers', rows: [fresh] },
          { target: 'crm_segment_members', rows: [{ document: fresh.document_number, phone, segment: vip.name }] },
        ]);
        return { vip, ana, fresh, run };
      };
      const last = async (run: any) => (await w.codes(run)).at(-1);

      it('su ficha del libro trae los dos datos: entra al segmento, nunca «Ya estaba»', async () => {
        const { vip, ana, fresh, run } = await setup({ phone: 'same' });
        expect(await last(run)).toEqual(['customer_in_import']);
        expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
        const user = await w.db().users.findFirstOrThrow({ where: { document_number: fresh.document_number } });
        expect(await membersOf(vip.id)).toEqual([ana.id, user.id]);
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await membersOf(vip.id)).toEqual([ana.id]);
      });

      it.each([
        ['un correo', {}],
        ['un teléfono de dos clientes, que su ficha también trae,', { shared: true }],
      ])('%s que no está en su ficha o no alcanza para saber quién es: manda su documento y entra (corte incluido)', async (_what, { shared = false }: { shared?: boolean }) => {
        const vip = await segment(`Correo ${w.uid()}`);
        const phone = `3${w.digits()}`;
        if (shared) await Promise.all([w.customer(a, { phone }), w.customer(a, { phone })]);
        const fresh = { first_name: 'Solo', last_name: 'Documento', document_type: 'CC', document_number: w.digits(), ...(shared ? { phone } : {}) };
        const other: Record<string, string> = shared ? { phone } : { email: `x-${w.uid()}@harness.test` };
        const run = await w.preview(a, [
          { target: 'customers', rows: [fresh] },
          { target: 'crm_segment_members', rows: [{ document: fresh.document_number, ...other, segment: vip.name }] },
        ]);
        expect(await last(run)).toEqual(['customer_in_import']);
        await w.cut(a, run, 'crm_segment_members', 'after');
        expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
        const user = await w.db().users.findFirstOrThrow({ where: { document_number: fresh.document_number } });
        expect(await membersOf(vip.id)).toEqual([user.id]);
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await membersOf(vip.id)).toEqual([]);
      });

      it('los datos apuntan a dos personas: la fila lo pregunta y no entra nadie en silencio', async () => {
        const { vip, ana, run } = await setup({});
        expect(await last(run)).toEqual(['match_conflict']);
        await w.load(a, run);
        expect(await membersOf(vip.id)).toEqual([ana.id]);
      });

      it.each([
        ['excluida', { excluded: true }],
        ['con error', { status: 'error', action: 'error' }],
      ])('su ficha está %s: salen los dos avisos y no entra nadie', async (_how, state) => {
        const { vip, ana, run } = await setup({ phone: 'same' });
        const [customers, segments] = await w.db().import_tables.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
        await w.db().import_staging_rows.updateMany({ where: { table_id: customers.id }, data: state });
        await w.db().import_staging_rows.updateMany({ where: { table_id: segments.id }, data: { action: 'create', status: 'valid' } });
        await w.inStore(a, () => w.app.get(ImportStagingValidationService, { strict: false }).revalidateTable(run, segments.id));
        expect(await last(run)).toEqual(['already_member', 'partial_match']);
        await w.load(a, run);
        expect(await membersOf(vip.id)).toEqual([ana.id]);
        expect(await w.items(run, 'crm_segment_members')).toEqual([]);
      });

      it('si su ficha no se pudo cargar, no se agrega a la otra persona', async () => {
        const { vip, ana, run } = await setup({ phone: 'same' });
        await w.inStore(a, () => members().remove(ana.id, vip.id));
        const spy = jest.spyOn(CustomersService.prototype, 'create').mockRejectedValue(new Error('sin conexión'));
        await w.load(a, run);
        spy.mockRestore();
        expect(await membersOf(vip.id)).toEqual([]);
        expect((await w.rows(run)).at(-1).status).toBe('error');
      });
    });

    it('dos tiendas: el mismo archivo mete a los clientes de cada una, y deshacer una no toca la otra', async () => {
      const b = await w.createStore('B', ['gym']);
      const document_number = w.digits();
      const name = `Dos ${w.uid()}`;
      const [mine, theirs] = [await w.customer(a, { document_number }), await w.customer(b, { document_number })];
      const [vip, other] = [await segment(name), await w.db().crm_segments.create({ data: { store_id: b.store_id, name, filter: { op: 'and', rules: [] }, is_dynamic: false } })];
      const [run, another] = [await w.preview(a, [sheet(vip, [mine])]), await w.preview(b, [sheet(vip, [theirs])])];
      await w.cut(a, run, 'crm_segment_members', 'after');
      await w.load(a, run);
      await w.load(b, another);
      expect([await membersOf(vip.id), await membersOf(other.id)]).toEqual([[mine.id], [theirs.id]]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect([await membersOf(vip.id), await membersOf(other.id)]).toEqual([[], [theirs.id]]);
    });
  });

  it('editar un cliente revalida los segmentos y no las existencias, y las filas quedan iguales', async () => {
    const vip = await segment(`Editar ${w.uid()}`);
    const product = { name: `Producto ${w.uid()}`, sku: `ED-${w.uid()}`, base_price: 1_000 };
    const fresh = { first_name: 'Edita', last_name: 'Cliente', document_type: 'CC', document_number: w.digits() };
    const run = await w.preview(a, [
      { target: 'products', rows: [product] },
      { target: 'inventory_adjustments', rows: [{ sku: product.sku, quantity: 5 }] },
      { target: 'customers', rows: [fresh] },
      { target: 'crm_segment_members', rows: [{ document: fresh.document_number, segment: vip.name }] },
    ]);
    await w.db().import_tables.updateMany({ where: { run_id: run.id, target_key: 'inventory_adjustments' }, data: { movement: 'initial_stock' } });
    const validation: any = w.app.get(ImportStagingValidationService, { strict: false });
    const tables = await w.db().import_tables.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
    await w.inStore(a, () => validation.revalidateTable(run, tables[1].id));
    const photo = async () => (await w.rows(run)).map(({ id, action, status, errors, data }) => ({ id, action, status, errors, data }));
    const before = await photo();
    const validated = jest.spyOn(validation, 'validateTable');
    await w.inStore(a, () => validation.revalidateRows(run, tables[2].id, [before[2].id]));
    const ids = validated.mock.calls.map(([, id]) => id);
    expect(ids).toContain(tables[3].id);
    expect(ids).not.toContain(tables[1].id);
    expect(await photo()).toEqual(before);
  });
});
