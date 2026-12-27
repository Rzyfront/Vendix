import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { MembershipsService } from '../../../domains/store/memberships/memberships.service';
import { MembershipAccessService } from '../../../domains/store/membership-access/membership-access.service';
import { MembershipPlansService } from '../../../domains/store/membership-plans/membership-plans.service';
import type { PlanTaxBreakdown } from '../../../domains/store/membership-plans/utils/plan-charge.util';
import { toolErrorMessage, toolFailure } from '../tool-error-guide';
import { pageInfo } from '../tool-page';
import { pesos } from './bulk-write.helpers';
import { readBack } from './read-back';

/**
 * Familia memberships de Vex (paso 8 del plan vex-agent).
 *
 * Wrappers finos sobre `MembershipsService` (venta y listado),
 * `MembershipPlansService` (planes) y `MembershipAccessService.validate`
 * (check-in); sin SQL directo. El scope tenant lo resuelven los
 * servicios (StorePrismaService).
 *
 * Cadena: list_membership_plans/list_memberships (lecturas habilitantes)
 * → sell_membership (nace en `pending_payment`, sin membresía viva sin
 * pago) → checkin_member (valida la credencial y registra el ingreso).
 * `checkin_member` escribe (bitácora de accesos + ocupación), por eso
 * exige confirmación; su preview no llama al servicio para no duplicar
 * el registro — describe lo que va a validar.
 *
 * Permisos verificados en `memberships.controller.ts`,
 * `membership-plans.controller.ts` y `membership-access.controller.ts`.
 */

export interface MembershipToolDeps {
  membershipsService: MembershipsService;
  membershipAccessService: MembershipAccessService;
  membershipPlansService: MembershipPlansService;
}

const PERM_MEMBERSHIPS_READ = 'store:memberships:read';
const PERM_MEMBERSHIPS_CREATE = 'store:memberships:create';
const PERM_ACCESS_CREATE = 'store:membership_access:create';
const PERM_PLANS_READ = 'store:membership_plans:read';

const MEMBERSHIP_STATUSES = [
  'active',
  'expired',
  'suspended',
  'frozen',
  'pending_payment',
  'cancelled',
] as const;
const CREDENTIAL_TYPES = ['qr', 'pin', 'external_ref'] as const;

const guard =
  (
    fn: (
      args: Record<string, any>,
      context: ToolExecutionContext,
    ) => Promise<Record<string, any>>,
  ) =>
  async (
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<string> => {
    try {
      return JSON.stringify(await fn(args ?? {}, context));
    } catch (error: any) {
      return JSON.stringify(toolFailure(error, 'memberships'));
    }
  };

function previewError(
  target: string,
  message: string,
  domain = 'memberships',
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

function clampLimit(value: unknown, fallback = 10): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(1, Math.floor(n)));
}

function clampPage(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

function toPositiveInt(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/** Plan sin texto largo ni configuración; se piden con `detail`. */
function projectPlan(plan: Record<string, any>, detail: boolean) {
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    kind: plan.kind,
    price: plan.price,
    currency: plan.currency,
    duration_days: plan.duration_days,
    is_active: plan.is_active,
    ...(plan.tax_breakdown && {
      tax: { category_id: plan.tax_category_id, ...plan.tax_breakdown },
    }),
    ...(detail && {
      description: plan.description,
      features: plan.features,
      product_id: plan.product_id,
    }),
  };
}

/** «$84.033,62 + IVA 19% $15.966,38 = $100.000». */
export const planChargeText = (tax: PlanTaxBreakdown): string =>
  `${pesos(tax.base)} + ${tax.name} ${pesos(tax.tax)} = ${pesos(tax.total)}`;

/** Membresía sin datos de contacto del socio salvo que se pidan. */
function projectMembership(row: Record<string, any>, detail: boolean) {
  const customer = row.customer;
  return {
    id: row.id,
    customer_id: row.customer_id,
    plan_id: row.plan_id,
    kind: row.kind,
    status: row.status,
    period_start: row.period_start,
    period_end: row.period_end,
    auto_renew: row.auto_renew,
    plan: row.plan,
    customer: customer && {
      id: customer.id,
      name: `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim(),
      ...(detail && { email: customer.email, phone: customer.phone }),
    },
    ...(detail && { notes: row.notes }),
  };
}

/** «Hay más» de una lista que ya viene paginada por el servicio. */
function metaPage(
  shown: number,
  meta: { total: number; page: number; limit: number },
) {
  return pageInfo({
    shown,
    total: meta.total,
    offset: (meta.page - 1) * meta.limit,
    next: `page=${meta.page + 1}`,
  });
}

export function createMembershipTools(
  deps: MembershipToolDeps,
): RegisteredTool[] {
  return [
    // ─── list_membership_plans (READ) ────────────────────────────
    {
      name: 'list_membership_plans',
      version: '1',
      domain: 'memberships',
      readOnly: true,
      description:
        'Muestra los planes de membresía con precio, impuesto si lo llevan, total que se cobra, duración y si están activos. Úsala para «qué planes tengo» o para elegir el plan antes de vender una membresía. No la uses para ver quién está inscrito (list_memberships) ni para vender una (sell_membership). No tiene requisitos. Devuelve los planes por páginas (10 por defecto, máximo 100) con el total; la descripción y los beneficios salen con detail=true.',
      parameters: {
        type: 'object',
        properties: {
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Filas por página (por defecto 10, máximo 100).',
          },
          detail: {
            type: 'boolean',
            description:
              'Incluye descripción y beneficios (por defecto false).',
          },
        },
      },
      requiredPermissions: [PERM_PLANS_READ],
      handler: guard(async (args) => {
        const result = await deps.membershipPlansService.findAll({
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        } as any);
        return {
          data: (result.data as unknown as Record<string, any>[]).map((plan) =>
            projectPlan(plan, args.detail === true),
          ),
          meta: result.meta,
          ...metaPage(result.data.length, result.meta),
        };
      }),
    },

    // ─── list_memberships (READ) ─────────────────────────────────
    {
      name: 'list_memberships',
      version: '1',
      domain: 'memberships',
      readOnly: true,
      description:
        'Muestra las membresías de los socios. Úsala para «quién está activo» o «qué membresía tiene Marta». No la uses para ver qué planes se ofrecen (list_membership_plans) ni para registrar un ingreso (checkin_member). No tiene requisitos. Devuelve por páginas (10 por defecto, máximo 100) socio, plan, estado y vigencia, con el total; correo, teléfono y notas solo con detail=true.',
      parameters: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Texto a buscar.' },
          status: {
            type: 'string',
            enum: [...MEMBERSHIP_STATUSES],
            description: 'Estado de la membresía.',
          },
          customer_id: { type: 'number', description: 'ID del cliente.' },
          plan_id: { type: 'number', description: 'ID del plan (sale de list_membership_plans).' },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Filas por página (por defecto 10, máximo 100).',
          },
          detail: {
            type: 'boolean',
            description:
              'Incluye correo, teléfono y notas (por defecto false).',
          },
        },
      },
      requiredPermissions: [PERM_MEMBERSHIPS_READ],
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        if (typeof args.search === 'string' && args.search.trim()) {
          query.search = args.search.trim();
        }
        if (
          typeof args.status === 'string' &&
          (MEMBERSHIP_STATUSES as readonly string[]).includes(args.status)
        ) {
          query.status = args.status;
        }
        for (const key of ['customer_id', 'plan_id']) {
          if (args[key] !== undefined) {
            const id = toPositiveInt(args[key]);
            if (id === null) {
              return {
                error: `${key} inválido: ${String(args[key])}.`,
                next_step:
                  key === 'plan_id'
                    ? 'Toma el id de list_membership_plans.'
                    : 'Toma el id del cliente con find_customer.',
              };
            }
            query[key] = id;
          }
        }
        const result = await deps.membershipsService.findAll(query as any);
        return {
          data: (result.data as unknown as Record<string, any>[]).map((row) =>
            projectMembership(row, args.detail === true),
          ),
          meta: result.meta,
          ...metaPage(result.data.length, result.meta),
        };
      }),
    },

    // ─── get_membership (READ) ───────────────────────────────────
    {
      name: 'get_membership',
      version: '1',
      domain: 'memberships',
      readOnly: true,
      description:
        'Muestra una membresía en detalle. Úsala para «cuándo vence la membresía de Juan» o «en qué estado está». No la uses para buscarla por nombre (list_memberships) ni para registrar un ingreso (checkin_member). Requiere el id de la membresía. Devuelve estado, plan, vigencia y socio; correo, teléfono y notas solo con detail=true.',
      parameters: {
        type: 'object',
        properties: {
          membership_id: {
            type: 'number',
            description: 'ID de la membresía.',
          },
          detail: {
            type: 'boolean',
            description:
              'Incluye correo, teléfono y notas (por defecto false).',
          },
        },
        required: ['membership_id'],
      },
      requiredPermissions: [PERM_MEMBERSHIPS_READ],
      handler: guard(async (args) => {
        const id = toPositiveInt(args.membership_id);
        if (id === null) {
          return {
            error: `membership_id inválido: ${String(args.membership_id)}.`,
            next_step: 'Toma el id de la membresía con list_memberships.',
          };
        }
        const found = await deps.membershipsService.findOne(id);
        return projectMembership(
          found as unknown as Record<string, any>,
          args.detail === true,
        );
      }),
    },

    // ─── sell_membership (WRITE) ─────────────────────────────────
    {
      name: 'sell_membership',
      version: '1',
      domain: 'memberships',
      description:
        'Vende una membresía a un cliente de la tienda. Úsala para «véndele el plan mensual a Marta». No la uses para ver los planes (list_membership_plans) ni para registrar un ingreso (checkin_member). Requiere que la persona ya sea cliente de la tienda (find_customer) y un plan de la tienda (list_membership_plans). Nace pendiente de pago y solo se activa al cobrarla: no hay membresía activa sin pago. Devuelve la membresía creada.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: {
            type: 'number',
            description: 'ID del cliente (socio).',
          },
          plan_id: { type: 'number', description: 'ID del plan (sale de list_membership_plans).' },
          period_start: {
            type: 'string',
            description: 'Inicio del periodo (YYYY-MM-DD, opcional).',
          },
          auto_renew: {
            type: 'boolean',
            description: 'Renovación automática (por defecto false).',
          },
          notes: { type: 'string', description: 'Notas (opcional).' },
        },
        required: ['customer_id', 'plan_id'],
      },
      requiredPermissions: [PERM_MEMBERSHIPS_CREATE],
      requiresConfirmation: true,
      preview: async (args) => {
        const customer_id = toPositiveInt(args?.customer_id);
        if (customer_id === null) {
          return previewError(
            'Vender membresía',
            'customer_id inválido: busca el cliente con find_customer.',
          );
        }
        const plan_id = toPositiveInt(args?.plan_id);
        if (plan_id === null) {
          return previewError(
            'Vender membresía',
            'plan_id inválido: consíguelo con list_membership_plans.',
          );
        }
        let planName = `plan #${plan_id}`;
        let charge: string | null = null;
        try {
          const plan = (await deps.membershipPlansService.findOne(
            plan_id,
          )) as unknown as Record<string, any>;
          if (plan?.name) planName = String(plan.name);
          if (plan?.tax_breakdown) charge = planChargeText(plan.tax_breakdown);
        } catch (error: any) {
          return previewError(
            'Vender membresía',
            `No se pudo leer el plan #${plan_id}: ${toolErrorMessage(error)}. Revisa los planes con list_membership_plans.`,
          );
        }
        return {
          status: 'ok',
          target: `Vender ${planName} al cliente #${customer_id}`,
          changes: [
            {
              field: 'customer_id',
              label: 'Cliente',
              from: null,
              to: `#${customer_id}`,
            },
            { field: 'plan', label: 'Plan', from: null, to: planName },
            ...(charge
              ? [{ field: 'charge', label: 'Al cobrarla', from: null, to: charge }]
              : []),
            {
              field: 'status',
              label: 'Estado inicial',
              from: null,
              to: 'pending_payment',
            },
          ],
          message:
            'La membresía queda pendiente de pago; el cobro la activa. La persona debe ser cliente de la tienda.',
          domain: 'memberships',
        };
      },
      handler: guard(async (args) => {
        const customer_id = toPositiveInt(args?.customer_id);
        if (customer_id === null) {
          return {
            error: 'customer_id inválido.',
            next_step: 'Toma el id del cliente con find_customer.',
          };
        }
        const plan_id = toPositiveInt(args?.plan_id);
        if (plan_id === null) {
          return {
            error: 'plan_id inválido.',
            next_step: 'Consíguelo con list_membership_plans.',
          };
        }
        const dto: Record<string, any> = { customer_id, plan_id };
        for (const key of ['period_start', 'auto_renew', 'notes']) {
          if (args?.[key] !== undefined && args?.[key] !== null) {
            dto[key] = args[key];
          }
        }
        let created: unknown;
        try {
          created = await deps.membershipsService.create(dto as any);
        } catch (error: any) {
          // 404 = el cliente o el plan no son de esta tienda; nada se creó.
          if (error?.getStatus?.() !== 404) throw error;
          return {
            ...toolFailure(error, 'memberships'),
            next_step:
              'Confirma el cliente con find_customer y el plan con list_membership_plans.',
          };
        }
        const row = created as Record<string, any>;
        return {
          resumen: `Membresía #${row.id ?? '?'} vendida (pending_payment).`,
          membership_id: row.id,
          resultado: projectMembership(row, false),
          ...(await readBack(
            () => deps.membershipsService.findOne(row.id),
            (found) => {
              const saved = projectMembership(
                found as unknown as Record<string, any>,
                false,
              );
              return {
                membership_id: saved.id,
                estado: saved.status,
                cliente: saved.customer?.name ?? saved.customer_id,
                plan: saved.plan?.name ?? saved.plan_id,
                inicio: saved.period_start ?? null,
                fin: saved.period_end ?? null,
              };
            },
            'get_membership',
          )),
        };
      }),
    },

    // ─── checkin_member (WRITE) ──────────────────────────────────
    {
      name: 'checkin_member',
      version: '1',
      domain: 'memberships',
      description:
        'Registra el ingreso de un socio validando su credencial. Úsala para «marca la entrada con este PIN». No la uses para consultar la membresía (get_membership) ni para vender una (sell_membership). Requiere el valor exacto de una credencial activa y una membresía activa y vigente; el plan puede limitar horario, número de ingresos o reingreso. Cada intento queda en la bitácora y, si entra, cuenta en el aforo, por eso pide confirmación. Devuelve si entra o el motivo del rechazo.',
      parameters: {
        type: 'object',
        properties: {
          credential_type: {
            type: 'string',
            enum: [...CREDENTIAL_TYPES],
            description: 'Tipo de credencial: qr, pin o external_ref.',
          },
          credential_value: {
            type: 'string',
            description: 'Valor exacto de la credencial.',
          },
          device_id: {
            type: 'string',
            description: 'ID del lector (opcional).',
          },
        },
        required: ['credential_type', 'credential_value'],
      },
      requiredPermissions: [PERM_ACCESS_CREATE],
      requiresConfirmation: true,
      preview: async (args) => {
        if (
          typeof args?.credential_type !== 'string' ||
          !(CREDENTIAL_TYPES as readonly string[]).includes(
            args.credential_type,
          )
        ) {
          return previewError(
            'Check-in de socio',
            'credential_type debe ser qr, pin o external_ref.',
          );
        }
        if (
          typeof args?.credential_value !== 'string' ||
          !args.credential_value.trim()
        ) {
          return previewError(
            'Check-in de socio',
            'credential_value es obligatorio y debe ser el valor exacto.',
          );
        }
        // Sin llamada al servicio: validar aquí duplicaría el registro de
        // ingreso (el validate escribe bitácora y consume ocupación).
        return {
          status: 'ok',
          target: `Check-in con credencial ${args.credential_type}`,
          changes: [
            {
              field: 'credential_type',
              label: 'Credencial',
              from: null,
              to: args.credential_type,
            },
            { field: 'access', label: 'Ingreso', from: null, to: 'registrado' },
          ],
          message:
            'Valida la credencial y registra el ingreso en la bitácora.',
          domain: 'memberships',
        };
      },
      handler: guard(async (args) => {
        if (
          typeof args?.credential_type !== 'string' ||
          !(CREDENTIAL_TYPES as readonly string[]).includes(
            args.credential_type,
          )
        ) {
          return {
            error: 'credential_type debe ser qr, pin o external_ref.',
            next_step: 'Pregunta qué credencial presentó la persona.',
          };
        }
        if (
          typeof args?.credential_value !== 'string' ||
          !args.credential_value.trim()
        ) {
          return {
            error: 'credential_value es obligatorio.',
            next_step: 'Pide el valor exacto de la credencial.',
          };
        }
        const dto: Record<string, any> = {
          credential_type: args.credential_type,
          credential_value: args.credential_value.trim(),
        };
        if (typeof args?.device_id === 'string' && args.device_id.trim()) {
          dto.device_id = args.device_id.trim();
        }
        // Margen por desfase de reloj entre la app y la base.
        const since = Date.now() - 5_000;
        const result = await deps.membershipAccessService.validate(dto as any);
        const row = result as unknown as Record<string, any>;
        const granted =
          row.granted === true || row.result === 'granted';
        return {
          resumen: granted
            ? `Ingreso concedido (${row.member_name ?? row.customer_name ?? 'socio'}).`
            : `Ingreso denegado: ${row.reason ?? row.result ?? 'sin motivo'}.`,
          granted,
          resultado: {
            result: row.result,
            reason: row.reason,
            customer_id: row.customer_id,
            membership_id: row.membership_id,
            warning: row.warning,
            re_entry_minutes: row.re_entry_minutes,
          },
          // Sin socio identificado no hay bitácora que se pueda atribuir.
          ...(row.customer_id
            ? await readBack(
                async () => {
                  const { data } = await deps.membershipAccessService.listLogs({
                    customer_id: row.customer_id,
                    limit: 1,
                  });
                  // El servicio tolera que la bitácora falle: un registro viejo no cuenta.
                  return data.find(
                    (log) => new Date(log.access_at).getTime() >= since,
                  );
                },
                (log) => ({
                  resultado: log.result,
                  motivo: log.reason ?? null,
                  customer_id: log.customer_id,
                  fecha: log.access_at,
                }),
                'la bitácora de accesos del panel',
              )
            : {}),
        };
      }),
    },
  ];
}
