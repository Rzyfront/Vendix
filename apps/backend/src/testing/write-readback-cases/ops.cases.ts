import { createCapabilityRequestTools } from '../../ai-engine/tools/domains/capability-request.tools';
import { createDispatchTools } from '../../ai-engine/tools/domains/dispatch.tools';
import { createFinanceOpsTools } from '../../ai-engine/tools/domains/finance-ops.tools';
import { createNotificationTools } from '../../ai-engine/tools/domains/notifications.tools';
import { createReminderTools } from '../../ai-engine/tools/domains/reminders.tools';
import { createSettingsAdminTools } from '../../ai-engine/tools/domains/settings-admin.tools';
import { createShippingTools } from '../../ai-engine/tools/domains/shipping.tools';
import { createStoreUserTools } from '../../ai-engine/tools/domains/store-users.tools';
import { createSubscriptionTools } from '../../ai-engine/tools/domains/subscriptions.tools';
import { createWorkflowsTools } from '../../ai-engine/tools/domains/workflows.tools';
import type { RegisteredTool } from '../../ai-engine/tools/interfaces/tool.interface';
import type { ReadBackCase } from './case';

/** Las escrituras de suscripción exigen dueño y el contexto de la prueba no trae roles. */
function asOwner(tools: RegisteredTool[]): RegisteredTool[] {
  return tools.map((tool) => ({
    ...tool,
    handler: (args: any, context: any) =>
      tool.handler!(args, { ...context, roles: ['owner'] }),
  }));
}

const DEBT = {
  invoices_overdue: [{ id: 5, invoice_number: 'F-5', amount_due: 1 }],
};
const INVOICE = { id: 5, state: 'issued', total: '1', amount_paid: '0' };

function subscriptions(deps: Record<string, any>) {
  return asOwner(createSubscriptionTools(deps as any));
}

function reminders(remindersService: Record<string, any>) {
  return createReminderTools({ remindersService } as any);
}

const REMINDER = {
  id: 4,
  title: 'Llamar',
  note: null,
  remind_at_local: null,
  status: 'pending',
  bucket: 'no_date',
  link: null,
};

function workflows(deps: Record<string, any>) {
  return createWorkflowsTools({
    storeIndustries: jest.fn().mockResolvedValue(['administration']),
    ...deps,
  } as any);
}

export const OPS_CASES: ReadBackCase[] = [
  {
    name: 'retry_subscription_payment',
    args: {},
    build: (read) =>
      subscriptions({
        subscriptionAccessService: {
          getDunningStateForCurrentStore: jest.fn().mockResolvedValue(DEBT),
        },
        subscriptionBillingService: { getStoreInvoice: read },
        subscriptionPaymentService: {
          charge: jest.fn().mockResolvedValue({ id: 2, state: 'pending' }),
        },
      }),
    before: [],
    saved: { ...INVOICE, amount_paid: '777' },
    truth: '777',
  },
  {
    name: 'pay_subscription_due',
    args: {},
    build: (read) =>
      subscriptions({
        subscriptionAccessService: {
          getDunningStateForCurrentStore: jest.fn().mockResolvedValue(DEBT),
        },
        subscriptionBillingService: { getStoreInvoice: read },
        subscriptionPaymentService: {
          prepareWidgetCharge: jest.fn().mockResolvedValue({ widget: null }),
        },
      }),
    before: [],
    saved: { ...INVOICE, total: '777' },
    truth: '777',
  },
  {
    name: 'subscribe_plan',
    args: { plan_id: 2 },
    build: (read) =>
      subscriptions({
        subscriptionAccessService: {
          getCurrentSubscriptionSnapshot: read,
          invalidateCache: jest.fn(),
        },
        subscriptionBillingService: {
          createStoreSubscription: jest.fn().mockResolvedValue({ id: 9 }),
        },
      }),
    before: [{ found: false, subscription: null }],
    saved: {
      found: true,
      subscription: { state: 'active', effective_price: '777' },
    },
    truth: '777',
  },
  {
    name: 'cancel_subscription',
    args: {},
    build: (read) =>
      subscriptions({
        subscriptionAccessService: { getCurrentSubscriptionSnapshot: read },
        subscriptionStateService: {
          transition: jest.fn().mockResolvedValue({ state: 'cancelled' }),
        },
      }),
    before: [{ found: true, subscription: { state: 'active' } }],
    saved: { found: true, subscription: { state: 'estado-leido' } },
    truth: 'estado-leido',
  },
  {
    name: 'update_fiscal_data',
    args: { city: 'Cali' },
    build: (read) =>
      createSettingsAdminTools({
        settingsService: {
          getFiscalData: read,
          updateFiscalData: jest.fn().mockResolvedValue({ city: 'Cali' }),
        },
      } as any),
    before: [],
    saved: { city: 'ciudad-leida' },
    truth: 'ciudad-leida',
  },
  {
    name: 'start_fiscal_wizard',
    args: { selected_areas: ['payroll'] },
    build: (read) =>
      createSettingsAdminTools({
        fiscalStatusService: {
          read,
          startWizard: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [{ fiscal_status: { payroll: { state: 'INACTIVE' } } }],
    saved: { fiscal_status: { payroll: { state: 'estado-leido' } } },
    truth: 'estado-leido',
  },
  {
    name: 'assign_role_permissions',
    args: { role_id: 2, permission_ids: [12] },
    build: (read) =>
      createSettingsAdminTools({
        rolesService: {
          getAvailablePermissions: jest
            .fn()
            .mockResolvedValue([{ id: 12, name: 'store:orders:read' }]),
          assignPermissions: jest.fn().mockResolvedValue({ name: 'Mesero' }),
          getRolePermissions: read,
        },
      } as any),
    before: [],
    saved: {
      permission_ids: [12, ...Array.from({ length: 776 }, (_, i) => 100 + i)],
    },
    truth: '777',
  },
  {
    name: 'create_store_role',
    args: { name: 'Mesero' },
    build: (read) =>
      createSettingsAdminTools({
        rolesService: {
          findAll: jest.fn().mockResolvedValue([]),
          create: jest.fn().mockResolvedValue({ id: 8, name: 'Mesero' }),
          findOne: read,
        },
      } as any),
    before: [],
    saved: { id: 8, name: 'nombre-leido' },
    truth: 'nombre-leido',
  },
  {
    name: 'invite_store_user',
    args: {
      first_name: 'Ana',
      last_name: 'Ruiz',
      email: 'ana@example.com',
      password: 'Temporal123!',
    },
    build: (read) =>
      createStoreUserTools({
        storeUserManagementService: {
          create: jest.fn().mockResolvedValue({ id: 21 }),
          findOne: read,
        },
      } as any),
    before: [],
    saved: { id: 21, state: 'estado-leido', roles: [] },
    truth: 'estado-leido',
  },
  {
    name: 'assign_store_user_roles',
    args: { user_id: 21, role_ids: [3] },
    build: (read) =>
      createStoreUserTools({
        storeUserManagementService: {
          updateRoles: jest.fn().mockResolvedValue({ id: 21 }),
          findOne: read,
        },
      } as any),
    before: [],
    saved: { id: 21, roles: [{ id: 3, name: 'rol-leido' }] },
    truth: 'rol-leido',
  },
  {
    name: 'workflows_update_draft',
    args: { definition_id: 3, definition: { stages: [] } },
    build: (read) =>
      workflows({
        definitions: {
          get: jest
            .fn()
            .mockResolvedValue({ id: 3, name: 'Compras', status: 'draft' }),
          getDraft: read,
          validateDefinition: jest
            .fn()
            .mockResolvedValue({ valid: true, errors: [], warnings: [] }),
          saveDraft: jest.fn().mockResolvedValue({ id: 3 }),
        },
      }),
    before: [{ definition: { stages: [] }, draft_updated_at: null }],
    saved: {
      id: 3,
      definition: { name: 'nombre-leido', stages: [] },
      draft_updated_at: null,
    },
    truth: 'nombre-leido',
  },
  {
    name: 'workflows_publish_definition',
    args: { definition_id: 3 },
    build: (read) =>
      workflows({
        definitions: {
          get: read,
          getDraft: jest.fn().mockResolvedValue({ definition: {} }),
          validate: jest
            .fn()
            .mockResolvedValue({ valid: true, errors: [], warnings: [] }),
          publish: jest
            .fn()
            .mockResolvedValue({ version: { version: 1 }, warnings: [] }),
        },
      }),
    before: [{ id: 3, name: 'Compras', status: 'draft' }],
    saved: { id: 3, name: 'nombre-leido', status: 'active' },
    truth: 'nombre-leido',
  },
  {
    name: 'workflows_create_from_template',
    args: { template_key: 'pqr' },
    build: (read) =>
      workflows({
        templates: {
          get: jest.fn().mockReturnValue({
            key: 'pqr',
            name: 'PQR',
            definition: { schema: 'vendix.workflow/v1', fields: [], stages: [] },
          }),
        },
        definitions: {
          create: jest.fn().mockResolvedValue({ id: 3, key: 'pqr' }),
          get: read,
        },
      }),
    before: [],
    saved: { id: 3, name: 'nombre-leido', status: 'draft' },
    truth: 'nombre-leido',
  },
  {
    name: 'workflows_set_state',
    args: { definition_id: 3, action: 'pause' },
    build: (read) =>
      workflows({
        definitions: { get: read, setEnabled: jest.fn().mockResolvedValue({}) },
      }),
    before: [{ id: 3, name: 'Compras', status: 'active', is_enabled: true }],
    saved: { id: 3, name: 'nombre-leido', status: 'active', is_enabled: false },
    truth: 'nombre-leido',
  },
  {
    name: 'workflows_set_whatsapp_trigger',
    args: { definition_id: 3, keywords: ['hola'] },
    build: (read) =>
      workflows({
        definitions: {
          get: jest
            .fn()
            .mockResolvedValue({ id: 3, name: 'Atención', status: 'draft' }),
          getDraft: read,
          validateDefinition: jest
            .fn()
            .mockResolvedValue({ valid: true, errors: [], warnings: [] }),
          saveDraft: jest.fn().mockResolvedValue({ id: 3 }),
        },
      }),
    before: [{ definition: { stages: [] }, draft_updated_at: null }],
    saved: {
      definition: {
        triggers: [
          {
            kind: 'event',
            event: 'whatsapp.message_received',
            whatsapp: { keywords: ['palabra-leida'] },
          },
        ],
      },
      draft_updated_at: null,
    },
    truth: 'palabra-leida',
  },
  {
    name: 'workflows_set_priority',
    args: { ids: [3] },
    build: (read) =>
      workflows({
        definitions: {
          get: read,
          setTriggerPriority: jest.fn().mockResolvedValue([]),
        },
      }),
    // Read twice: to find the flow and to know its place.
    before: [
      { id: 3, name: 'Compras', status: 'active', trigger_priority: 2 },
      { id: 3, name: 'Compras', status: 'active', trigger_priority: 2 },
    ],
    saved: { id: 3, name: 'nombre-leido', trigger_priority: 1 },
    truth: 'nombre-leido',
  },
  {
    name: 'manage_dispatch_route',
    args: { action: 'update', route_id: 9, notes: 'x' },
    build: (read) =>
      createDispatchTools({
        dispatchRoutesService: {
          findOne: read,
          update: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [{ id: 9, status: 'draft', stops: [] }],
    saved: { id: 9, status: 'draft', stops: [], notes: 'nota-leida' },
    truth: 'nota-leida',
  },
  {
    name: 'manage_dispatch_notes',
    args: { action: 'update', dispatch_note_id: 6, notes: 'x' },
    build: (read) =>
      createDispatchTools({
        dispatchNotesService: {
          findOne: read,
          update: jest.fn().mockResolvedValue({ id: 6 }),
        },
      } as any),
    before: [{ id: 6, status: 'draft' }],
    saved: { id: 6, status: 'draft', notes: 'nota-leida' },
    truth: 'nota-leida',
  },
  {
    name: 'manage_vehicles',
    args: { action: 'update', vehicle_id: 2, brand: 'x' },
    build: (read) =>
      createDispatchTools({
        vehiclesService: {
          findOne: read,
          update: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [{ id: 2, plate: 'ABC123' }],
    saved: { id: 2, plate: 'ABC123', brand: 'marca-leida' },
    truth: 'marca-leida',
  },
  {
    name: 'manage_shipping_method',
    args: { action: 'disable', method_id: 4 },
    build: (read) =>
      createShippingTools({
        methodsService: {
          findOne: read,
          disableForStore: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [{ id: 4, name: 'Envío', is_active: true }],
    saved: { id: 4, name: 'nombre-leido', is_active: false },
    truth: 'nombre-leido',
  },
  {
    name: 'manage_shipping_rates',
    args: { action: 'update-zone', zone_id: 3, name: 'Norte' },
    build: (read) =>
      createShippingTools({
        zonesService: {
          getStoreZones: read,
          updateStoreZone: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [],
    saved: [{ id: 3, name: 'zona-leida', is_active: true }],
    truth: 'zona-leida',
  },
  {
    name: 'manage_notifications',
    args: { action: 'mark-all-read' },
    build: (read) =>
      createNotificationTools({
        notificationsService: {
          markAllRead: jest.fn().mockResolvedValue({ count: 2 }),
          getUnreadCount: read,
        },
      } as any),
    before: [],
    saved: { count: 777 },
    truth: '777',
  },
  {
    name: 'create_reminder',
    args: { title: 'Llamar' },
    build: (read) =>
      reminders({
        create: jest.fn().mockResolvedValue(REMINDER),
        findOne: read,
      }),
    before: [],
    saved: { ...REMINDER, title: 'titulo-leido' },
    truth: 'titulo-leido',
  },
  {
    name: 'update_reminder',
    args: { reminder_id: 4, title: 'x' },
    build: (read) =>
      reminders({
        update: jest.fn().mockResolvedValue(REMINDER),
        findOne: read,
      }),
    before: [],
    saved: { ...REMINDER, title: 'titulo-leido' },
    truth: 'titulo-leido',
  },
  {
    name: 'complete_reminder',
    args: { reminder_id: 4 },
    build: (read) =>
      reminders({
        update: jest.fn().mockResolvedValue(REMINDER),
        findOne: read,
      }),
    before: [],
    saved: { ...REMINDER, status: 'done', title: 'titulo-leido' },
    truth: 'titulo-leido',
  },
  {
    name: 'run_depreciation',
    args: { year: 2026, month: 3 },
    build: (read) =>
      createFinanceOpsTools({
        fixedAssetsService: {
          runMonthlyDepreciation: jest
            .fn()
            .mockResolvedValue({ details: [{ asset_id: 1, amount: 1 }] }),
          getDepreciationHistory: read,
        },
      } as any),
    before: [],
    saved: [{ period_date: '2026-03-01', depreciation_amount: '777' }],
    truth: '777',
  },
  {
    name: 'auto_match_bank',
    args: { reconciliation_id: 9 },
    build: (read) =>
      createFinanceOpsTools({
        reconciliationService: { findOne: read },
        reconciliationMatchingService: {
          autoMatch: jest
            .fn()
            .mockResolvedValue({ total_matched: 1, details: [] }),
        },
      } as any),
    before: [{ id: 9, status: 'draft' }],
    saved: { id: 9, status: 'in_progress', matches: [], difference: '777' },
    truth: '777',
  },
  {
    name: 'request_capability',
    args: {
      capability_key: 'storefront-cart-button-color',
      user_request: 'cámbiame el color del botón del carrito',
      failure_kind: 'missing_capability',
    },
    build: (read) =>
      createCapabilityRequestTools({
        tickets: {
          findCapabilityRequest: read,
          recordCapabilityRequest: jest.fn().mockResolvedValue({
            outcome: 'created',
            ticket_number: 'TKT1',
            votes: 1,
          }),
        },
        corpus: () => [],
      }),
    before: [{ already_voted: false }],
    saved: { already_voted: true, ticket_number: 'TKT777', votes: 1 },
    truth: 'TKT777',
  },
];
