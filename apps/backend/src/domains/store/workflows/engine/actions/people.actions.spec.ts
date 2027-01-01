import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowInstanceRow } from '../workflow-engine.types';
import { WorkflowPeopleActions } from './people.actions';
import { WorkflowVendixActionName } from '@common/workflows/contract';
import { WorkflowActionContext, WorkflowActionInputError, WorkflowNeedsPersonError } from './workflow-action.types';

type Seen = { user_id?: number; store_id?: number; permissions?: string[] };

describe('WorkflowPeopleActions', () => {
  const PERMISSIONS = ['store:crm_tasks:manage'];
  let seen: Seen[];
  let instanceRow: Record<string, unknown>;

  const record = () => {
    const c = RequestContextService.getContext();
    seen.push({
      user_id: c?.user_id,
      store_id: c?.store_id,
      permissions: c?.permissions,
    });
  };
  const svc = (id: number) =>
    jest.fn().mockImplementation(async () => {
      record();
      return { id };
    });

  const prisma: Record<string, any> = {
    withoutScope: () => prisma,
    workflow_instance_events: { findFirst: jest.fn().mockResolvedValue(null) },
    workflow_instances: { findFirst: jest.fn().mockResolvedValue(null) },
    crm_customer_tags: { findMany: jest.fn() },
    // No reschedule request awaiting approval unless a test files one.
    booking_reschedule_requests: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const assignment = { resolveUserIds: jest.fn() };
  const customers = { create: svc(11), update: svc(12) };
  const customerCrm = { setTags: svc(13) };
  const suppliers = { create: svc(21), update: svc(22) };
  const employees = { create: svc(31), update: svc(32) };
  const crmTasks = { create: svc(77) };
  const reservations = { confirm: svc(41), create: svc(42), cancel: svc(43), reschedule: svc(44) };
  const conversations = { addSystemNote: jest.fn().mockResolvedValue(900) };
  let actions: WorkflowPeopleActions;

  const run = (
    action: WorkflowVendixActionName,
    map: Record<string, unknown>,
  ) => {
    const ctx: WorkflowActionContext = {
      instance: instanceRow as unknown as WorkflowInstanceRow,
      map,
      actingUserId: 9,
      permissions: PERMISSIONS,
      asPublisher: (fn) =>
        RequestContextService.runIsolated(
          {
            store_id: 1,
            organization_id: 5,
            user_id: 9,
            is_super_admin: false,
            is_owner: false,
            permissions: PERMISSIONS,
          },
          fn,
        ),
    };
    return actions.handlers[action]!(ctx);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    seen = [];
    instanceRow = {
      id: 3,
      store_id: 1,
      organization_id: 5,
      subject_type: null,
      subject_id: null,
    };
    prisma.crm_customer_tags.findMany.mockResolvedValue([{ tag_id: 4 }]);
    assignment.resolveUserIds.mockResolvedValue([]);
    actions = new WorkflowPeopleActions(
      prisma as never,
      assignment as never,
      customers as never,
      customerCrm as never,
      suppliers as never,
      employees as never,
      crmTasks as never,
      reservations as never,
      conversations as never,
    );
  });

  it('registers exactly the people actions of the registry', () => {
    expect(Object.keys(actions.handlers).sort()).toEqual(
      [
        'vendix.booking.cancel',
        'vendix.booking.confirm',
        'vendix.booking.create',
        'vendix.booking.reschedule',
        'vendix.crm_task.create',
        'vendix.customer.add_tag',
        'vendix.customer.create',
        'vendix.customer.update',
        'vendix.employee.create',
        'vendix.employee.update',
        'vendix.supplier.create',
        'vendix.supplier.update',
      ].sort(),
    );
  });

  describe('clientes', () => {
    it('crea por CustomersService como el publicador y devuelve el id', async () => {
      const result = await run('vendix.customer.create', {
        first_name: 'Ana',
        last_name: 'Ruiz',
        email: 'ana@example.com',
        phone: '3001234567',
      });
      expect(customers.create).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          first_name: 'Ana',
          last_name: 'Ruiz',
          email: 'ana@example.com',
          phone: '3001234567',
        }),
      );
      expect(seen[0]).toMatchObject({ user_id: 9, store_id: 1, permissions: PERMISSIONS });
      expect(result).toEqual({ record_id: 11 });
    });

    it('rechaza una entrada faltante o inválida sin llamar al servicio', async () => {
      await expect(
        run('vendix.customer.create', { first_name: 'Ana', email: 'a@b.co' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(
        run('vendix.customer.create', {
          first_name: 'Ana',
          last_name: 'Ruiz',
          email: 'no-es-correo',
        }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(customers.create).not.toHaveBeenCalled();
    });

    it('actualiza solo los campos recibidos', async () => {
      const result = await run('vendix.customer.update', {
        customer_id: '8',
        phone: '3105550000',
      });
      const [storeId, id, dto] = customers.update.mock.calls[0];
      expect(storeId).toBe(1);
      expect(id).toBe(8);
      expect(dto.phone).toBe('3105550000');
      expect(dto.first_name).toBeUndefined();
      expect(result).toEqual({ record_id: 8 });
      await expect(run('vendix.customer.update', { phone: '1' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(customers.update).toHaveBeenCalledTimes(1);
    });

    it('add_tag suma la etiqueta a las actuales sin duplicar', async () => {
      await run('vendix.customer.add_tag', { customer_id: 8, tag_id: 6 });
      expect(customerCrm.setTags).toHaveBeenCalledWith(8, [4, 6]);
      expect(seen[0]).toMatchObject({ user_id: 9, store_id: 1 });
      customerCrm.setTags.mockClear();
      const result = await run('vendix.customer.add_tag', { customer_id: 8, tag_id: 4 });
      expect(customerCrm.setTags).toHaveBeenCalledWith(8, [4]);
      expect(result).toEqual({ record_id: 8 });
    });

    it('add_tag sin etiqueta falla sin llamar al servicio', async () => {
      await expect(
        run('vendix.customer.add_tag', { customer_id: 8 }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(customerCrm.setTags).not.toHaveBeenCalled();
    });

    it('add_tag propaga el rechazo de una etiqueta de otra tienda', async () => {
      customerCrm.setTags.mockRejectedValueOnce(new Error('CRM_TAG_001'));
      await expect(
        run('vendix.customer.add_tag', { customer_id: 8, tag_id: 99 }),
      ).rejects.toThrow('CRM_TAG_001');
    });
  });

  describe('proveedores', () => {
    it('crea con código generado y devuelve el id', async () => {
      const result = await run('vendix.supplier.create', {
        name: 'Distribuidora Sol',
        email: 'ventas@sol.co',
      });
      const dto = suppliers.create.mock.calls[0][0];
      expect(dto).toMatchObject({ name: 'Distribuidora Sol', email: 'ventas@sol.co' });
      expect(dto.code).toMatch(/^FLU-/);
      expect(seen[0]).toMatchObject({ user_id: 9, store_id: 1 });
      expect(result).toEqual({ record_id: 21 });
    });

    it('sin nombre falla sin llamar al servicio', async () => {
      await expect(run('vendix.supplier.create', { name: '  ' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(suppliers.create).not.toHaveBeenCalled();
    });

    it('actualiza por id', async () => {
      const result = await run('vendix.supplier.update', {
        supplier_id: 5,
        phone: '6015550000',
      });
      expect(suppliers.update).toHaveBeenCalledWith(
        5,
        expect.objectContaining({ phone: '6015550000' }),
      );
      expect(result).toEqual({ record_id: 5 });
      await expect(run('vendix.supplier.update', { name: 'x' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(suppliers.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('empleados', () => {
    const EMP = {
      first_name: 'Luis',
      last_name: 'Gómez',
      document_type: 'CC',
      document_number: '1020304050',
      hire_date: '2026-11-01',
      base_salary: '1750905',
      position: 'Cajero',
    };

    it('crea con contrato indefinido y devuelve el id', async () => {
      const result = await run('vendix.employee.create', EMP);
      expect(employees.create).toHaveBeenCalledWith(
        expect.objectContaining({
          first_name: 'Luis',
          document_number: '1020304050',
          hire_date: '2026-11-01',
          base_salary: 1750905,
          contract_type: 'indefinite',
          position: 'Cajero',
        }),
      );
      expect(seen[0]).toMatchObject({ user_id: 9, store_id: 1 });
      expect(result).toEqual({ record_id: 31 });
    });

    it('rechaza fecha inválida o dato faltante sin llamar al servicio', async () => {
      await expect(
        run('vendix.employee.create', { ...EMP, hire_date: '01/11/2026' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(
        run('vendix.employee.create', { ...EMP, base_salary: '' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(employees.create).not.toHaveBeenCalled();
    });

    it('actualiza el cargo y el salario', async () => {
      const result = await run('vendix.employee.update', {
        employee_id: 2,
        position: 'Gerente',
        base_salary: '2500000',
      });
      expect(employees.update).toHaveBeenCalledWith(2, {
        position: 'Gerente',
        base_salary: 2500000,
      });
      expect(result).toEqual({ record_id: 2 });
      await expect(
        run('vendix.employee.update', { position: 'x' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(employees.update).toHaveBeenCalledTimes(1);
    });
  });

  describe('reservas', () => {
    it('confirma por ReservationsService', async () => {
      const result = await run('vendix.booking.confirm', { booking_id: '15' });
      expect(reservations.confirm).toHaveBeenCalledWith(15);
      expect(seen[0]).toMatchObject({ user_id: 9, store_id: 1 });
      expect(result).toEqual({ record_id: 15 });
    });

    it('sin id falla sin llamar al servicio', async () => {
      await expect(run('vendix.booking.confirm', {})).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(reservations.confirm).not.toHaveBeenCalled();
    });

    it('QUI-1225: crea la reserva por ReservationsService como quien publicó', async () => {
      const result = await run('vendix.booking.create', {
        product_id: '8',
        date: '2026-12-20',
        start_time: '09:30',
        end_time: '10:30',
        customer_id: '12',
        provider_id: '3',
      });
      expect(result).toEqual({
        record_id: 42,
        // QUI-1547: what the AI of a chat confirms.
        receipt: { kind: 'booking', number: null, date: '2026-12-20', start_time: '09:30' },
      });
      expect(reservations.create).toHaveBeenCalledTimes(1);
      expect({ ...reservations.create.mock.calls[0][0] }).toEqual({
        product_id: 8,
        date: '2026-12-20',
        start_time: '09:30',
        end_time: '10:30',
        customer_id: 12,
        provider_id: 3,
        notes: expect.stringContaining('Agendada por el flujo'),
      });
      expect(seen[0]).toMatchObject({ user_id: 9, store_id: 1 });
    });

    it('QUI-1533: agendada dentro de un chat, la reserva y su orden vienen de WhatsApp', async () => {
      prisma.workflow_instance_events.findFirst.mockResolvedValueOnce({ payload: { conversation_id: 31 } });
      await run('vendix.booking.create', { product_id: '8', date: '2026-12-20', start_time: '09:30', end_time: '10:30' });
      expect(reservations.create.mock.calls[0][0]).toMatchObject({ channel: 'whatsapp' });
    });

    it('QUI-1547 (revisión r5 m3): la reserva creada en un chat queda marcada en él', async () => {
      const inChat = { payload: { conversation_id: 31 } };
      const map = { product_id: '8', date: '2026-12-20', start_time: '09:30', end_time: '10:30' };
      prisma.crm_messages = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.workflow_instance_events.findFirst.mockResolvedValueOnce(inChat).mockResolvedValueOnce(inChat);
      await expect(run('vendix.booking.create', map)).resolves.toMatchObject({ record_id: 42, noted: true });
      expect(conversations.addSystemNote).toHaveBeenCalledWith(31, expect.stringContaining('#42'), {
        business_ref_type: 'booking',
        business_ref_id: 42,
      });
      // The note never undoes the booking.
      conversations.addSystemNote.mockRejectedValueOnce(new Error('x'));
      prisma.workflow_instance_events.findFirst.mockResolvedValueOnce(inChat).mockResolvedValueOnce(inChat);
      const unnoted = await run('vendix.booking.create', map);
      expect(unnoted.record_id).toBe(42);
      expect(unnoted.noted).toBeUndefined();
    });

    describe('QUI-1547: la misma reserva repetida en el chat (revisión r3)', () => {
      const map = { product_id: '8', date: '2026-12-20', start_time: '09:30', end_time: '10:30', provider_id: '3' };
      const existing = (...rows: Array<Record<string, unknown>>) => {
        prisma.workflow_instance_events.findFirst
          .mockResolvedValueOnce({ payload: { conversation_id: 31 } })
          .mockResolvedValueOnce({ payload: { conversation_id: 31 } });
        prisma.crm_messages = { findMany: jest.fn().mockResolvedValue([{ business_ref_id: 50 }]) };
        prisma.bookings = {
          findMany: jest.fn().mockResolvedValue(
            rows.map((over) => ({
              id: 50,
              booking_number: 'BKG-50',
              product_id: 8,
              provider_id: 3,
              product_variant_id: null,
              date: new Date('2026-12-20'),
              start_time: '09:30',
              created_at: new Date(),
              ...over,
            })),
          ),
        };
      };

      it('devuelve la que ya existe y no crea otra', async () => {
        existing({});
        await expect(run('vendix.booking.create', map)).resolves.toMatchObject({
          record_id: 50,
          noted: true,
          receipt: { kind: 'booking', number: 'BKG-50', already_created: true },
        });
        expect(prisma.bookings.findMany.mock.calls[0][0].where).toMatchObject({
          store_id: 1,
          id: { in: [50] },
          status: { notIn: ['cancelled', 'no_show', 'completed'] },
        });
        expect(reservations.create).not.toHaveBeenCalled();
      });

      // Revisión r6 (M2): las horas no se cruzan, así que la agenda no lo evita.
      it.each([
        ['otra hora que no se cruza', { start_time: '15:00' }],
        ['otro día', { date: new Date('2026-12-22') }],
        ['otra variante', { product_variant_id: 4 }],
        ['otro servicio recién agendado (r21 m10)', { product_id: 99 }],
      ])('mover la cita (%s) no crea una segunda reserva: decide una persona', async (_name, over) => {
        existing(over);
        const moved = run('vendix.booking.create', map);
        await expect(moved).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
        await expect(moved).rejects.toThrow('BKG-50');
        expect(reservations.create).not.toHaveBeenCalled();
      });

      it('con otro profesional (incluso cuando la reserva no tenía) decide una persona', async () => {
        existing({ provider_id: 4 });
        await expect(run('vendix.booking.create', map)).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
        existing({ provider_id: null });
        await expect(run('vendix.booking.create', map)).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
        expect(reservations.create).not.toHaveBeenCalled();
      });

      it('rechaza un servicio inactivo en chat de WhatsApp (r21 m10)', async () => {
        existing();
        prisma.products = { findFirst: jest.fn().mockResolvedValue(null) };
        await expect(run('vendix.booking.create', map)).rejects.toBeInstanceOf(WorkflowActionInputError);
        expect(reservations.create).not.toHaveBeenCalled();
        delete prisma.products;
      });

      it('sin una reserva viva de ese servicio sí se reserva', async () => {
        existing();
        await expect(run('vendix.booking.create', map)).resolves.toMatchObject({ record_id: 42 });
      });
    });

    it('QUI-1225: una hora mal escrita o una fecha vacía fallan sin llamar al servicio', async () => {
      const base = { product_id: '8', date: '2026-12-20', start_time: '09:30', end_time: '10:30' };
      for (const map of [
        { ...base, start_time: '9:30' },
        { ...base, end_time: '25:00' },
        { ...base, date: '' },
        { ...base, product_id: '' },
      ]) {
        await expect(run('vendix.booking.create', map)).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
      }
      expect(reservations.create).not.toHaveBeenCalled();
    });
    it('QUI-1225: cancela como el personal con la decisión del anticipo', async () => {
      const result = await run('vendix.booking.cancel', {
        booking_id: '15',
        leftover_action: 'refund',
        refund_method: 'cash',
      });
      expect(result).toEqual({ record_id: 15 });
      expect(reservations.cancel).toHaveBeenCalledTimes(1);
      const [id, dto, actor] = reservations.cancel.mock.calls[0];
      expect(id).toBe(15);
      expect({ ...dto }).toEqual({ leftover_action: 'refund', refund_method: 'cash' });
      expect(actor).toBe('staff');
      expect(seen[0]).toMatchObject({ user_id: 9, store_id: 1 });
    });

    it('QUI-1225: cancelar sin decisión de anticipo manda un DTO vacío; valores inválidos fallan', async () => {
      await run('vendix.booking.cancel', { booking_id: '15' });
      expect({ ...reservations.cancel.mock.calls[0][1] }).toEqual({});
      for (const map of [
        { booking_id: '15', leftover_action: 'keep' },
        { booking_id: '15', refund_method: 'cheque' },
        { booking_id: '' },
      ]) {
        await expect(run('vendix.booking.cancel', map)).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
      }
      expect(reservations.cancel).toHaveBeenCalledTimes(1);
    });

    it('QUI-1225: el error de dominio al cancelar se propaga', async () => {
      reservations.cancel.mockRejectedValueOnce(new Error('Falta decidir el anticipo'));
      await expect(run('vendix.booking.cancel', { booking_id: '15' })).rejects.toThrow(
        'Falta decidir el anticipo',
      );
    });

    it('QUI-1225: reprograma por ReservationsService como quien publicó', async () => {
      reservations.reschedule.mockImplementationOnce(async () => {
        record();
        return { id: 15, date: new Date('2026-12-22T00:00:00.000Z'), start_time: '10:00' };
      });
      const result = await run('vendix.booking.reschedule', {
        booking_id: '15',
        date: '2026-12-22',
        start_time: '10:00',
        end_time: '11:00',
        provider_id: '3',
      });
      expect(result).toEqual({ record_id: 15, data: { rescheduled: true } });
      const [id, dto] = reservations.reschedule.mock.calls[0];
      expect(id).toBe(15);
      expect({ ...dto }).toEqual({
        date: '2026-12-22',
        start_time: '10:00',
        end_time: '11:00',
        provider_id: 3,
      });
      expect(seen[0]).toMatchObject({ user_id: 9, store_id: 1 });
    });

    it('review r3 H2: misma fecha y hora con aprobación obligatoria informa la solicitud, no «movida»', async () => {
      // Same slot the booking already has; the service only files a request.
      prisma.booking_reschedule_requests.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 70 });
      reservations.reschedule.mockResolvedValueOnce({
        id: 15,
        date: new Date('2026-12-22T00:00:00.000Z'),
        start_time: '10:00',
      });
      const result = await run('vendix.booking.reschedule', {
        booking_id: '15',
        date: '2026-12-22',
        start_time: '10:00',
        end_time: '11:00',
      });
      expect(result.data).toMatchObject({ rescheduled: false, pending_approval: true });
      expect(prisma.booking_reschedule_requests.findFirst).toHaveBeenCalledWith({
        where: { booking_id: 15, status: 'pending' },
        select: { id: true },
      });
    });

    it('review r3 H2: una solicitud pendiente previa no vuelve «pendiente» un cambio directo', async () => {
      prisma.booking_reschedule_requests.findFirst.mockResolvedValueOnce({ id: 69 });
      const result = await run('vendix.booking.reschedule', {
        booking_id: '15',
        date: '2026-12-22',
        start_time: '10:00',
        end_time: '11:00',
      });
      expect(result).toEqual({ record_id: 15, data: { rescheduled: true } });
      expect(prisma.booking_reschedule_requests.findFirst).toHaveBeenCalledTimes(1);
    });

    it('review r2 H5: si la tienda exige aprobación, informa la solicitud pendiente en vez de «movida»', async () => {
      // The service files a request and returns the booking unchanged.
      prisma.booking_reschedule_requests.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: 71 });
      reservations.reschedule.mockResolvedValueOnce({
        id: 15,
        date: new Date('2026-12-20T00:00:00.000Z'),
        start_time: '08:00',
      });
      const result = await run('vendix.booking.reschedule', {
        booking_id: '15',
        date: '2026-12-22',
        start_time: '10:00',
        end_time: '11:00',
      });
      expect(result).toEqual({
        record_id: 15,
        data: {
          rescheduled: false,
          pending_approval: true,
          message:
            'La tienda exige aprobar los cambios de horario: quedó una solicitud de reprogramación pendiente y la reserva no se movió.',
        },
      });
    });

    it('QUI-1225: reprogramar con hora mal escrita o sin fecha falla sin llamar al servicio; el dominio decide el resto', async () => {
      const base = { booking_id: '15', date: '2026-12-22', start_time: '10:00', end_time: '11:00' };
      for (const map of [
        { ...base, start_time: '9:00' },
        { ...base, end_time: '24:00' },
        { ...base, date: '' },
        { ...base, booking_id: '' },
      ]) {
        await expect(run('vendix.booking.reschedule', map)).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
      }
      expect(reservations.reschedule).not.toHaveBeenCalled();
      reservations.reschedule.mockRejectedValueOnce(new Error('No se puede mover a un día pasado'));
      await expect(run('vendix.booking.reschedule', base)).rejects.toThrow('día pasado');
    });
  });

  describe('Tarea CRM', () => {
    it('crea por CrmTasksService con vencimiento relativo y sin asignar a otro', async () => {
      const before = Date.now();
      const result = await run('vendix.crm_task.create', {
        title: 'Llamar',
        description: 'Ref',
        due_in_days: '3',
      });
      expect(crmTasks.create).toHaveBeenCalledTimes(1);
      const dto = crmTasks.create.mock.calls[0][0];
      expect(dto).toMatchObject({ title: 'Llamar', description: 'Ref' });
      expect(dto.assigned_user_id).toBeUndefined();
      const due = new Date(dto.due_at).getTime();
      expect(due).toBeGreaterThanOrEqual(before + 3 * 86_400_000);
      expect(due).toBeLessThanOrEqual(Date.now() + 3 * 86_400_000);
      expect(seen[0]).toMatchObject({ user_id: 9, permissions: PERMISSIONS });
      expect(assignment.resolveUserIds).not.toHaveBeenCalled();
      expect(result).toEqual({ record_id: 77 });
    });

    it('asigna al primer usuario que resuelve el responsable', async () => {
      assignment.resolveUserIds.mockResolvedValue([2, 3]);
      const def = { kind: 'user', user_id: 2 };
      await run('vendix.crm_task.create', { title: 'T', assignee: def });
      expect(assignment.resolveUserIds).toHaveBeenCalledWith(
        prisma,
        { title: '', message: '', def },
        instanceRow,
      );
      expect(crmTasks.create.mock.calls[0][0].assigned_user_id).toBe(2);
    });

    it('título vacío o vencimiento fuera de rango fallan sin llamar al servicio', async () => {
      for (const map of [
        { title: '' },
        { title: '   ' },
        { title: 'x', due_in_days: '999' },
        { title: 'x', due_in_days: 'tres' },
      ]) {
        await expect(run('vendix.crm_task.create', map)).rejects.toThrow();
      }
      expect(crmTasks.create).not.toHaveBeenCalled();
    });

    it('sobre una solicitud de un cliente enlaza al cliente', async () => {
      instanceRow.subject_type = 'customer';
      instanceRow.subject_id = 55;
      await run('vendix.crm_task.create', { title: 'T' });
      expect(crmTasks.create.mock.calls[0][0].customer_id).toBe(55);
    });
  });
});
