import { createCrmCustomerTools } from '../../ai-engine/tools/domains/crm-customers.tools';
import { createCrmPipelineTools } from '../../ai-engine/tools/domains/crm-pipeline.tools';
import { createCrmSegmentTools } from '../../ai-engine/tools/domains/crm-segments.tools';
import { createCrmTagTools } from '../../ai-engine/tools/domains/crm-tags.tools';
import { createCrmTaskCampaignTools } from '../../ai-engine/tools/domains/crm-tasks-campaigns.tools';
import { createLodgingTools } from '../../ai-engine/tools/domains/lodging.tools';
import { createMembershipTools } from '../../ai-engine/tools/domains/memberships.tools';
import { createQuotationTools } from '../../ai-engine/tools/domains/quotations.tools';
import { createReservationsTools } from '../../ai-engine/tools/domains/reservations.tools';
import type { ReadBackCase } from './case';

const ok = (value: unknown = {}) => jest.fn().mockResolvedValue(value);

const names = () => ok([{ id: 1, first_name: 'Ana', last_name: 'Ríos' }]);

const customers = (
  build: (read: jest.Mock) => Record<string, unknown>,
): ReadBackCase['build'] => {
  return (read) =>
    createCrmCustomerTools({
      customersService: { findCustomerNamesForAgent: names(), findOne: ok({ id: 1 }) },
      customerCrmService: {},
      segmentMembersService: {},
      auditService: { log: ok() },
      ...build(read),
    } as any);
};

const pipeline = (write: Record<string, unknown>): ReadBackCase['build'] => {
  return (read) =>
    createCrmPipelineTools({ crmPipelineService: { findOne: read, ...write } } as any);
};
const OPPORTUNITY = { id: 4, title: 'Venta', status: 'open', stage_id: 1 };

const segments = (
  build: (read: jest.Mock) => Record<string, unknown>,
): ReadBackCase['build'] => {
  return (read) =>
    createCrmSegmentTools({ auditService: { log: ok() }, ...build(read) } as any);
};

const tags = (
  build: (read: jest.Mock) => Record<string, unknown>,
): ReadBackCase['build'] => {
  return (read) =>
    createCrmTagTools({ auditService: { log: ok() }, ...build(read) } as any);
};

const quotations = (write: Record<string, unknown>): ReadBackCase['build'] => {
  return (read) =>
    createQuotationTools({ quotationsService: { findOne: read, ...write } } as any);
};
const quotation = (status: string) => ({ id: 21, quotation_number: 'COT-21', status });

const lodging = (
  build: (read: jest.Mock) => Record<string, unknown>,
): ReadBackCase['build'] => {
  return (read) => createLodgingTools(build(read) as any);
};

const booking = (
  build: (read: jest.Mock) => Record<string, unknown>,
): ReadBackCase['build'] => {
  return (read) => createReservationsTools(build(read) as any);
};
const REQUEST = {
  id: 5,
  status: 'pending',
  booking_id: 81,
  requested_date: '2027-01-10',
  requested_start_time: '11:00',
  requested_end_time: '12:00',
};

const arrivals = (reminder_sent: boolean) => ({
  arrival_date: '2027-01-10',
  today: '2026-12-24',
  has_link: true,
  truncated: false,
  arrivals: [
    {
      reservation_id: 1,
      reservation_number: 'RES-1',
      guest_name: 'Juan',
      email: 'juan@example.com',
      precheckin_done: false,
      reminder_sent,
    },
  ],
});

export const CRM_CASES: ReadBackCase[] = [
  {
    name: 'archive_customer',
    args: { customer_id: 1 },
    build: customers((read) => ({
      customersService: { findOne: read, remove: ok() },
    })),
    before: [{ id: 1, state: 'active' }],
    saved: { id: 1, state: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'assign_customer_owner',
    args: { customer_ids: [1], owner_user_id: 8 },
    build: customers((read) => ({
      customerCrmService: { ownersOf: read, updateProfile: ok() },
    })),
    before: [{ can_assign: true, owners: new Map([[1, null]]) }],
    saved: { can_assign: true, owners: new Map([[1, { id: 777 }]]) },
    truth: '777',
  },
  {
    name: 'add_customer_note',
    args: { customer_id: 1, body: 'Prefiere domicilio' },
    build: customers((read) => ({
      customerCrmService: { listNotes: read, createNote: ok({ id: 3 }) },
    })),
    before: [],
    saved: { data: [{ id: 3, body: 'texto-leido', is_pinned: false }] },
    truth: 'texto-leido',
  },
  {
    name: 'create_crm_opportunity',
    args: { customer_id: 1, title: 'Venta' },
    build: pipeline({ create: ok(OPPORTUNITY) }),
    before: [],
    saved: { ...OPPORTUNITY, amount: '777' },
    truth: '777',
  },
  {
    name: 'move_crm_opportunity',
    args: { opportunity_id: 4, stage_id: 2 },
    build: pipeline({ move: ok(OPPORTUNITY) }),
    before: [],
    saved: { ...OPPORTUNITY, stage: { name: 'etapa-leida' } },
    truth: 'etapa-leida',
  },
  {
    name: 'set_crm_opportunity_result',
    args: { opportunity_id: 4, result: 'won' },
    build: pipeline({ win: ok({ ...OPPORTUNITY, status: 'won' }) }),
    before: [],
    saved: { ...OPPORTUNITY, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'save_crm_segment',
    args: { name: 'VIP', is_dynamic: false },
    build: segments((read) => ({
      crmSegmentsService: {
        get: read,
        create: ok({ id: 5, name: 'VIP', is_dynamic: false }),
      },
    })),
    before: [],
    saved: { id: 5, name: 'nombre-leido', is_dynamic: false },
    truth: 'nombre-leido',
  },
  {
    name: 'delete_crm_segment',
    args: { segment_id: 5 },
    build: segments((read) => ({
      crmSegmentsService: { list: read, remove: ok() },
    })),
    before: [],
    saved: [],
    truth: '"existe":false',
  },
  {
    name: 'update_segment_members',
    args: { segment_id: 5, add_customer_ids: [1] },
    build: segments((read) => ({
      crmSegmentsService: { get: ok({ id: 5, name: 'VIP', is_dynamic: false }) },
      segmentMembersService: { membershipsOf: read, add: ok() },
      customersService: { findCustomerNamesForAgent: names() },
    })),
    before: [[{ customer_id: 1, tags: [], segments: [] }]],
    saved: [{ customer_id: 1, tags: [], segments: [{ id: 5 }] }],
    truth: '"dentro":[1]',
  },
  {
    name: 'save_crm_tag',
    args: { name: 'VIP' },
    build: tags((read) => ({
      crmTagsService: { list: read, create: ok({ id: 2, name: 'VIP' }) },
    })),
    before: [],
    saved: [{ id: 2, name: 'nombre-leido' }],
    truth: 'nombre-leido',
  },
  {
    name: 'delete_crm_tag',
    args: { tag_id: 2 },
    build: tags((read) => ({ crmTagsService: { list: read, remove: ok() } })),
    before: [[{ id: 2, name: 'VIP' }]],
    saved: [],
    truth: '"existe":false',
  },
  {
    name: 'tag_customers',
    args: { customer_ids: [1], add_tag_ids: [2] },
    build: tags((read) => ({
      crmTagsService: { list: ok([{ id: 2, name: 'VIP' }]) },
      customerCrmService: { setTags: ok() },
      segmentMembersService: { membershipsOf: read },
      customersService: { findCustomerNamesForAgent: names() },
    })),
    before: [[{ customer_id: 1, tags: [] }]],
    saved: [{ customer_id: 1, tags: [{ id: 2, name: 'etiqueta-leida' }] }],
    truth: 'etiqueta-leida',
  },
  {
    name: 'create_crm_task',
    args: { title: 'Llamar' },
    build: (read) =>
      createCrmTaskCampaignTools({
        crmTasksService: {
          findOne: read,
          create: ok({ id: 8, title: 'Llamar', status: 'pending' }),
        },
      } as any),
    before: [],
    saved: { id: 8, title: 'titulo-leido', status: 'pending' },
    truth: 'titulo-leido',
  },
  {
    name: 'complete_crm_task',
    args: { task_id: 8 },
    build: (read) =>
      createCrmTaskCampaignTools({
        crmTasksService: {
          findOne: read,
          complete: ok({ id: 8, title: 'Llamar', status: 'done' }),
        },
      } as any),
    before: [{ id: 8, title: 'Llamar', status: 'pending' }],
    saved: { id: 8, title: 'Llamar', status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'create_crm_campaign_draft',
    args: { name: 'C', segment_id: 5, channel: 'sms', body: 'Hola' },
    build: (read) =>
      createCrmTaskCampaignTools({
        crmCampaignsService: {
          get: read,
          create: ok({ id: 9, name: 'C', estimate: { recipients: 1, estimated_cost: 0.1 } }),
        },
      } as any),
    before: [],
    saved: { id: 9, name: 'nombre-leido', status: 'draft' },
    truth: 'nombre-leido',
  },
  {
    name: 'send_crm_campaign',
    args: { campaign_id: 9, confirm_estimated_cost: 0 },
    build: (read) =>
      createCrmTaskCampaignTools({
        crmCampaignsService: {
          get: read,
          send: ok({ id: 9, name: 'C', status: 'sending' }),
        },
      } as any),
    before: [{ id: 9, name: 'C', status: 'draft' }],
    saved: { id: 9, name: 'C', status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'create_quotation',
    args: {
      items: [{ product_name: 'Café', quantity: 1, unit_price: 1, total_price: 1 }],
    },
    build: quotations({ create: ok(quotation('draft')) }),
    before: [],
    saved: { ...quotation('draft'), grand_total: '777' },
    truth: '777',
  },
  {
    name: 'send_quotation',
    args: { quotation_id: 21 },
    build: quotations({ send: ok(quotation('sent')) }),
    before: [quotation('draft')],
    saved: quotation('estado-leido'),
    truth: 'estado-leido',
  },
  {
    name: 'accept_quotation',
    args: { quotation_id: 21 },
    build: quotations({ accept: ok(quotation('accepted')) }),
    before: [quotation('sent')],
    saved: quotation('estado-leido'),
    truth: 'estado-leido',
  },
  {
    name: 'convert_quotation_to_order',
    args: { quotation_id: 21 },
    build: quotations({ convertToOrder: ok(quotation('converted')) }),
    before: [quotation('accepted')],
    saved: { ...quotation('converted'), converted_order_id: 777 },
    truth: '777',
  },
  {
    name: 'sell_membership',
    args: { customer_id: 1, plan_id: 2 },
    build: (read) =>
      createMembershipTools({
        membershipsService: { findOne: read, create: ok({ id: 4 }) },
      } as any),
    before: [],
    saved: { id: 4, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'checkin_member',
    args: { credential_type: 'pin', credential_value: '1234' },
    build: (read) =>
      createMembershipTools({
        membershipAccessService: {
          listLogs: read,
          validate: ok({ result: 'granted', customer_id: 1 }),
        },
      } as any),
    before: [],
    saved: {
      data: [
        {
          result: 'granted',
          reason: 'motivo-leido',
          customer_id: 1,
          access_at: new Date(Date.now() + 60_000),
        },
      ],
    },
    truth: 'motivo-leido',
  },
  {
    name: 'book_lodging_stay',
    args: {
      customer_id: 1,
      room_type: 'Doble',
      arrival_date: '2027-01-10',
      departure_date: '2027-01-12',
      adults: 2,
    },
    build: lodging((read) => ({
      findCustomerName: ok('Juan'),
      bookingEngine: {
        search: ok({
          currency: 'COP',
          arrival_date: '2027-01-10',
          departure_date: '2027-01-12',
          nights: 2,
          room_types: [
            { id: 3, name: 'Doble', bookable: true, total_amount: '1', amount_due_now: '0' },
          ],
        }),
      },
      reservations: {
        findOne: read,
        create: ok({ id: 31, reservation_number: 'RES-1', total_amount: 1 }),
      },
    })),
    before: [],
    saved: { reservation_number: 'RES-1', status: 'confirmed', total_amount: '777', rooms: [] },
    truth: '777',
  },
  {
    name: 'create_lodging_deposit_link',
    args: { reservation_number: 'RES-0031' },
    build: lodging((read) => ({
      findReservation: ok({ id: 31, reservation_number: 'RES-0031', guest_name: 'Juan' }),
      deposits: {
        summary: read,
        createLink: ok({
          movements: [
            { id: 6, status: 'pending', method: 'wompi_link', amount: 100, checkout_url: 'u' },
          ],
        }),
      },
    })),
    before: [{ can_collect: true, pending: 100, movements: [] }],
    saved: { movements: [{ id: 6, status: 'pending', amount: 777 }] },
    truth: '777',
  },
  {
    name: 'send_lodging_precheckin',
    args: { arrival_date: '2027-01-10' },
    build: lodging((read) => ({
      guestMessages: {
        precheckinArrivals: read,
        sendPrecheckinNow: ok({ sent: ['RES-1'], failed: [] }),
      },
    })),
    before: [arrivals(false)],
    saved: arrivals(true),
    truth: '"envios_registrados":1',
  },
  {
    name: 'reschedule_booking',
    args: { action: 'approve', request_id: 5 },
    build: booking((read) => ({
      reservationsService: {
        getRescheduleRequestForAgent: read,
        approveRescheduleRequest: ok(),
      },
    })),
    before: [REQUEST],
    saved: { ...REQUEST, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'reschedule_booking',
    args: { action: 'reject', request_id: 5, decision_reason: 'No hay cupo' },
    build: booking((read) => ({
      reservationsService: {
        getRescheduleRequestForAgent: read,
        rejectRescheduleRequest: ok(),
      },
    })),
    before: [REQUEST],
    saved: { ...REQUEST, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'manage_booking_providers',
    args: { action: 'update', provider_id: 2, display_name: 'Laura' },
    build: booking((read) => ({
      providersService: { findOne: read, update: ok() },
    })),
    before: [{ id: 2 }],
    saved: { id: 2, display_name: 'nombre-leido' },
    truth: 'nombre-leido',
  },
  {
    name: 'manage_booking_providers',
    args: {
      action: 'set_business_hours',
      business_hours: [{ day_of_week: 1, start_time: '08:00', end_time: '17:00' }],
    },
    build: booking((read) => ({
      businessHoursService: { getAllForStore: read, upsertAll: ok() },
    })),
    before: [],
    saved: [
      { day_of_week: 1, is_active: true, blocks: [{ start_time: '07:45', end_time: '16:45' }] },
    ],
    truth: '07:45',
  },
];
