import { readBack } from './read-back';
import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { SettingsService } from '../../../domains/store/settings/settings.service';
import { StoreRolesService } from '../../../domains/store/roles/store-roles.service';
import { FiscalStatusService } from '@common/services/fiscal-status.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { sameNitExplanation } from '../../../domains/store/invoicing/dian-config/same-organization-nit.util';
import {
  SAME_NIT_NEXT_STEP,
  TOOL_ERROR_NEXT_STEPS,
  toolErrorMessage,
  toolFailure,
} from '../tool-error-guide';
import { pageParameters, pageRows } from '../tool-page';

/**
 * Familia settings-admin de Vexi (pasos 7+12, track B). 6 reads P0
 * (`readOnly: true`) + 2 reads P1 (F-89, F-93) + 4 writes con confirmación
 * (F-84, F-86, F-90, F-91).
 *
 * FV0 · Q25/DT-58 (P2 = A): `migrate_fiscal_scope` (F-94) ya no escribe.
 * Migrar el alcance fiscal es una operación de la organización y solo se hace
 * en su panel (`organization/settings/fiscal-scope`); la herramienta solo
 * responde con el error que lleva allí.
 *
 * Contratos que respeta esta familia:
 * - Branding NO editable vía Vexi: `get_store_settings` lo devuelve como una
 *   sección más de lectura; no existe write que lo toque en esta familia.
 * - `update_fiscal_data` NUNCA defaultea `tax_regime`: el patch lleva
 *   exactamente las llaves recibidas; el régimen se deriva de
 *   `tax_responsibilities` en el resolvedor, no en el tool.
 * - `assign_role_permissions` NUNCA otorga `superadmin:*` ni nada fuera de
 *   `store:*`: preview y handler resuelven ids→nombres y rechazan antes de
 *   tocar el service. Solo admin: exige `store:users:update`, que el registry
 *   filtra por permisos del invocante.
 * - Scopes resueltos por `OperatingScopeService`/`FiscalScopeService`, nunca
 *   duplicados en el tool (ver skills `vendix-operating-scope` y
 *   `vendix-fiscal-scope`).
 * - Permisos verificados en controllers: `store:settings:*` en
 *   `settings.controller.ts`, `store:settings:fiscal_status:*` en
 *   `fiscal-status.controller.ts`, `store:users:*` en
 *   `store-roles.controller.ts`.
 * - Cadenas read→write: fiscal-data←F-83(+F-85), wizard←F-85,
 *   roles←F-87/F-88/F-89. Todo handler re-verifica sus
 *   precondiciones: el preview es proyección, no transacción.
 */

export interface SettingsAdminToolDeps {
  settingsService: SettingsService;
  fiscalStatusService: FiscalStatusService;
  rolesService: StoreRolesService;
  fiscalScopeService: FiscalScopeService;
  operatingScopeService: OperatingScopeService;
}

/** Explica un NIT repetido entre tiendas; si no se puede leer, no estorba. */
async function sameNitNotice(
  deps: SettingsAdminToolDeps,
  nit: string | null | undefined,
): Promise<string | null> {
  if (!nit) return null;
  try {
    const check = await deps.settingsService.checkFiscalNit(nit);
    return check.in_use ? sameNitExplanation(check.store_name) : null;
  } catch {
    return null;
  }
}

const PERM_SETTINGS_READ = 'store:settings:read';
const PERM_FISCAL_DATA_READ = 'store:settings:fiscal_data:read';
const PERM_FISCAL_DATA_WRITE = 'store:settings:fiscal_data:write';
const PERM_FISCAL_STATUS_READ = 'store:settings:fiscal_status:read';
const PERM_FISCAL_STATUS_WRITE = 'store:settings:fiscal_status:write';
const PERM_USERS_READ = 'store:users:read';
const PERM_USERS_UPDATE = 'store:users:update';

/**
 * Secciones de primer nivel de `StoreSettings`
 * (`store-settings.interface.ts`). `_schema_version` se excluye: es
 * versionado interno del migrador, no configuración consultable.
 */
const SETTINGS_SECTIONS = [
  'branding',
  'fonts',
  'publication',
  'ecommerce',
  'panel_ui',
  'accounting_flows',
  'module_flows',
  'fiscal_status',
  'fiscal_data',
  'invoicing',
  'services',
  'reservations',
  'availability',
  'operations',
  'dispatch',
  'restaurant',
  'membership',
  'vexi',
  'promotions',
  'general',
  'inventory',
  'checkout',
  'notifications',
  'pos',
  'receipts',
  'app',
] as const;

const FISCAL_AREAS = ['invoicing', 'accounting', 'payroll'] as const;
type FiscalArea = (typeof FISCAL_AREAS)[number];

const isFiscalArea = (value: unknown): value is FiscalArea =>
  typeof value === 'string' &&
  (FISCAL_AREAS as readonly string[]).includes(value);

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
      return JSON.stringify(toolFailure(error, 'settings-admin'));
    }
  };

function previewError(
  target: string,
  message: string,
  domain: string,
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

/** FV0 · TV0.9 (P2 = A): what the store sees when the organization owns its fiscal identity. */
export const FISCAL_DATA_OWNED_BY_ORGANIZATION =
  'La identidad fiscal de esta tienda la lleva la organización: desde aquí solo se puede consultar. Cámbiala en el panel de la organización.';

/**
 * FV0 · Q25/DT-58 (P2 = A): migrar el alcance fiscal es una operación de la
 * organización; Vex en la tienda nunca la propone ni la aplica.
 */
export const FISCAL_SCOPE_MIGRATION_ORG_ONLY =
  'Cambiar el alcance fiscal (un NIT por tienda o un NIT para toda la organización) se hace en el panel de la organización: Configuración › Modo fiscal. Desde Vex en la tienda no se puede cambiar.';

/** Llaves escribibles de `fiscal_data` aceptadas por F-84. */
const FISCAL_DATA_FIELDS = [
  'nit',
  'nit_dv',
  'tax_id',
  'tax_id_dv',
  'nit_type',
  'legal_name',
  'person_type',
  'tax_regime',
  'ciiu',
  'fiscal_address',
  'country',
  'department',
  'city',
  'tax_responsibilities',
  'vat_periodicity',
  'tax_scheme',
  'is_withholding_agent',
  'is_self_withholder',
  'municipality_code',
  'ciiu_code',
] as const;

const FISCAL_DATA_LABELS: Record<string, string> = {
  nit: 'NIT',
  nit_dv: 'Dígito de verificación',
  tax_id: 'NIT',
  tax_id_dv: 'Dígito de verificación',
  nit_type: 'Tipo de documento',
  legal_name: 'Razón social',
  person_type: 'Tipo de persona',
  tax_regime: 'Régimen tributario',
  ciiu: 'CIIU',
  fiscal_address: 'Dirección fiscal',
  country: 'País',
  department: 'Departamento',
  city: 'Ciudad',
  tax_responsibilities: 'Responsabilidades',
  vat_periodicity: 'Periodicidad de IVA',
  tax_scheme: 'Esquema tributario DIAN',
  is_withholding_agent: 'Agente retenedor',
  is_self_withholder: 'Autorretenedor',
  municipality_code: 'Código de municipio',
  ciiu_code: 'Código CIIU',
};

const FISCAL_AREA_LABELS: Record<FiscalArea, string> = {
  invoicing: 'Facturación',
  accounting: 'Contabilidad',
  payroll: 'Nómina',
};

/**
 * Extrae el patch fiscal de los args: solo llaves conocidas y definidas.
 * NUNCA inyecta `tax_regime` ni ningún otro default: lo ausente sigue
 * ausente y el resolvedor deriva el régimen de `tax_responsibilities`.
 */
function extractFiscalPatch(
  args: Record<string, any>,
): Record<string, unknown> | null {
  const known = new Set<string>(FISCAL_DATA_FIELDS);
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if (value !== undefined && known.has(key)) patch[key] = value;
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

function formatFiscalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.join(', ') || '(vacío)';
  if (value === null || value === undefined || value === '') return '(vacío)';
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  return value;
}

function isValidRoleId(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && (value as number) > 0
  );
}

/** Claves cuyo valor de texto nunca se devuelve. */
const SECRET_KEY = /(api_?key|secret|token|password|private_?key|certificate)/i;
/** Datos de contacto y cuentas: solo con `detail=true`. */
const CONTACT_KEY =
  /(^|_)(email|emails|phone|phones|account_number|iban|card_number)$/i;

function isText(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    (Array.isArray(value) && value.some((v) => typeof v === 'string'))
  );
}

function redactSettings(value: unknown, detail: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactSettings(item, detail));
  }
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const hidden =
      isText(item) &&
      (SECRET_KEY.test(key) || (!detail && CONTACT_KEY.test(key)));
    if (!hidden) out[key] = redactSettings(item, detail);
  }
  return out;
}

const ROLE_USERS_CAP = 50;

/** Estado y pasos de las áreas iniciadas, sin los datos internos del asistente. */
function compactWizardResult(result: unknown, areas: unknown): unknown {
  const read = result as Record<string, any> | null | undefined;
  if (!read?.fiscal_status) return read ?? null;
  const block = read.fiscal_status;
  const selected: Record<string, unknown> = {};
  for (const area of areas as FiscalArea[]) {
    const current = block[area];
    if (!current) continue;
    selected[area] = {
      state: current.state,
      current_step: current.wizard?.current_step ?? null,
      step_sequence: current.wizard?.step_sequence ?? [],
    };
  }
  return {
    organization_id: read.organization_id,
    store_id: read.store_id,
    fiscal_status: selected,
  };
}

function parseIdArray(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const ids = value.map((v) => Number(v));
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) return null;
  return [...new Set(ids)];
}

export function createSettingsAdminTools(
  deps: SettingsAdminToolDeps,
): RegisteredTool[] {
  function requireOrganizationId(context: ToolExecutionContext) {
    if (!context.organization_id) {
      return {
        error:
          'Sin organización en contexto: el estado fiscal se consulta siempre dentro de una sesión autenticada.',
        next_step:
          'Reintenta dentro de una sesión de tienda autenticada; el alcance fiscal se deriva de su organización.',
      };
    }
    return null;
  }

  return [
    // ─── F-82: get_store_settings ──────────────────────────────────
    {
      name: 'get_store_settings',
      version: '1',
      domain: 'settings-admin',
      readOnly: true,
      description:
        'Muestra la configuración de la tienda por secciones. Úsala para «cómo está configurado el POS» o «qué colores tiene mi tienda». No la uses para la identidad fiscal (get_fiscal_data) ni para los datos básicos del negocio (get_business_snapshot). No tiene requisitos. Devuelve la sección general y la lista de las demás; con sections, las pedidas; con detail=true, todas, con correos y teléfonos. Las claves y contraseñas nunca salen. El diseño de marca es solo lectura: no lo edites por aquí. Míralo antes de explicar cómo se comporta la tienda. El check-in de hotel no se activa en la configuración: se hace en Recepción, con la reserva confirmada y el titular registrado en Huéspedes.',
      parameters: {
        type: 'object',
        properties: {
          sections: {
            type: 'array',
            items: { type: 'string', enum: [...SETTINGS_SECTIONS] },
            description:
              'Secciones a devolver. Por defecto solo general (todas con detail=true).',
          },
          detail: {
            type: 'boolean',
            description:
              'Incluye todas las secciones, correos y teléfonos (por defecto false).',
          },
        },
      },
      requiredPermissions: [PERM_SETTINGS_READ],
      handler: guard(async (args) => {
        const requested: unknown = args.sections;
        if (requested !== undefined && requested !== null) {
          if (!Array.isArray(requested) || requested.length === 0) {
            return {
              error: 'El parámetro sections debe ser un arreglo no vacío.',
              next_step: `Pide solo secciones válidas: ${SETTINGS_SECTIONS.join(', ')}.`,
            };
          }
          const valid = new Set<string>(SETTINGS_SECTIONS);
          const unknownSections = requested.filter(
            (s) => typeof s !== 'string' || !valid.has(s),
          );
          if (unknownSections.length > 0) {
            return {
              error: `Secciones desconocidas: ${unknownSections.join(', ')}.`,
              next_step: `Pide solo secciones válidas: ${SETTINGS_SECTIONS.join(', ')}.`,
            };
          }
        }
        const settings = (await deps.settingsService.getSettings()) as unknown as Record<
          string,
          unknown
        >;
        const detail = args.detail === true;
        const all = requested === undefined || requested === null;
        const sections = all
          ? detail
            ? Object.keys(settings)
            : ['general']
          : (requested as string[]);
        const filtered: Record<string, unknown> = {};
        for (const section of sections) {
          filtered[section] = redactSettings(settings[section] ?? null, detail);
        }
        if (!all || detail) return { settings: filtered };
        return {
          settings: filtered,
          sections_available: SETTINGS_SECTIONS.filter((s) => s in settings),
          aviso:
            'Solo se muestra la sección general. Pide otras con sections, o todas con detail=true.',
        };
      }),
    },

    // ─── F-83: get_fiscal_data ─────────────────────────────────────
    {
      name: 'get_fiscal_data',
      version: '1',
      domain: 'settings-admin',
      readOnly: true,
      description:
        'Muestra la identidad fiscal: NIT, razón social, dirección fiscal, responsabilidades, régimen y CIIU. Úsala para «cuál es mi NIT» o «qué responsabilidades tengo». No la uses para saber si cada área está activa (get_fiscal_status) ni para si se factura por tienda o consolidado (get_operating_scope). No tiene requisitos. Devuelve los datos de la organización si factura con un solo NIT; si no, los de la tienda. Míralo antes de explicar cualquier cifra fiscal.',
      parameters: {
        type: 'object',
        properties: {},
      },
      requiredPermissions: [PERM_FISCAL_DATA_READ],
      handler: guard(async (_args, context) => {
        const fiscal_data = await deps.settingsService.getFiscalData();
        const shared = await sameNitNotice(deps, fiscal_data?.nit);
        return {
          organization_id: context.organization_id ?? null,
          store_id: context.store_id ?? null,
          fiscal_data: fiscal_data ?? null,
          ...(shared
            ? { nit_en_otra_tienda: shared, next_step: SAME_NIT_NEXT_STEP }
            : {}),
        };
      }),
    },

    // ─── F-85: get_fiscal_status ───────────────────────────────────
    {
      name: 'get_fiscal_status',
      version: '1',
      domain: 'settings-admin',
      readOnly: true,
      description:
        'Muestra cómo va la activación fiscal de facturación, contabilidad y nómina: inactiva, en proceso, activa o bloqueada. Úsala para «ya estamos activos en facturación». No la uses para el resumen fiscal general (get_fiscal_overview) ni para el NIT (get_fiscal_data). No tiene requisitos. Es la señal confiable de que el trabajo fiscal está hecho; datos a medio llenar no lo son. Míralo antes de proponer cualquier emisión. Devuelve estado, motivos de bloqueo y fechas. Ejemplo: {"area":"invoicing"}',
      parameters: {
        type: 'object',
        properties: {
          area: {
            type: 'string',
            enum: [...FISCAL_AREAS],
            description:
              'Área fiscal a consultar. Omitida devuelve las tres áreas.',
          },
        },
      },
      requiredPermissions: [PERM_FISCAL_STATUS_READ],
      handler: guard(async (args, context) => {
        const missing = requireOrganizationId(context);
        if (missing) return missing;
        if (args.area !== undefined && !isFiscalArea(args.area)) {
          return {
            error: `Área fiscal desconocida: ${String(args.area)}.`,
            next_step: `Pide un área válida: ${FISCAL_AREAS.join(', ')}.`,
          };
        }
        const read = await deps.fiscalStatusService.read(
          context.organization_id as number,
          context.store_id ?? null,
        );
        const project = (block: Record<string, any>) => {
          const areas: Record<string, unknown> = {};
          for (const area of FISCAL_AREAS) {
            if (args.area !== undefined && area !== args.area) continue;
            const a = block?.[area] ?? {};
            areas[area] = {
              state: a.state ?? 'INACTIVE',
              locked_reasons: a.locked_reasons ?? [],
              activated_at: a.activated_at ?? null,
              locked_at: a.locked_at ?? null,
            };
          }
          return areas;
        };
        const result: Record<string, unknown> = {
          organization_id: read.organization_id,
          store_id: read.store_id,
          fiscal_scope: read.fiscal_scope,
          areas: project(read.fiscal_status as Record<string, any>),
        };
        if (read.store_statuses) {
          result.store_statuses = read.store_statuses.map((s) => ({
            store_id: s.store_id,
            store_name: s.store_name,
            areas: project(s.fiscal_status as Record<string, any>),
          }));
        }
        return result;
      }),
    },

    // ─── F-87: list_store_roles ────────────────────────────────────
    {
      name: 'list_store_roles',
      version: '1',
      domain: 'settings-admin',
      readOnly: true,
      description:
        'Lista los roles que se ven en la tienda con su alcance y cuántos usuarios tiene cada uno. Úsala para «qué roles hay» o como primer paso de «por qué no veo tal cosa». No la uses para el detalle de un rol (get_role_permissions) ni para listar personas (list_store_users). No tiene requisitos. Devuelve por páginas los roles con su id y cuántos permisos tienen, más los totales por alcance; con detail=true incluye los permisos de cada rol.',
      parameters: {
        type: 'object',
        properties: {
          ...pageParameters(50),
          detail: {
            type: 'boolean',
            description:
              'Incluye los permisos de cada rol (por defecto false).',
          },
        },
      },
      requiredPermissions: [PERM_USERS_READ],
      handler: guard(async (args) => {
        const [roles, stats] = await Promise.all([
          deps.rolesService.findAll(),
          deps.rolesService.getStats(),
        ]);
        const { rows, page } = pageRows(
          roles as Array<Record<string, any>>,
          args,
          50,
        );
        return {
          roles: rows.map((role) => ({
            id: role.id,
            name: role.name,
            description: role.description,
            scope: role.scope,
            is_system_role: role.is_system_role,
            users_count: role._count?.user_roles ?? null,
            permissions_count: role.permissions?.length ?? 0,
            ...(args.detail === true ? { permissions: role.permissions } : {}),
          })),
          stats,
          ...page,
        };
      }),
    },

    // ─── F-88: get_role_permissions ────────────────────────────────
    {
      name: 'get_role_permissions',
      version: '1',
      domain: 'settings-admin',
      readOnly: true,
      description:
        'Muestra qué permite un rol y quién lo tiene. Úsala para «qué puede hacer el Cajero» o «quién es supervisor». No la uses para listar los roles (list_store_roles) ni para ver los permisos que se pueden otorgar (list_available_permissions). Requiere role_id (de list_store_roles). Devuelve el rol, sus permisos por páginas y los usuarios que lo tienen (hasta 50, con total); con detail=true, también sus correos.',
      parameters: {
        type: 'object',
        properties: {
          role_id: {
            type: 'number',
            description: 'ID del rol (ver list_store_roles).',
          },
          include_users: {
            type: 'boolean',
            description:
              'Incluye los usuarios con el rol asignado. Por defecto true.',
          },
          ...pageParameters(100, 200),
          detail: {
            type: 'boolean',
            description: 'Incluye el correo de cada usuario (por defecto false).',
          },
        },
        required: ['role_id'],
      },
      requiredPermissions: [PERM_USERS_READ],
      handler: guard(async (args) => {
        const role_id = Number(args.role_id);
        if (!Number.isInteger(role_id) || role_id <= 0) {
          return {
            error: `role_id inválido: ${String(args.role_id)}.`,
            next_step:
              'Pasa el ID numérico del rol; consíguelo con list_store_roles.',
          };
        }
        const include_users = args.include_users !== false;
        const [role, permissions] = await Promise.all([
          deps.rolesService.findOne(role_id),
          deps.rolesService.getRolePermissions(role_id),
        ]);
        const { rows: labels, page: labelPage } = pageRows(
          role.permissions,
          args,
          100,
          200,
        );
        const { rows: ids, page: idPage } = pageRows(
          permissions.permission_ids,
          args,
          100,
          200,
        );
        const cut = [labelPage, idPage].find((page) => page.has_more);
        const result: Record<string, unknown> = {
          role: {
            id: role.id,
            name: role.name,
            description: role.description,
            scope: role.scope,
            is_system_role: role.is_system_role,
            permissions: labels,
            users_count: role._count?.user_roles ?? null,
          },
          permission_ids: ids,
          total_permissions: permissions.total_permissions,
          ...(cut ?? {}),
        };
        if (include_users) {
          const users = (await deps.rolesService.listRoleUsers(
            role_id,
          )) as Array<Record<string, any>>;
          result.users = users.slice(0, ROLE_USERS_CAP).map((entry) => {
            if (args.detail === true || !entry.user) return entry;
            const { email: _email, ...user } = entry.user;
            return { ...entry, user };
          });
          if (users.length > ROLE_USERS_CAP) {
            result.users_total = users.length;
            result.users_aviso = `Solo se muestran ${ROLE_USERS_CAP} de ${users.length} usuarios.`;
          }
        }
        return result;
      }),
    },

    // ─── F-92: get_fiscal_scope ────────────────────────────────────
    {
      name: 'get_fiscal_scope',
      version: '1',
      domain: 'settings-admin',
      readOnly: true,
      mergedInto: {
        tool: 'get_operating_scope',
        preset: { view: 'fiscal' },
        when: (args) => args.view === 'fiscal',
      },
      description:
        'Dice si cada tienda factura con su propio NIT o la organización con uno solo, y si las tiendas comparten datos. Úsala para «facturamos por tienda o consolidado» antes de explicar reportes por NIT. No la uses para el NIT en sí (get_fiscal_data) ni para cambiarlo (migrate_fiscal_scope). No tiene requisitos. Avisa si la combinación es inválida: tiendas separadas con un solo NIT. Devuelve ambos alcances y su significado.',
      parameters: {
        type: 'object',
        properties: {},
      },
      requiredPermissions: [PERM_SETTINGS_READ],
      handler: guard(async (_args, context) => {
        const missing = requireOrganizationId(context);
        if (missing) return missing;
        const organization_id = context.organization_id as number;
        const [fiscal_scope, operating_scope] = await Promise.all([
          deps.fiscalScopeService.getFiscalScope(organization_id),
          deps.operatingScopeService.getOperatingScope(organization_id),
        ]);
        return {
          organization_id,
          fiscal_scope,
          operating_scope,
          invalid_combination:
            operating_scope === 'STORE' && fiscal_scope === 'ORGANIZATION',
          meaning:
            fiscal_scope === 'ORGANIZATION'
              ? 'La organización factura con un solo NIT consolidado.'
              : 'Cada tienda factura con su propio NIT.',
        };
      }),
    },

    // ─── F-84: update_fiscal_data (write) ────────────────────────────
    {
      name: 'update_fiscal_data',
      version: '1',
      domain: 'settings-admin',
      description:
        'Cambia la identidad fiscal de la tienda: NIT, razón social, dirección, responsabilidades, régimen, CIIU o municipio. Úsala para «cambia mi razón social». No la uses para consultarla (get_fiscal_data) ni para activar un área fiscal (start_fiscal_wizard). Requiere que la tienda lleve su propio NIT: si lo lleva la organización, se cambia en el panel de la organización. Lee antes get_fiscal_data y get_fiscal_status. Envía solo lo que cambia; nunca inventes ni supongas el régimen tributario. Devuelve la identidad guardada.',
      parameters: {
        type: 'object',
        properties: {
          nit: { type: 'string', description: 'NIT sin dígito de verificación.' },
          nit_dv: { type: 'string', description: 'Dígito de verificación.' },
          tax_id: { type: 'string', description: 'Alias de NIT.' },
          tax_id_dv: { type: 'string', description: 'Alias del DV.' },
          nit_type: {
            type: 'string',
            enum: ['NIT', 'CC', 'CE', 'TI', 'PP', 'NIT_EXTRANJERIA'],
          },
          legal_name: { type: 'string', description: 'Razón social.' },
          person_type: { type: 'string', enum: ['NATURAL', 'JURIDICA'] },
          tax_regime: {
            type: 'string',
            enum: ['COMUN', 'SIMPLIFICADO', 'GRAN_CONTRIBUYENTE'],
            description:
              'Solo si el usuario lo declaró explícitamente. Ausente se deja ausente.',
          },
          ciiu: { type: 'string', description: 'Actividad económica CIIU.' },
          fiscal_address: { type: 'string', description: 'Dirección fiscal.' },
          country: { type: 'string', description: 'País.' },
          department: { type: 'string', description: 'Departamento.' },
          city: { type: 'string', description: 'Ciudad.' },
          tax_responsibilities: {
            type: 'array',
            items: { type: 'string' },
            description: 'Códigos RUT, ej. ["O-13", "O-48"].',
          },
          vat_periodicity: {
            type: 'string',
            enum: ['monthly', 'bimonthly', 'four_monthly'],
          },
          tax_scheme: { type: 'string', description: 'Esquema tributario DIAN.' },
          is_withholding_agent: {
            type: 'boolean',
            description: 'Si es agente retenedor.',
          },
          is_self_withholder: {
            type: 'boolean',
            description: 'Si es autorretenedor.',
          },
          municipality_code: {
            type: 'string',
            description: 'Código de municipio.',
          },
          ciiu_code: { type: 'string', description: 'Código CIIU.' },
        },
      },
      requiredPermissions: [PERM_FISCAL_DATA_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      irreversible: true,
      preview: async (args, context) => {
        const patch = extractFiscalPatch(args ?? {});
        if (!patch) {
          return previewError(
            'Identidad fiscal',
            'Sin cambios: pasa al menos un campo fiscal (nit, legal_name, tax_responsibilities, fiscal_address, municipality_code, …).',
            'settings-admin',
          );
        }
        // FV0 · TV0.9 (R7 · RV0.9, P2 = A): under fiscal scope ORGANIZATION the
        // fiscal identity belongs to the organization; the store screen only
        // reads it, so Vex shows the same and never mints a token.
        if (context?.organization_id) {
          const scope = await deps.fiscalScopeService
            .getFiscalScope(context.organization_id)
            .catch(() => null);
          if (scope === 'ORGANIZATION') {
            return previewError(
              'Identidad fiscal',
              FISCAL_DATA_OWNED_BY_ORGANIZATION,
              'settings-admin',
            );
          }
        }
        let current: Record<string, any> = {};
        try {
          current =
            ((await deps.settingsService.getFiscalData()) as Record<
              string,
              any
            >) ?? {};
        } catch (error: any) {
          return previewError(
            'Identidad fiscal',
            `No se pudo leer la identidad actual: ${toolErrorMessage(error)}.`,
            'settings-admin',
          );
        }
        const subject =
          (patch.legal_name as string) ||
          current.legal_name ||
          (patch.nit as string) ||
          (patch.tax_id as string) ||
          current.nit ||
          current.tax_id ||
          'Identidad fiscal';
        const shared = await sameNitNotice(deps, patch.nit as string | undefined);
        return {
          status: shared ? 'warning' : 'ok',
          ...(shared ? { message: shared } : {}),
          target: `Identidad fiscal de ${subject}`,
          changes: Object.entries(patch).map(([field, to]) => ({
            field,
            label: FISCAL_DATA_LABELS[field] ?? field,
            from: formatFiscalValue(current[field]),
            to: formatFiscalValue(to),
          })),
          domain: 'settings-admin',
        };
      },
      handler: guard(async (args) => {
        const patch = extractFiscalPatch(args ?? {});
        if (!patch) {
          return {
            error: 'Sin cambios: pasa al menos un campo fiscal.',
            error_code: 'INVALID_ARGS',
            next_step:
              'Mira los datos actuales con get_fiscal_data y envía los campos a corregir.',
          };
        }
        const fiscal_data = await deps.settingsService.updateFiscalData(patch);
        return {
          updated: true,
          fiscal_data: fiscal_data ?? null,
          ...(await readBack(
            () => deps.settingsService.getFiscalData(),
            (fresh: any) => ({
              datos_fiscales: Object.fromEntries(
                Object.keys(patch).map((key) => [key, fresh[key] ?? null]),
              ),
            }),
            'get_fiscal_data',
          )),
        };
      }),
    },

    // ─── F-86: start_fiscal_wizard (write) ────────────────────────────
    {
      name: 'start_fiscal_wizard',
      version: '1',
      domain: 'settings-admin',
      description:
        'Activa con un asistente fiscal la facturación, la contabilidad o la nómina y las deja en proceso. Úsala para «activa facturación y contabilidad». No la uses para ver cómo va (get_fiscal_status) ni para cambiar el NIT o la razón social (update_fiscal_data). Requiere que el área no esté bloqueada: una con registros fiscales no se reinicia. Lee antes get_fiscal_status. Devuelve el estado y los pasos de las áreas iniciadas.',
      parameters: {
        type: 'object',
        properties: {
          selected_areas: {
            type: 'array',
            items: { type: 'string', enum: [...FISCAL_AREAS] },
            description: 'Áreas a activar. Al menos una.',
          },
        },
        required: ['selected_areas'],
      },
      requiredPermissions: [PERM_FISCAL_STATUS_WRITE],
      requiresConfirmation: true,
      fiscalResponsibility: 'strict',
      irreversible: true,
      preview: async (args, context) => {
        const areas = args?.selected_areas;
        if (!Array.isArray(areas) || areas.length === 0) {
          return previewError(
            'Activación fiscal',
            'Pasa al menos un área: invoicing, accounting, payroll.',
            'settings-admin',
          );
        }
        const unknown = areas.filter((a) => !isFiscalArea(a));
        if (unknown.length > 0) {
          return previewError(
            'Activación fiscal',
            `Áreas desconocidas: ${unknown.join(', ')}.`,
            'settings-admin',
          );
        }
        if (!context.organization_id) {
          return previewError(
            'Activación fiscal',
            'No hay organización en esta sesión: vuelve a entrar a tu tienda para iniciar la activación fiscal.',
            'settings-admin',
          );
        }
        let read: any;
        try {
          read = await deps.fiscalStatusService.read(
            context.organization_id,
            context.store_id ?? null,
          );
        } catch (error: any) {
          return previewError(
            'Activación fiscal',
            `No se pudo leer el estado fiscal: ${toolErrorMessage(error)}.`,
            'settings-admin',
          );
        }
        const locked = (areas as FiscalArea[]).filter(
          (a) => read?.fiscal_status?.[a]?.state === 'LOCKED',
        );
        if (locked.length > 0) {
          return previewError(
            'Activación fiscal',
            `No se puede reiniciar: ${locked.map((a) => FISCAL_AREA_LABELS[a]).join(', ')} está(n) bloqueada(s): ya tienen registros fiscales. Mira el motivo con get_fiscal_status.`,
            'settings-admin',
          );
        }
        const unique = [...new Set(areas as FiscalArea[])];
        return {
          status: 'ok',
          target: `Activación fiscal: ${unique.map((a) => FISCAL_AREA_LABELS[a]).join(', ')}`,
          changes: unique.map((area) => ({
            field: area,
            label: FISCAL_AREA_LABELS[area],
            from: read?.fiscal_status?.[area]?.state ?? 'INACTIVE',
            to: 'WIP',
          })),
          domain: 'settings-admin',
        };
      },
      handler: guard(async (args, context) => {
        const areas = args?.selected_areas;
        if (
          !Array.isArray(areas) ||
          areas.length === 0 ||
          areas.some((a) => !isFiscalArea(a))
        ) {
          return {
            error: 'Áreas inválidas: usa invoicing, accounting y/o payroll.',
            error_code: 'INVALID_ARGS',
            next_step: 'Mira las áreas y su estado con get_fiscal_status.',
          };
        }
        if (!context.organization_id) {
          return {
            error: 'Sin organización en contexto.',
            error_code: 'INVALID_ARGS',
            next_step: 'Reintenta dentro de una sesión autenticada.',
          };
        }
        const read = await deps.fiscalStatusService.read(
          context.organization_id,
          context.store_id ?? null,
        );
        const locked = (areas as FiscalArea[]).filter(
          (a) =>
            (read?.fiscal_status as Record<string, any>)?.[a]?.state ===
            'LOCKED',
        );
        if (locked.length > 0) {
          return {
            error: `No se puede reiniciar, está(n) bloqueada(s): ${locked.map((a) => FISCAL_AREA_LABELS[a]).join(', ')}.`,
            error_code: 'INVALID_ARGS',
            next_step:
              'Un área bloqueada ya tiene registros fiscales y no se reinicia. Mira el motivo con get_fiscal_status.',
          };
        }
        const result = await deps.fiscalStatusService.startWizard({
          organization_id: context.organization_id,
          store_id: context.store_id ?? null,
          selected_areas: [...new Set(areas)] as FiscalArea[],
          changed_by_user_id: context.user_id ?? null,
        });
        return {
          started: true,
          fiscal_status: compactWizardResult(result, args.selected_areas),
          ...(await readBack(
            () =>
              deps.fiscalStatusService.read(
                context.organization_id!,
                context.store_id ?? null,
              ),
            (fresh: any) => ({
              areas: [...new Set(areas as FiscalArea[])].map((area) => ({
                area,
                estado: fresh.fiscal_status[area]?.state ?? null,
                paso_actual:
                  fresh.fiscal_status[area]?.wizard?.current_step ?? null,
              })),
            }),
            'get_fiscal_status',
          )),
        };
      }),
    },

    // ─── F-89: list_available_permissions ─────────────────────────────
    {
      name: 'list_available_permissions',
      version: '1',
      domain: 'settings-admin',
      readOnly: true,
      description:
        'Lista los permisos que se pueden dar a un rol de tienda, con id, nombre y descripción. Úsala para «qué permisos hay de inventario». No la uses para ver los que ya tiene un rol (get_role_permissions) ni para otorgarlos (assign_role_permissions). No tiene requisitos. Acepta search para filtrar por texto. Antes de otorgar permisos, mira el rol con list_store_roles y get_role_permissions y saca aquí los id. Devuelve por páginas, con el total.',
      parameters: {
        type: 'object',
        properties: {
          search: {
            type: 'string',
            description:
              'Filtra por texto en el nombre o la descripción (por defecto todos).',
          },
          ...pageParameters(100, 200),
        },
      },
      requiredPermissions: [PERM_USERS_READ],
      handler: guard(async (args) => {
        const permissions = await deps.rolesService.getAvailablePermissions();
        const term =
          typeof args.search === 'string' ? args.search.trim().toLowerCase() : '';
        const filtered = (permissions as Array<Record<string, any>>).filter(
          (p) =>
            !term ||
            String(p.name ?? '')
              .toLowerCase()
              .includes(term) ||
            String(p.description ?? '')
              .toLowerCase()
              .includes(term),
        );
        const { rows, page } = pageRows(filtered, args, 100, 200);
        return {
          permissions: rows.map((p) => ({
            id: p.id,
            name: p.name,
            description: p.description ?? null,
            path: p.path ?? null,
            method: p.method ?? null,
          })),
          total: filtered.length,
          ...(page.has_more || page.aviso ? page : {}),
        };
      }),
    },

    // ─── F-90: assign_role_permissions (write, solo admin) ─────────────
    {
      name: 'assign_role_permissions',
      version: '1',
      domain: 'settings-admin',
      description:
        'Da más permisos de tienda a un rol. Úsala para «que el rol Mostrador pueda hacer descuentos». No la uses para cambiar los roles de una persona (assign_store_user_roles) ni para crear un rol (create_store_role). Requiere un rol propio de la tienda (los de sistema y organización no se editan) y permisos de editar usuarios. Primero list_store_roles, luego get_role_permissions y list_available_permissions para los id. Solo permisos de tienda: nunca de superadministrador. Devuelve el rol y lo otorgado.',
      parameters: {
        type: 'object',
        properties: {
          role_id: {
            type: 'number',
            description: 'ID del rol (ver list_store_roles).',
          },
          permission_ids: {
            type: 'array',
            items: { type: 'number' },
            description:
              'IDs a otorgar (ver list_available_permissions). Solo store:*.',
          },
        },
        required: ['role_id', 'permission_ids'],
      },
      requiredPermissions: [PERM_USERS_UPDATE],
      requiresConfirmation: true,
      preview: async (args) => {
        const role_id = Number(args?.role_id);
        const permission_ids = parseIdArray(args?.permission_ids);
        if (!isValidRoleId(role_id)) {
          return previewError(
            'Asignar permisos',
            'role_id inválido: consíguelo con list_store_roles.',
            'settings-admin',
          );
        }
        if (!permission_ids) {
          return previewError(
            'Asignar permisos',
            'permission_ids debe ser un arreglo no vacío de IDs numéricos.',
            'settings-admin',
          );
        }
        let role: any;
        let available: Array<Record<string, any>>;
        let current: { permission_ids: number[]; total_permissions: number };
        try {
          [role, available, current] = await Promise.all([
            deps.rolesService.findOne(role_id),
            deps.rolesService.getAvailablePermissions(),
            deps.rolesService.getRolePermissions(role_id),
          ]);
        } catch (error: any) {
          return previewError(
            'Asignar permisos',
            `No se pudo leer el rol o sus permisos: ${toolErrorMessage(error)}.`,
            'settings-admin',
          );
        }
        if (role?.scope && role.scope !== 'store') {
          return previewError(
            `Rol ${role.name ?? role_id}`,
            TOOL_ERROR_NEXT_STEPS.ROLE_SCOPE_001,
            'settings-admin',
          );
        }
        const byId = new Map(
          (available as Array<Record<string, any>>).map((p) => [Number(p.id), p]),
        );
        const unknown = permission_ids.filter((id) => !byId.has(id));
        if (unknown.length > 0) {
          return previewError(
            `Rol ${role?.name ?? role_id}`,
            `IDs no asignables a roles de tienda: ${unknown.join(', ')}. Solo se otorgan permisos store:* activos (ver list_available_permissions); superadmin:* jamás se otorga por esta vía.`,
            'settings-admin',
          );
        }
        const nonStore = permission_ids.filter(
          (id) => !String(byId.get(id)?.name ?? '').startsWith('store:'),
        );
        if (nonStore.length > 0) {
          return previewError(
            `Rol ${role?.name ?? role_id}`,
            `Rechazado: ${nonStore.map((id) => byId.get(id)?.name ?? id).join(', ')} no es store:*. Nunca se otorga superadmin:* ni permisos fuera del espacio de tienda.`,
            'settings-admin',
          );
        }
        const already = new Set(current.permission_ids ?? []);
        const fresh = permission_ids.filter((id) => !already.has(id));
        if (fresh.length === 0) {
          return previewError(
            `Rol ${role?.name ?? role_id}`,
            'El rol ya tiene todos esos permisos: no hay nada que otorgar.',
            'settings-admin',
          );
        }
        return {
          status: 'warning',
          target: `Rol ${role?.name ?? role_id}`,
          changes: [
            {
              field: 'permission_ids',
              label: 'Permisos otorgados',
              from: current.total_permissions ?? already.size,
              to: (current.total_permissions ?? already.size) + fresh.length,
            },
          ],
          message: `Se otorgan: ${fresh.map((id) => byId.get(id)?.name).join(', ')}.`,
          domain: 'settings-admin',
        };
      },
      handler: guard(async (args) => {
        const role_id = Number(args?.role_id);
        const permission_ids = parseIdArray(args?.permission_ids);
        if (!isValidRoleId(role_id) || !permission_ids) {
          return {
            error: 'role_id o permission_ids inválidos.',
            error_code: 'INVALID_ARGS',
            next_step:
              'Consigue los id con list_store_roles y list_available_permissions.',
          };
        }
        const available = (await deps.rolesService.getAvailablePermissions()) as Array<
          Record<string, any>
        >;
        const byId = new Map(available.map((p) => [Number(p.id), p]));
        const rejected = permission_ids.filter(
          (id) =>
            !byId.has(id) || !String(byId.get(id)?.name ?? '').startsWith('store:'),
        );
        if (rejected.length > 0) {
          return {
            error: `Rechazado: ${rejected.join(', ')} no es otorgable (solo store:* activos; superadmin:* jamás).`,
            error_code: 'INVALID_ARGS',
            next_step:
              'Pide solo IDs de list_available_permissions.',
          };
        }
        const updated: unknown = await deps.rolesService.assignPermissions(
          role_id,
          { permission_ids } as any,
        );
        return {
          assigned: true,
          role_id,
          role_name: (updated as any)?.name ?? null,
          permission_ids,
          ...(await readBack(
            () => deps.rolesService.getRolePermissions(role_id),
            (fresh: any) => {
              const saved = new Set<number>(fresh.permission_ids.map(Number));
              const faltantes = permission_ids.filter((id) => !saved.has(id));
              return {
                total_permisos: saved.size,
                confirmados: permission_ids.length - faltantes.length,
                faltantes: faltantes.slice(0, 50),
              };
            },
            'get_role_permissions',
          )),
        };
      }),
    },

    // ─── F-91: create_store_role (write) ───────────────────────────────
    {
      name: 'create_store_role',
      version: '1',
      domain: 'settings-admin',
      description:
        'Crea un rol personalizado de la tienda para sus empleados, sin permisos todavía. Úsala para «crea el rol Mesero». No la uses para darle permisos (assign_role_permissions) ni para asignarlo a una persona (assign_store_user_roles). Requiere un nombre de 2 a 50 caracteres que no exista entre los roles visibles, incluidos los de sistema y heredados (míralos con list_store_roles). Después otorga permisos con assign_role_permissions. Devuelve el rol creado con su id.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Nombre único del rol (2-50 caracteres).',
          },
          description: {
            type: 'string',
            description: 'Descripción del rol.',
          },
        },
        required: ['name'],
      },
      requiredPermissions: [PERM_USERS_UPDATE],
      requiresConfirmation: true,
      preview: async (args) => {
        const name = typeof args?.name === 'string' ? args.name.trim() : '';
        if (name.length < 2 || name.length > 50) {
          return previewError(
            'Crear rol',
            'El nombre del rol debe tener entre 2 y 50 caracteres.',
            'settings-admin',
          );
        }
        let roles: Array<Record<string, any>>;
        try {
          roles = (await deps.rolesService.findAll()) as Array<
            Record<string, any>
          >;
        } catch (error: any) {
          return previewError(
            `Rol ${name}`,
            `No se pudo verificar colisión de nombre: ${toolErrorMessage(error)}.`,
            'settings-admin',
          );
        }
        const collision = roles.find(
          (r) => String(r.name ?? '').toLowerCase() === name.toLowerCase(),
        );
        if (collision) {
          return previewError(
            `Rol ${name}`,
            `Ya existe un rol visible con ese nombre (alcance ${collision.scope ?? 'desconocido'}): los nombres comparten espacio con sistema y heredados.`,
            'settings-admin',
          );
        }
        return {
          status: 'ok',
          target: `Rol ${name}`,
          changes: [
            { field: 'name', label: 'Nombre', from: null, to: name },
            ...(typeof args?.description === 'string' && args.description.trim()
              ? [
                  {
                    field: 'description',
                    label: 'Descripción',
                    from: null,
                    to: args.description.trim(),
                  },
                ]
              : []),
          ],
          message:
            'El rol nace sin permisos: otórgalos con assign_role_permissions.',
          domain: 'settings-admin',
        };
      },
      handler: guard(async (args) => {
        const name = typeof args?.name === 'string' ? args.name.trim() : '';
        if (name.length < 2 || name.length > 50) {
          return {
            error: 'El nombre del rol debe tener entre 2 y 50 caracteres.',
            error_code: 'INVALID_ARGS',
            next_step: 'Reintenta con un nombre válido y único en la tienda.',
          };
        }
        const roles = (await deps.rolesService.findAll()) as Array<
          Record<string, any>
        >;
        if (
          roles.some(
            (r) => String(r.name ?? '').toLowerCase() === name.toLowerCase(),
          )
        ) {
          return {
            error: `Ya existe un rol visible con el nombre "${name}".`,
            error_code: 'INVALID_ARGS',
            next_step: 'Elige otro nombre; revisa los existentes con list_store_roles.',
          };
        }
        const created = await deps.rolesService.create({
          name,
          ...(typeof args?.description === 'string' && args.description.trim()
            ? { description: args.description.trim() }
            : {}),
        } as any);
        return {
          created: true,
          role: {
            id: (created as any)?.id ?? null,
            name: (created as any)?.name ?? name,
            description: (created as any)?.description ?? null,
            scope: (created as any)?.scope ?? null,
          },
          ...(await readBack(
            () => deps.rolesService.findOne(Number((created as any)?.id)),
            (fresh: any) => ({
              id: fresh.id,
              nombre: fresh.name,
              descripcion: fresh.description ?? null,
              alcance: fresh.scope ?? null,
            }),
            'list_store_roles',
          )),
        };
      }),
    },

    // ─── F-93: get_operating_scope ───────────────────────────────────
    {
      name: 'get_operating_scope',
      version: '1',
      domain: 'settings-admin',
      readOnly: true,
      description:
        'Dice si las tiendas de la organización comparten inventario, proveedores y compras o trabajan cada una por su lado, y si facturan con un solo NIT o cada una con el suyo. Úsala para «mis tiendas comparten inventario», «facturamos por tienda o consolidado» o «quiero facturar todo con un solo NIT». No la uses para el NIT en sí (get_fiscal_data). No tiene requisitos. Avisa si la combinación es inválida: tiendas separadas con un solo NIT. Devuelve ambos alcances y su significado. No los cambia: eso se hace en el panel de la organización, en Configuración › Modo fiscal; díselo así a la persona y nunca digas que se cambió.',
      parameters: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: ['operating', 'fiscal'],
            description:
              'Qué alcance explicar: operating (por defecto) o fiscal, el del NIT.',
          },
        },
      },
      requiredPermissions: [PERM_SETTINGS_READ],
      handler: guard(async (_args, context) => {
        const missing = requireOrganizationId(context);
        if (missing) return missing;
        const organization_id = context.organization_id as number;
        const [operating_scope, fiscal_scope] = await Promise.all([
          deps.operatingScopeService.getOperatingScope(organization_id),
          deps.fiscalScopeService.getFiscalScope(organization_id),
        ]);
        return {
          organization_id,
          operating_scope,
          fiscal_scope,
          invalid_combination:
            operating_scope === 'STORE' && fiscal_scope === 'ORGANIZATION',
          meaning:
            operating_scope === 'ORGANIZATION'
              ? 'Las tiendas comparten datos operativos y contables bajo una sola organización.'
              : 'Cada tienda opera aislada: inventario, proveedores, compras y reportes por tienda.',
        };
      }),
    },

    // ─── F-94: migrate_fiscal_scope (FV0 · Q25/DT-58: solo orienta) ─────
    // Migrar el alcance fiscal es de la organización (único lugar:
    // `organization/settings/fiscal-scope.controller.ts`). La herramienta ya
    // no escribe: siempre responde con el error que lleva al panel de la
    // organización, para que Vex lo diga y no lo tome por una capacidad que
    // falta.
    {
      name: 'migrate_fiscal_scope',
      version: '2',
      domain: 'settings-admin',
      readOnly: true,
      orgPanelOnly: true,
      description:
        'Responde cuando piden cambiar de un NIT por tienda a uno consolidado, o al revés: aquí no se puede hacer. Úsala para «quiero facturar todo con un solo NIT». No la uses para consultar el alcance actual (get_operating_scope) ni para cambiar los datos del NIT (update_fiscal_data). Requiere hacerse en el panel de la organización, en Configuración › Modo fiscal, por eso no cambia nada. Devuelve ese aviso: repítelo a la persona; nunca digas que se cambió.',
      parameters: {
        type: 'object',
        properties: {
          target_scope: {
            type: 'string',
            enum: ['STORE', 'ORGANIZATION'],
            description: 'Alcance fiscal que la persona pidió (solo informativo).',
          },
        },
      },
      requiredPermissions: [PERM_SETTINGS_READ],
      handler: async () =>
        JSON.stringify({
          error: FISCAL_SCOPE_MIGRATION_ORG_ONLY,
          next_step:
            'Repite el mensaje a la persona tal cual. Si quiere ver el alcance actual, usa get_operating_scope.',
        }),
    },
  ];
}
