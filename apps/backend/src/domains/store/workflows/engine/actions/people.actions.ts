import { Injectable, Logger, Optional } from '@nestjs/common';
import { WorkflowAssigneeDef } from '@common/workflows/contract';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { CustomersService } from '../../../customers/customers.service';
import { CreateCustomerDto } from '../../../customers/dto/create-customer.dto';
import { UpdateCustomerDto } from '../../../customers/dto/update-customer.dto';
import { CustomerCrmService } from '../../../customers/crm/profile/customer-crm.service';
import { CrmConversationsService } from '../../../customers/crm/conversations/crm-conversations.service';
import { CrmTasksService } from '../../../customers/crm/tasks/crm-tasks.service';
import { CreateCrmTaskDto } from '../../../customers/crm/tasks/dto/crm-tasks.dto';
import { SuppliersService } from '../../../inventory/suppliers/suppliers.service';
import { CreateInventorySupplierDto } from '../../../inventory/suppliers/dto/create-supplier.dto';
import { UpdateSupplierDto } from '../../../inventory/suppliers/dto/update-supplier.dto';
import { EmployeesService } from '../../../payroll/employees/employees.service';
import { CreateEmployeeDto } from '../../../payroll/employees/dto/create-employee.dto';
import { UpdateEmployeeDto } from '../../../payroll/employees/dto/update-employee.dto';
import { ReservationsService } from '../../../reservations/reservations.service';
import { CreateBookingDto } from '../../../reservations/dto/create-booking.dto';
import { CancelBookingDto } from '../../../reservations/dto/cancel-booking.dto';
import { RescheduleBookingDto } from '../../../reservations/dto/reschedule-booking.dto';
import { conversationOfInstance, startedFromWhatsappChat } from '../../inbound/workflow-whatsapp-conversation';
import { WorkflowAssignmentService } from '../workflow-assignment.service';
import { REPEATED_WITHIN_MS } from './chat-sale.util';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  WorkflowNeedsPersonError,
  actionInputs,
  must,
  returnedId,
  validated,
} from './workflow-action.types';

const DAY_MS = 86_400_000;
const MAX_DUE_IN_DAYS = 365;
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Drops the inputs the flow left empty so a partial update never blanks a field. */
function defined<T extends object>(data: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(data).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

/** Supplier code the UI form would ask for; generated because the registry has none. */
function supplierCode(): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const salt = Math.random().toString(36).slice(2, 5).toUpperCase();
  return `FLU-${stamp}${salt}`;
}

/** Vendix actions of the registry (P1.2): clientes, proveedores, empleados, etiquetas, tareas CRM y reservas. */
@Injectable()
export class WorkflowPeopleActions implements WorkflowActionGroup {
  private readonly logger = new Logger(WorkflowPeopleActions.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly assignment: WorkflowAssignmentService,
    private readonly customers: CustomersService,
    private readonly customerCrm: CustomerCrmService,
    private readonly suppliers: SuppliersService,
    private readonly employees: EmployeesService,
    private readonly crmTasks: CrmTasksService,
    private readonly reservations: ReservationsService,
    // QUI-1547: note of the booking made in the chat.
    @Optional() private readonly conversations?: CrmConversationsService,
  ) {}

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.customer.create': (ctx) => this.createCustomer(ctx),
    'vendix.customer.update': (ctx) => this.updateCustomer(ctx),
    'vendix.customer.add_tag': (ctx) => this.addCustomerTag(ctx),
    'vendix.supplier.create': (ctx) => this.createSupplier(ctx),
    'vendix.supplier.update': (ctx) => this.updateSupplier(ctx),
    'vendix.employee.create': (ctx) => this.createEmployee(ctx),
    'vendix.employee.update': (ctx) => this.updateEmployee(ctx),
    'vendix.crm_task.create': (ctx) => this.createCrmTask(ctx),
    'vendix.booking.confirm': (ctx) => this.confirmBooking(ctx),
    'vendix.booking.create': (ctx) => this.createBooking(ctx),
    'vendix.booking.cancel': (ctx) => this.cancelBooking(ctx),
    'vendix.booking.reschedule': (ctx) => this.rescheduleBooking(ctx),
  };

  private async createCustomer(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.customer.create', ctx.map);
    const dto = validated(
      CreateCustomerDto,
      defined({
        first_name: i.text('first_name'),
        last_name: i.text('last_name'),
        email: i.text('email'),
        phone: i.text('phone'),
        document_type: i.text('document_type'),
        document_number: i.text('document_number'),
      }),
    );
    const created = await ctx.asPublisher(() =>
      this.customers.create(ctx.instance.store_id, dto),
    );
    return { record_id: returnedId(created, 'Customer service') };
  }

  private async updateCustomer(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.customer.update', ctx.map);
    const customerId = must(i.id('customer_id'), 'customer_id');
    const dto = validated(
      UpdateCustomerDto,
      defined({
        first_name: i.text('first_name'),
        last_name: i.text('last_name'),
        phone: i.text('phone'),
      }),
    );
    await ctx.asPublisher(() =>
      this.customers.update(ctx.instance.store_id, customerId, dto),
    );
    return { record_id: customerId };
  }

  /** `setTags` replaces the set, so the new tag is added to the current ones. */
  private async addCustomerTag(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.customer.add_tag', ctx.map);
    const customerId = must(i.id('customer_id'), 'customer_id');
    const tagId = must(i.id('tag_id'), 'tag_id');
    await ctx.asPublisher(async () => {
      const current = await this.prisma.crm_customer_tags.findMany({
        where: { customer_id: customerId },
        select: { tag_id: true },
      });
      const tagIds = new Set<number>(current.map((row) => Number(row.tag_id)));
      tagIds.add(tagId);
      return this.customerCrm.setTags(customerId, [...tagIds]);
    });
    return { record_id: customerId };
  }

  private async createSupplier(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.supplier.create', ctx.map);
    const dto = validated(
      CreateInventorySupplierDto,
      defined({
        name: must(i.text('name', 255), 'name'),
        code: supplierCode(),
        tax_id: i.text('tax_id'),
        email: i.text('email'),
        phone: i.text('phone'),
        contact_person: i.text('contact_person'),
      }),
    );
    const created = await ctx.asPublisher(() => this.suppliers.create(dto));
    return { record_id: returnedId(created, 'Supplier service') };
  }

  private async updateSupplier(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.supplier.update', ctx.map);
    const supplierId = must(i.id('supplier_id'), 'supplier_id');
    const dto = validated(
      UpdateSupplierDto,
      defined({
        name: i.text('name', 255),
        email: i.text('email'),
        phone: i.text('phone'),
        contact_person: i.text('contact_person'),
      }),
    );
    await ctx.asPublisher(() => this.suppliers.update(supplierId, dto));
    return { record_id: supplierId };
  }

  private async createEmployee(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.employee.create', ctx.map);
    const dto = validated(
      CreateEmployeeDto,
      defined({
        first_name: i.text('first_name', 100),
        last_name: i.text('last_name', 100),
        document_type: i.text('document_type', 20),
        document_number: i.text('document_number', 50),
        hire_date: i.date('hire_date'),
        base_salary: i.money('base_salary'),
        position: i.text('position', 100),
        email: i.text('email'),
        contract_type: 'indefinite',
      }),
    );
    const created = await ctx.asPublisher(() => this.employees.create(dto));
    return { record_id: returnedId(created, 'Employee service') };
  }

  private async updateEmployee(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.employee.update', ctx.map);
    const employeeId = must(i.id('employee_id'), 'employee_id');
    const dto = validated(
      UpdateEmployeeDto,
      defined({
        position: i.text('position', 100),
        base_salary: i.money('base_salary'),
        email: i.text('email'),
        phone: i.text('phone'),
      }),
    );
    await ctx.asPublisher(() => this.employees.update(employeeId, dto));
    return { record_id: employeeId };
  }

  /**
   * QUI-1225 (F1): books a service through the agenda's service (it checks
   * availability and applies its own rules). `record_id` is the booking.
   */
  private async createBooking(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.booking.create', ctx.map);
    const startTime = must(i.text('start_time', 5), 'start_time');
    const endTime = must(i.text('end_time', 5), 'end_time');
    for (const [key, value] of [['start_time', startTime], ['end_time', endTime]] as const) {
      if (!HH_MM.test(value)) {
        throw new WorkflowActionInputError(`"${key}" must be a time HH:mm (got "${value}")`);
      }
    }
    const customerId = i.id('customer_id');
    const providerId = i.id('provider_id');
    const variantId = i.id('product_variant_id');
    const notes = i.text('notes', 500);
    // QUI-1533: the booking, and the order it creates, say they came from WhatsApp.
    const fromWhatsapp = await startedFromWhatsappChat(
      this.prisma.withoutScope() as never,
      ctx.instance.store_id,
      ctx.instance,
    );
    const dto = validated(CreateBookingDto, {
      ...(fromWhatsapp && { channel: 'whatsapp' }),
      product_id: must(i.id('product_id'), 'product_id'),
      date: must(i.date('date'), 'date'),
      start_time: startTime,
      end_time: endTime,
      ...(customerId !== undefined && { customer_id: customerId }),
      ...(providerId !== undefined && { provider_id: providerId }),
      ...(variantId !== undefined && { product_variant_id: variantId }),
      notes: notes ?? `Agendada por el flujo ${ctx.instance.reference}`,
    });
    const conversationId = fromWhatsapp
      ? await conversationOfInstance(this.prisma.withoutScope() as never, ctx.instance.store_id, ctx.instance.id)
      : null;
    if (conversationId) {
      if (this.prisma.products?.findFirst) {
        const activeService = await ctx.asPublisher(() =>
          this.prisma.products.findFirst({
            where: { id: dto.product_id, store_id: ctx.instance.store_id, state: 'active' },
            select: { id: true },
          }),
        );
        if (!activeService) {
          throw new WorkflowActionInputError(
            `El servicio #${dto.product_id} no está activo en el catálogo de esta tienda.`,
          );
        }
      }
      const repeated = await ctx.asPublisher(() => this.repeatedBooking(ctx, conversationId, dto));
      if (repeated) return repeated;
    }
    const created = await ctx.asPublisher(() => this.reservations.create(dto));
    const recordId = returnedId(created, 'Booking service');
    const booking = created as { booking_number?: unknown } | null;
    // Review r5 (m3): also when a person approved it, so the AI knows it exists.
    const noted = conversationId
      ? await ctx.asPublisher(() => this.noteBooking(conversationId, recordId, booking?.booking_number))
      : false;
    return {
      record_id: recordId,
      // QUI-1547: what the AI of a chat confirms to the customer.
      receipt: {
        kind: 'booking',
        number: booking?.booking_number ?? null,
        date: dto.date,
        start_time: startTime,
      },
      ...(noted && { noted }),
    };
  }

  /** Best effort: the booking already exists, a note never undoes it. */
  private async noteBooking(conversationId: number, bookingId: number, number: unknown): Promise<boolean> {
    if (!this.conversations) return false;
    try {
      const body = `Se creó la reserva ${typeof number === 'string' && number ? number : `#${bookingId}`} con lo acordado en este chat.`;
      const ref = { business_ref_type: 'booking' as const, business_ref_id: bookingId };
      return (await this.conversations.addSystemNote(conversationId, body, ref)) !== null;
    } catch (e) {
      this.logger.warn(`Note of booking ${bookingId} failed: ${(e as Error)?.message}`);
      return false;
    }
  }

  /**
   * QUI-1547 · A booking of this service that the chat already has. The same day
   * and time is that one: a customer that answers «sí, gracias» must not get a
   * second. Another day, time, option or professional changes it (review r6 M2):
   * each booking charges its own order, so nothing is created and a person, or
   * the tool that reschedules, moves the one that is alive.
   */
  private async repeatedBooking(ctx: WorkflowActionContext, conversationId: number, dto: CreateBookingDto): Promise<WorkflowActionResult | null> {
    const storeId = ctx.instance.store_id;
    const marks = (await this.prisma.crm_messages.findMany({
      where: {
        store_id: storeId,
        conversation_id: conversationId,
        business_ref_type: 'booking',
        business_ref_id: { not: null },
      },
      orderBy: { id: 'desc' },
      select: { business_ref_id: true },
      take: 20,
    })) as Array<{ business_ref_id: number | null }>;
    if (!marks.length) return null;
    const alive = (await this.prisma.bookings.findMany({
      where: {
        store_id: storeId,
        id: { in: marks.map((mark) => Number(mark.business_ref_id)) },
        // One day of slack: «today» of the store may still be yesterday in UTC.
        date: { gte: new Date(new Date(Date.now() - DAY_MS).toISOString().slice(0, 10)) },
        status: { notIn: ['cancelled', 'no_show', 'completed'] },
      },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        booking_number: true,
        product_id: true,
        provider_id: true,
        product_variant_id: true,
        date: true,
        start_time: true,
        created_at: true,
      },
    })) as Array<{
      id: number;
      booking_number: string;
      product_id?: number;
      provider_id: number | null;
      product_variant_id: number | null;
      date: Date;
      start_time: string;
      created_at?: Date | null;
    }>;
    if (!alive.length) return null;
    const dayOf = (date: Date) => date.toISOString().slice(0, 10);
    const sameProduct = (booking: { product_id?: number }) =>
      booking.product_id === undefined || booking.product_id === dto.product_id;
    const same = alive.find(
      (booking) =>
        sameProduct(booking) &&
        dayOf(booking.date) === dayOf(new Date(dto.date)) &&
        booking.start_time === dto.start_time &&
        booking.product_variant_id === (dto.product_variant_id ?? null),
    );
    if (!same) {
      const live =
        alive.find((booking) => sameProduct(booking)) ??
        alive.find(
          (booking) =>
            booking.created_at && Date.now() - new Date(booking.created_at).getTime() <= REPEATED_WITHIN_MS,
        );
      if (!live) return null;
      const otherService = live.product_id !== undefined && live.product_id !== dto.product_id;
      throw new WorkflowNeedsPersonError(
        otherService
          ? `en este chat ya existe la reserva reciente ${live.booking_number} para el ${dayOf(live.date)} a las ${live.start_time}, ` +
              `y ahora pide otro servicio. No se creó otra: una persona de la tienda debe confirmar si la reemplaza o si es aparte.`
          : `en este chat ya existe la reserva ${live.booking_number} de ese servicio para el ${dayOf(live.date)} a las ${live.start_time}, ` +
              `y ahora pide el ${dayOf(new Date(dto.date))} a las ${dto.start_time}. No se creó otra: una persona de la tienda debe mover la que ya existe o confirmar que es aparte.`,
      );
    }
    if (dto.provider_id !== undefined && same.provider_id !== dto.provider_id) {
      throw new WorkflowNeedsPersonError(
        `en este chat ya existe la reserva ${same.booking_number} para ese servicio y esa hora, con otra persona que atiende. ` +
          'Una persona de la tienda debe revisar si es otra o si se corrige la que ya existe.',
      );
    }
    return {
      record_id: same.id,
      receipt: {
        kind: 'booking',
        number: same.booking_number,
        date: dto.date,
        start_time: dto.start_time,
        already_created: true,
        message: 'Ya existía: no se creó otra. Si el cliente quiere una más a la misma hora, pasa el chat a una persona.',
      },
      noted: true,
    };
  }

  private async confirmBooking(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.booking.confirm', ctx.map);
    const bookingId = must(i.id('booking_id'), 'booking_id');
    await ctx.asPublisher(() => this.reservations.confirm(bookingId));
    return { record_id: bookingId };
  }

  /** The service settles any deposit and decides whether a leftover action is needed. */
  private async cancelBooking(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.booking.cancel', ctx.map);
    const bookingId = must(i.id('booking_id'), 'booking_id');
    const dto = validated(
      CancelBookingDto,
      defined({
        leftover_action: i.enum('leftover_action'),
        refund_method: i.enum('refund_method'),
      }),
    );
    await ctx.asPublisher(() =>
      this.reservations.cancel(bookingId, dto, 'staff'),
    );
    return { record_id: bookingId };
  }

  /**
   * Availability, status and past-day rules stay in the reservations service.
   * When the store disabled direct rescheduling, the service only files a
   * reschedule request and returns the booking unchanged: the result says so
   * (`data.rescheduled: false`) instead of reading as moved. The request is
   * detected, not guessed from the returned time (which matches when the
   * same slot is asked, review r3 H2): that path refuses a second pending
   * request, so a pending one that did not exist before was filed by this
   * call; the direct path never files one.
   */
  private async rescheduleBooking(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const i = actionInputs('vendix.booking.reschedule', ctx.map);
    const bookingId = must(i.id('booking_id'), 'booking_id');
    const providerId = i.id('provider_id');
    const dto = validated(RescheduleBookingDto, {
      date: must(i.date('date'), 'date'),
      start_time: must(i.text('start_time'), 'start_time'),
      end_time: must(i.text('end_time'), 'end_time'),
      ...(providerId !== undefined && { provider_id: providerId }),
    });
    const filed = await ctx.asPublisher(async () => {
      const pendingBefore = await this.pendingRescheduleRequest(bookingId);
      await this.reservations.reschedule(bookingId, dto);
      return !pendingBefore && (await this.pendingRescheduleRequest(bookingId));
    });
    const moved = !filed;
    return {
      record_id: bookingId,
      data: moved
        ? { rescheduled: true }
        : {
            rescheduled: false,
            pending_approval: true,
            message:
              'La tienda exige aprobar los cambios de horario: quedó una solicitud de reprogramación pendiente y la reserva no se movió.',
          },
    };
  }

  /** Whether the booking has a reschedule request awaiting approval. */
  private async pendingRescheduleRequest(bookingId: number): Promise<boolean> {
    const row = await this.prisma.booking_reschedule_requests.findFirst({
      where: { booking_id: bookingId, status: 'pending' },
      select: { id: true },
    });
    return row !== null;
  }

  private async createCrmTask(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const { instance, map } = ctx;
    const i = actionInputs('vendix.crm_task.create', map);
    const title = must(i.text('title', 200), 'title');
    const description = i.text('description', 5000);
    const dueInDays = i.int('due_in_days');
    if (dueInDays !== undefined && dueInDays > MAX_DUE_IN_DAYS) {
      throw new WorkflowActionInputError(
        `"due_in_days" must be an integer between 0 and ${MAX_DUE_IN_DAYS} (got "${dueInDays}")`,
      );
    }
    let assignee: number | undefined;
    const def = map.assignee as WorkflowAssigneeDef | undefined;
    if (def && typeof def === 'object') {
      const ids = await this.assignment.resolveUserIds(
        this.prisma,
        { title: '', message: '', def },
        instance,
      );
      assignee = ids[0];
    }
    // Handing a task to someone else needs the CRM see-all permission: the
    // flow never widens the publisher's, and the CRM service refuses without it.
    const dto: CreateCrmTaskDto = {
      title,
      ...(description && { description }),
      ...(dueInDays !== undefined && {
        due_at: new Date(Date.now() + dueInDays * DAY_MS).toISOString(),
      }),
      ...(assignee !== undefined && { assigned_user_id: assignee }),
      ...(instance.subject_type === 'customer' &&
        instance.subject_id && { customer_id: instance.subject_id }),
    };
    const created = await ctx.asPublisher(() => this.crmTasks.create(dto));
    return { record_id: returnedId(created, 'CRM service') };
  }
}
