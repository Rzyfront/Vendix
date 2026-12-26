import { readBack } from './read-back';
import {
  RegisteredTool,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { StoreUserManagementService } from '../../../domains/store/store-users/store-user-management.service';
import { toolFailure } from '../tool-error-guide';
import { pageInfo } from '../tool-page';

/**
 * Familia store-users de Vex (paso 8 del plan vex-agent).
 *
 * Wrappers finos sobre `StoreUserManagementService` (los endpoints
 * `store/users/management*`); sin SQL directo. El scope tenant lo resuelve
 * el servicio.
 *
 * Cadena: list_store_users/get_store_user (lecturas habilitantes) →
 * invite_store_user (crea con rol operativo) → assign_store_user_roles
 * (reemplaza los role_ids). La contraseña temporal la pide el agente al
 * usuario (fuerte: mayúscula, minúscula, número y símbolo) y nunca viaja
 * en el preview ni en el resumen.
 *
 * Permisos verificados en `store-users.controller.ts`.
 */

export interface StoreUserToolDeps {
  storeUserManagementService: StoreUserManagementService;
}

const PERM_READ = 'store:users:read';
const PERM_CREATE = 'store:users:create';
const PERM_UPDATE = 'store:users:update';

const ASSIGNABLE_ROLES = [
  'manager',
  'supervisor',
  'employee',
  'cashier',
  'carrier',
  'waiter',
  'kitchen',
  'receptionist',
  'housekeeper',
] as const;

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
      return JSON.stringify(toolFailure(error, 'store-users'));
    }
  };

function previewError(
  target: string,
  message: string,
  domain = 'store-users',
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

function userLabel(u: Record<string, any>): string {
  const name =
    [u.first_name, u.last_name].filter(Boolean).join(' ').trim() ||
    u.email ||
    `#${u.id}`;
  return `${name} <${u.email ?? 'sin correo'}>`;
}

/** Datos de una persona del equipo; contacto y panel solo a pedido. */
function compactUser(u: Record<string, any>, detail = false) {
  return {
    id: u.id,
    first_name: u.first_name,
    last_name: u.last_name,
    username: u.username,
    state: u.state,
    last_login: u.last_login,
    seller_code: u.seller_code,
    store_user_id: u.store_user_id,
    app_type: u.app_type,
    ...(u.roles
      ? {
          roles: u.roles.map((r: any) => ({
            id: r.id,
            name: r.name,
            scope: r.scope,
          })),
        }
      : {}),
    ...(detail
      ? {
          email: u.email,
          phone: u.phone,
          email_verified: u.email_verified,
          created_at: u.created_at,
          whatsapp_username: u.whatsapp_username,
          panel_ui: u.panel_ui,
        }
      : {}),
  };
}

function isEmail(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
  );
}

export function createStoreUserTools(
  deps: StoreUserToolDeps,
): RegisteredTool[] {
  const userNow = (userId: number) =>
    readBack(
      () => deps.storeUserManagementService.findOne(userId),
      (fresh: any) => ({
        user_id: fresh.id,
        nombre: [fresh.first_name, fresh.last_name].filter(Boolean).join(' '),
        estado: fresh.state ?? null,
        roles: (fresh.roles ?? []).map((r: any) => r.name),
      }),
      'get_store_user',
    );

  return [
    // ─── list_store_users (READ) ─────────────────────────────────
    {
      name: 'list_store_users',
      version: '1',
      domain: 'store-users',
      readOnly: true,
      description:
        'Lista las personas del equipo de la tienda y su estado. Úsala para «quién trabaja aquí» o «busca el usuario de Laura». No la uses para clientes (find_customer) ni para empleados de nómina (list_employees) ni para ver los roles de alguien (get_store_user). No tiene requisitos. Devuelve una página (10 por defecto) con id, nombre, usuario, estado y último ingreso, con el total y si hay más; sin filtro de estado no trae suspendidos ni archivados. Correo y teléfono solo con detail=true.',
      parameters: {
        type: 'object',
        properties: {
          search: { type: 'string', description: 'Nombre o correo a buscar.' },
          role: {
            type: 'string',
            description:
              'Rol (ej. cashier). La lista hoy no filtra por rol: confírmalo con get_store_user.',
          },
          state: { type: 'string', description: 'Estado del usuario.' },
          page: { type: 'number', description: 'Página (por defecto 1).' },
          limit: {
            type: 'number',
            description: 'Cuántos por página (por defecto 10, máximo 100).',
          },
          detail: {
            type: 'boolean',
            description: 'Incluye correo y teléfono (por defecto false).',
          },
        },
      },
      requiredPermissions: [PERM_READ],
      handler: guard(async (args) => {
        const query: Record<string, any> = {
          page: clampPage(args.page),
          limit: clampLimit(args.limit),
        };
        for (const key of ['search', 'role', 'state']) {
          if (typeof args[key] === 'string' && args[key].trim()) {
            query[key] = args[key].trim();
          }
        }
        const result = (await deps.storeUserManagementService.findAll(
          query as any,
        )) as unknown as Record<string, any>;
        const data = (result?.data ?? []).map((u: Record<string, any>) =>
          compactUser(u, args.detail === true),
        );
        const total = Number(result?.meta?.total ?? data.length);
        return {
          summary: `${total} usuarios en total.`,
          data,
          meta: result?.meta,
          ...pageInfo({
            shown: data.length,
            total,
            offset: (query.page - 1) * query.limit,
            next: `page=${query.page + 1}`,
          }),
        };
      }),
    },

    // ─── get_store_user (READ) ───────────────────────────────────
    {
      name: 'get_store_user',
      version: '1',
      domain: 'store-users',
      readOnly: true,
      description:
        'Muestra la ficha de una persona del equipo. Úsala para «qué rol tiene Pedro» o «a qué panel entra Ana». No la uses para buscar por nombre (list_store_users) ni para ver qué permite un rol (get_role_permissions). Requiere su user_id (de list_store_users). Devuelve nombre, usuario, estado, roles con su id y panel asignado; con detail=true, además correo, teléfono y los módulos del panel. Mírala siempre antes de assign_store_user_roles.',
      parameters: {
        type: 'object',
        properties: {
          user_id: { type: 'number', description: 'ID del usuario.' },
          detail: {
            type: 'boolean',
            description:
              'Incluye correo, teléfono y módulos del panel (por defecto false).',
          },
        },
        required: ['user_id'],
      },
      requiredPermissions: [PERM_READ],
      handler: guard(async (args) => {
        const id = toPositiveInt(args.user_id);
        if (id === null) {
          return {
            error: `El id del usuario no es válido: ${String(args.user_id)}.`,
            next_step: 'Consíguelo con list_store_users.',
          };
        }
        const found = await deps.storeUserManagementService.findOne(id);
        return {
          ...compactUser(
            found as unknown as Record<string, any>,
            args.detail === true,
          ),
          ...(args.detail === true
            ? {}
            : {
                detalle_disponible:
                  'Correo, teléfono y módulos del panel: repite con detail=true.',
              }),
        };
      }),
    },

    // ─── invite_store_user (WRITE) ───────────────────────────────
    {
      name: 'invite_store_user',
      version: '1',
      domain: 'store-users',
      description:
        'Crea el usuario de una persona nueva del equipo, activo de una vez. Úsala para «crea un usuario para el nuevo cajero» o «dale acceso a Marta como mesera». No la uses para cambiar roles de quien ya existe (assign_store_user_roles) ni para registrar un empleado en nómina (create_employee) ni un cliente (upsert_customer). Requiere nombres, apellidos, un correo que no use otra cuenta de equipo y contraseña temporal de mínimo 8 caracteres: pídela fuerte (mayúscula, minúscula, número y símbolo). El rol por defecto es employee. Devuelve el id y los datos básicos; la contraseña nunca se muestra.',
      parameters: {
        type: 'object',
        properties: {
          first_name: { type: 'string', description: 'Nombres.' },
          last_name: { type: 'string', description: 'Apellidos.' },
          email: {
            type: 'string',
            description: 'Correo único del usuario.',
          },
          password: {
            type: 'string',
            description:
              'Contraseña temporal fuerte (mayúscula, minúscula, número y símbolo).',
          },
          username: { type: 'string', description: 'Usuario (opcional).' },
          phone: { type: 'string', description: 'Teléfono (opcional).' },
          role: {
            type: 'string',
            enum: [...ASSIGNABLE_ROLES],
            description: 'Rol operativo (por defecto employee).',
          },
        },
        required: ['first_name', 'last_name', 'email', 'password'],
      },
      requiredPermissions: [PERM_CREATE],
      requiresConfirmation: true,
      preview: async (args) => {
        if (typeof args?.first_name !== 'string' || !args.first_name.trim()) {
          return previewError('Invitar usuario', 'Faltan los nombres de la persona.');
        }
        if (typeof args?.last_name !== 'string' || !args.last_name.trim()) {
          return previewError('Invitar usuario', 'Faltan los apellidos de la persona.');
        }
        if (!isEmail(args?.email)) {
          return previewError(
            'Invitar usuario',
            'Falta un correo válido que no use otra cuenta del equipo.',
          );
        }
        if (
          typeof args?.password !== 'string' ||
          args.password.length < 8
        ) {
          return previewError(
            'Invitar usuario',
            'La contraseña temporal debe tener al menos 8 caracteres (pídela con mayúscula, minúscula, número y símbolo).',
          );
        }
        if (
          args?.role !== undefined &&
          !(ASSIGNABLE_ROLES as readonly string[]).includes(args.role)
        ) {
          return previewError(
            'Invitar usuario',
            `El rol debe ser uno de: ${(ASSIGNABLE_ROLES as readonly string[]).join(', ')}.`,
          );
        }
        return {
          status: 'ok',
          target: `Invitar a ${args.first_name.trim()} ${args.last_name.trim()} <${args.email.trim()}>`,
          changes: [
            {
              field: 'email',
              label: 'Correo',
              from: null,
              to: args.email.trim(),
            },
            {
              field: 'role',
              label: 'Rol',
              from: null,
              to: args?.role ?? 'employee',
            },
            {
              field: 'password',
              label: 'Contraseña',
              from: null,
              to: 'temporal (no se muestra)',
            },
          ],
          message:
            'El usuario nace activo; dile la contraseña temporal por un canal seguro.',
          domain: 'store-users',
        };
      },
      handler: guard(async (args) => {
        if (
          typeof args?.first_name !== 'string' ||
          !args.first_name.trim() ||
          typeof args?.last_name !== 'string' ||
          !args.last_name.trim()
        ) {
          return {
            error: 'Faltan los nombres o los apellidos.',
            next_step: 'Pasa el nombre completo del usuario.',
          };
        }
        if (!isEmail(args?.email)) {
          return {
            error: `El correo no es válido: ${String(args?.email)}.`,
            next_step: 'Pasa un correo válido y único.',
          };
        }
        if (typeof args?.password !== 'string' || !args.password) {
          return {
            error: 'Falta la contraseña temporal.',
            next_step: 'Pide una contraseña temporal fuerte al usuario.',
          };
        }
        const dto: Record<string, any> = {
          first_name: args.first_name.trim(),
          last_name: args.last_name.trim(),
          email: args.email.trim(),
          password: args.password,
        };
        for (const key of ['username', 'phone', 'role']) {
          if (args?.[key] !== undefined && args?.[key] !== null) {
            dto[key] =
              typeof args[key] === 'string' ? args[key].trim() : args[key];
          }
        }
        const created = await deps.storeUserManagementService.create(
          dto as any,
        );
        const row = created as unknown as Record<string, any>;
        return {
          resumen: `Usuario ${userLabel({ ...dto, ...row })} creado.`,
          user_id: row.id,
          resultado: compactUser(row),
          ...(await userNow(Number(row.id))),
        };
      }),
    },

    // ─── assign_store_user_roles (WRITE) ─────────────────────────
    {
      name: 'assign_store_user_roles',
      version: '1',
      domain: 'store-users',
      description:
        'Cambia los roles de una persona del equipo: reemplaza todos los que tiene. Úsala para «hazlo supervisor» o «quítale el rol de cajero». No la uses para crear un usuario (invite_store_user) ni para cambiar los permisos de un rol (assign_role_permissions). Requiere el user_id, la lista completa de ids de roles que debe quedar (de list_store_roles) y que tu usuario pueda asignarlos; mira antes los actuales con get_store_user. Devuelve la ficha con los roles que quedaron.',
      parameters: {
        type: 'object',
        properties: {
          user_id: { type: 'number', description: 'ID del usuario.' },
          role_ids: {
            type: 'array',
            items: { type: 'number' },
            description: 'IDs de roles que reemplazan a los actuales.',
          },
        },
        required: ['user_id', 'role_ids'],
      },
      requiredPermissions: [PERM_UPDATE],
      requiresConfirmation: true,
      preview: async (args) => {
        const id = toPositiveInt(args?.user_id);
        if (id === null) {
          return previewError(
            'Asignar roles',
            'Falta saber a qué usuario: consigue su id con list_store_users.',
          );
        }
        if (
          !Array.isArray(args?.role_ids) ||
          args.role_ids.length === 0 ||
          !args.role_ids.every((v: unknown) => toPositiveInt(v) !== null)
        ) {
          return previewError(
            'Asignar roles',
            'Falta la lista de roles que deben quedar: consigue sus ids con list_store_roles.',
          );
        }
        let current = 'actuales';
        let subject = `usuario #${id}`;
        try {
          const found = (await deps.storeUserManagementService.findOne(
            id,
          )) as unknown as Record<string, any>;
          if (found) {
            subject = userLabel(found);
            const roles = found.roles ?? found.store_roles ?? [];
            if (Array.isArray(roles) && roles.length > 0) {
              current = roles
                .map((r: any) => r?.name ?? `#${r?.id}`)
                .join(', ');
            }
          }
        } catch {
          // Sujeto genérico: el handler re-verifica la existencia.
        }
        return {
          status: 'warning',
          target: `Asignar roles a ${subject}`,
          changes: [
            {
              field: 'role_ids',
              label: 'Roles',
              from: current,
              to: args.role_ids.map(Number).join(', '),
            },
          ],
          message: 'Reemplaza los roles actuales; revisa antes de aprobar.',
          domain: 'store-users',
        };
      },
      handler: guard(async (args) => {
        const id = toPositiveInt(args?.user_id);
        if (id === null) {
          return {
            error: 'Falta saber a qué usuario.',
            next_step: 'Consíguelo con list_store_users.',
          };
        }
        if (
          !Array.isArray(args?.role_ids) ||
          args.role_ids.length === 0 ||
          !args.role_ids.every((v: unknown) => toPositiveInt(v) !== null)
        ) {
          return {
            error: 'Falta la lista de roles que deben quedar.',
            next_step: 'Consigue sus ids con list_store_roles.',
          };
        }
        const updated = await deps.storeUserManagementService.updateRoles(
          id,
          { role_ids: args.role_ids.map(Number) } as any,
        );
        const row = updated as unknown as Record<string, any>;
        return {
          resumen: `Roles actualizados para el usuario #${row.id ?? id}.`,
          user_id: row.id ?? id,
          resultado: compactUser(row),
          ...(await userNow(id)),
        };
      }),
    },
  ];
}
