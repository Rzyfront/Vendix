import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';
import {
  HIDDEN_ROLE_NAMES,
  RoleActor,
  buildRoleVisibilityWhere,
  canAssignRole,
  deriveRoleScope,
  isRoleVisible,
  resolveAssignmentLevel,
} from '@common/utils/role-scope.util';

/**
 * QUI-72 — Servicio ÚNICO de asignación rol↔usuario.
 *
 * El ticket documenta que cada nivel implementaba UNA sola dirección, y una
 * distinta en cada nivel (superadmin sólo usuario→roles, organización sólo
 * roles→usuario, tienda sólo usuario→roles). Al agregar las direcciones que
 * faltan, el riesgo real no es escribir los endpoints sino que cada uno escriba
 * `user_roles` por su cuenta y las dos vistas del mismo dato diverjan.
 *
 * Por eso TODA escritura sobre `user_roles` en los tres niveles pasa por aquí.
 * Los controladores/servicios de dominio aportan el `RoleActor` (nivel + tenant)
 * y este servicio aplica la misma matriz de autorización para todos.
 */

export interface AssignRoleInput {
  user_id: number;
  role_id: number;
  actor: RoleActor;
  /**
   * Tienda en la que aplica la asignación. `undefined` deja que el servicio la
   * derive del actor y del alcance del rol; `null` fuerza asignación org-wide
   * (sólo permitido a niveles organization/superadmin).
   */
  store_id?: number | null;
}

export interface ReplaceUserRolesInput {
  user_id: number;
  role_ids: number[];
  actor: RoleActor;
  store_id?: number | null;
}

type RoleRow = {
  id: number;
  name: string;
  is_system_role: boolean;
  organization_id: number | null;
  store_id: number | null;
};

/** Rol ya autorizado para un actor, con la tienda en la que debe asignarse. */
export interface AuthorizedRole {
  id: number;
  name: string;
  store_id: number | null;
}

@Injectable()
export class UserRoleAssignmentService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  // ===== READ =====

  /**
   * Usuarios asignados a un rol, en el alcance visible para el actor.
   *
   * `options.userWhere` acota además QUÉ usuarios se listan (p. ej. el Super
   * Admin pasa `vendixUserWhere()` para no listar clientes finales). Sin él,
   * el comportamiento es el de siempre.
   */
  async listRoleUsers(
    role_id: number,
    actor: RoleActor,
    options: { userWhere?: Prisma.usersWhereInput } = {},
  ) {
    const role = await this.loadVisibleRole(role_id, actor);

    const actorFilter = this.buildActorAssignmentFilter(actor);
    const assignments = await this.prisma.user_roles.findMany({
      // Con `userWhere` se compone en `AND` y no por spread: el filtro del
      // actor de org/tienda ya usa la clave `users`, y pisarla quitaría el
      // acotamiento por tenant. Sin él, el `where` es el de siempre.
      where: options.userWhere
        ? {
            role_id: role.id,
            AND: [actorFilter, { users: options.userWhere }],
          }
        : { role_id: role.id, ...actorFilter },
      include: {
        users: {
          select: {
            id: true,
            email: true,
            first_name: true,
            last_name: true,
            state: true,
            organization_id: true,
          },
        },
        stores: { select: { id: true, name: true } },
      },
      orderBy: { id: 'asc' },
    });

    return assignments.map((a) => ({
      assignment_id: a.id,
      store_id: a.store_id,
      store_name: a.stores?.name ?? null,
      user: a.users,
    }));
  }

  /** Roles asignados a un usuario, con el `store_id` de cada asignación. */
  async listUserRoles(user_id: number, actor: RoleActor) {
    const assignments = await this.prisma.user_roles.findMany({
      where: {
        user_id,
        ...this.buildActorAssignmentFilter(actor),
      },
      include: {
        roles: {
          select: {
            id: true,
            name: true,
            description: true,
            is_system_role: true,
            organization_id: true,
            store_id: true,
          },
        },
        stores: { select: { id: true, name: true } },
      },
      orderBy: { id: 'asc' },
    });

    return assignments
      .filter((a) => a.roles && isRoleVisible(a.roles, actor))
      .map((a) => ({
        assignment_id: a.id,
        store_id: a.store_id,
        store_name: a.stores?.name ?? null,
        role: a.roles
          ? { ...a.roles, scope: deriveRoleScope(a.roles) }
          : null,
      }));
  }

  // ===== WRITE =====

  async assign(input: AssignRoleInput) {
    const { role, target_store_id } = await this.validateAssignment(input);

    try {
      const created = await this.prisma.user_roles.create({
        data: {
          user_id: input.user_id,
          role_id: role.id,
          store_id: target_store_id,
        },
      });
      return {
        assignment_id: created.id,
        user_id: input.user_id,
        role_id: role.id,
        store_id: created.store_id,
        scope: deriveRoleScope(role),
      };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        // Race: dos requests concurrentes pasan la pre-verificación y ambas
        // llegan al INSERT. El índice único con NULLS NOT DISTINCT hace fallar
        // la segunda; se traduce a 409 en vez de filtrar internals de Prisma.
        throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_005);
      }
      throw err;
    }
  }

  async remove(input: AssignRoleInput) {
    const { target_store_id } = await this.validateAssignment(input, {
      allowExisting: true,
    });

    const existing = await this.prisma.user_roles.findFirst({
      where: {
        user_id: input.user_id,
        role_id: input.role_id,
        store_id: target_store_id,
      },
      select: { id: true },
    });

    if (!existing) {
      throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_004);
    }

    await this.prisma.user_roles.delete({ where: { id: existing.id } });

    return {
      user_id: input.user_id,
      role_id: input.role_id,
      store_id: target_store_id,
      removed: true,
    };
  }

  /**
   * Reemplaza el conjunto de roles de un usuario DENTRO del alcance del actor.
   *
   * Un actor de tienda sólo toca las asignaciones de SU tienda: las org-wide
   * (`store_id = NULL`) son heredadas y sólo se administran desde organización.
   * Sin esta separación, la pantalla de usuarios de una tienda revocaría
   * silenciosamente permisos que el usuario tiene en las tiendas hermanas.
   *
   * QUI-600 — El `deleteMany` acota por DOS ejes, no uno. Al de tienda se suma
   * el de autoridad: sólo se borran las asignaciones de roles que este actor
   * podría volver a crear (`loadManageableRoleIds`). El eje de tienda ya existía;
   * faltaba el de rol, y esa asimetría era una pérdida de datos silenciosa: el
   * frontend descarta del payload los roles que el actor no puede asignar (para
   * no provocar el 403 de `validateAssignment`), pero el borrado los alcanzaba
   * igual. Un `admin` que guardaba la pestaña Roles de un usuario con
   * `fiscal_supervisor` se lo revocaba sin tocarlo ni enterarse.
   *
   * Regla del patrón replace-all: el `where` del borrado debe ser el MISMO
   * predicado con el que se construyó la lista enviada. Si es más ancho, todo lo
   * que quedó fuera de la lista por cualquier motivo se pierde.
   */
  async replaceUserRoles(input: ReplaceUserRolesInput) {
    const scopeStoreId = this.resolveScopeStoreId(input.actor, input.store_id);

    // Validar TODOS los roles antes de escribir nada.
    const validated: Array<{ role: RoleRow; store_id: number | null }> = [];
    for (const role_id of input.role_ids) {
      const { role, target_store_id } = await this.validateAssignment({
        user_id: input.user_id,
        role_id,
        actor: input.actor,
        store_id: scopeStoreId,
      });
      validated.push({ role, store_id: target_store_id });
    }

    const manageableRoleIds = await this.loadManageableRoleIds(input.actor);

    await this.prisma.$transaction(async (tx) => {
      await tx.user_roles.deleteMany({
        where: {
          user_id: input.user_id,
          store_id: scopeStoreId,
          role_id: { in: manageableRoleIds },
        },
      });

      if (validated.length > 0) {
        await tx.user_roles.createMany({
          data: validated.map((v) => ({
            user_id: input.user_id,
            role_id: v.role.id,
            store_id: v.store_id,
          })),
          skipDuplicates: true,
        });
      }
    });

    return this.listUserRoles(input.user_id, input.actor);
  }

  /**
   * Asignación idempotente SIN matriz de autorización.
   *
   * Sólo para rutas de aprovisionamiento del sistema (onboarding, seeds,
   * staff-provisioning) donde no hay un actor humano cuyo nivel validar. Toda
   * ruta expuesta por API debe usar `assign()`.
   *
   * Existe además por una limitación real de Prisma: al incorporar `store_id`
   * (nullable) al unique compuesto, `user_rolesWhereUniqueInput` lo tipa como
   * `number` NO nulo, así que `upsert({ where: { user_id_role_id_store_id } })`
   * NO puede expresar una asignación org-wide. El equivalente correcto es
   * findFirst + create, centralizado aquí.
   *
   * @param client transacción del llamador. Los flujos de aprovisionamiento
   *   (staff-provisioning, onboarding) crean el usuario y su membresía dentro
   *   de una transacción: escribir la asignación con el cliente propio de este
   *   servicio fallaría por FK (el usuario aún no es visible fuera de la tx) o
   *   dejaría la fila huérfana si el llamador hiciera rollback. Si se omite, se
   *   usa el cliente global.
   */
  async ensureAssignmentUnchecked(
    params: {
      user_id: number;
      role_id: number;
      store_id?: number | null;
    },
    client?: Prisma.TransactionClient,
  ) {
    const store_id = params.store_id ?? null;
    const db: any = client ?? this.prisma;

    const existing = await db.user_roles.findFirst({
      where: {
        user_id: params.user_id,
        role_id: params.role_id,
        store_id,
      },
      select: { id: true },
    });

    if (existing) return existing;

    try {
      return await db.user_roles.create({
        data: {
          user_id: params.user_id,
          role_id: params.role_id,
          store_id,
        },
        select: { id: true },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        // Carrera con otro provisioning concurrente: la fila ya existe.
        // OJO: dentro de una transacción abortada esta relectura también
        // fallaría, así que el llamador transaccional debe dejar propagar.
        const raced = await db.user_roles.findFirst({
          where: {
            user_id: params.user_id,
            role_id: params.role_id,
            store_id,
          },
          select: { id: true },
        });
        if (raced) return raced;
      }
      throw err;
    }
  }

  /**
   * QUI-1276 — Autoriza el rol con el que va a NACER un usuario.
   *
   * Misma autorización que `assign`/`replaceUserRoles`, menos la pertenencia del
   * usuario destino: todavía no existe y nace en el tenant del actor. No escribe;
   * el llamador crea usuario y asignación en una sola transacción.
   */
  async authorizeRoleForNewUser(
    role_id: number,
    actor: RoleActor,
  ): Promise<AuthorizedRole> {
    const role = await this.loadAssignableRole(role_id, actor);
    const store_id = await this.resolveTargetStore(role, { actor });
    return { id: role.id, name: role.name, store_id };
  }

  // ===== PRIVATE =====

  /**
   * Alcance de tienda en el que ESCRIBE el actor.
   * - store: siempre su propia tienda, nunca org-wide.
   * - organization/superadmin: lo que pidan (incluido `null` = org-wide).
   */
  private resolveScopeStoreId(
    actor: RoleActor,
    requested?: number | null,
  ): number | null {
    if (actor.level === 'store') {
      if (actor.store_id == null) {
        throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_003);
      }
      if (requested != null && requested !== actor.store_id) {
        throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_007);
      }
      return actor.store_id;
    }
    return requested ?? null;
  }

  /** Restringe las lecturas de `user_roles` al tenant del actor. */
  private buildActorAssignmentFilter(
    actor: RoleActor,
  ): Prisma.user_rolesWhereInput {
    if (actor.level === 'superadmin') return {};

    if (actor.organization_id == null) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_002);
    }

    if (actor.level === 'organization') {
      return { users: { organization_id: actor.organization_id } };
    }

    if (actor.store_id == null) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_003);
    }
    return {
      users: { store_users: { some: { store_id: actor.store_id } } },
      OR: [{ store_id: null }, { store_id: actor.store_id }],
    };
  }

  /**
   * IDs de los roles sobre los que ESTE actor tiene autoridad de asignación:
   * los visibles para su nivel que además pasa la matriz de asignación.
   *
   * Cubre los TRES alcances, así que un rol CREADO por el tenant (organización o
   * tienda) entra igual que uno canónico: `canAssignRole` devuelve `true` para
   * todo lo que no sea `system`, y la pertenencia al tenant ya la garantizó
   * `buildRoleVisibilityWhere`. Es el mismo par de predicados que aplica
   * `validateAssignment` (pasos 1 y 2) — si divergen, el borrado y la creación
   * dejan de ser simétricos y reaparece la pérdida de datos.
   *
   * Fail-closed: si el actor no puede gestionar ningún rol, la lista queda vacía
   * y `role_id: { in: [] }` no borra nada.
   */
  private async loadManageableRoleIds(actor: RoleActor): Promise<number[]> {
    const visible = await this.prisma.roles.findMany({
      where: buildRoleVisibilityWhere(actor),
      select: {
        id: true,
        name: true,
        is_system_role: true,
        organization_id: true,
        store_id: true,
      },
    });

    return visible
      .filter((role) => canAssignRole(role, actor))
      .map((role) => role.id);
  }

  private async loadVisibleRole(
    role_id: number,
    actor: RoleActor,
  ): Promise<RoleRow> {
    const role = await this.prisma.roles.findUnique({
      where: { id: role_id },
      select: {
        id: true,
        name: true,
        is_system_role: true,
        organization_id: true,
        store_id: true,
      },
    });

    if (!role || !isRoleVisible(role, actor)) {
      // Mismo 404 para "no existe" y "no visible": distinguirlos permitiría
      // enumerar roles de otros tenants por ID (IDOR de lectura).
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_004);
    }

    return role;
  }

  private async validateAssignment(
    input: AssignRoleInput,
    options: { allowExisting?: boolean } = {},
  ): Promise<{ role: RoleRow; target_store_id: number | null }> {
    void options;

    const role = await this.loadAssignableRole(input.role_id, input.actor);

    // 3. El usuario destino debe existir y pertenecer al tenant del actor.
    const user = await this.prisma.users.findUnique({
      where: { id: input.user_id },
      select: {
        id: true,
        organization_id: true,
        store_users: { select: { store_id: true } },
      },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_006);
    }

    if (input.actor.level !== 'superadmin') {
      if (user.organization_id !== input.actor.organization_id) {
        throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_006);
      }
      if (input.actor.level === 'store') {
        const belongs = user.store_users.some(
          (su) => su.store_id === input.actor.store_id,
        );
        if (!belongs) {
          throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_006);
        }
      }
    }

    // 4. El rol de organización sólo se asigna a usuarios de esa organización.
    if (
      role.organization_id != null &&
      user.organization_id !== role.organization_id
    ) {
      throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_001);
    }

    const target_store_id = await this.resolveTargetStore(role, input);

    return { role, target_store_id };
  }

  /**
   * Pasos 1 y 2 de la autorización: el rol es visible para el actor y la matriz
   * de asignación lo permite. No depende del usuario destino.
   */
  private async loadAssignableRole(
    role_id: number,
    actor: RoleActor,
  ): Promise<RoleRow> {
    const role = await this.loadVisibleRole(role_id, actor);

    // 1. Roles núcleo: nunca por API de gestión, sólo por seed/superadmin.
    if (
      HIDDEN_ROLE_NAMES.includes(role.name.toLowerCase()) &&
      actor.level !== 'superadmin'
    ) {
      throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_002);
    }

    // 2. Roles de sistema: sólo los que la matriz de ASIGNACIÓN abre para el nivel
    //    efectivo del actor (QUI-581). Antes se rechazaba TODO `scope === 'system'`,
    //    y como el seed crea los diez roles canónicos con `is_system_role: true,
    //    organization_id: null`, eso bloqueaba el catálogo operativo completo y con
    //    él la gestión de personal. La escalada de privilegios que preocupaba a
    //    QUI-72 la cierra el paso 1 con `HIDDEN_ROLE_NAMES`, no este paso: `owner` y
    //    `super_admin` siguen siendo inasignables para cualquier actor no-superadmin,
    //    incluido un `owner`.
    if (deriveRoleScope(role) === 'system' && !canAssignRole(role, actor)) {
      throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_003, undefined, {
        role: role.name,
        actor_level: actor.level,
        assignment_level: resolveAssignmentLevel(actor),
      });
    }

    return role;
  }

  /** Pasos 5 y 6: tienda en la que queda la asignación, validada contra el tenant. */
  private async resolveTargetStore(
    role: RoleRow,
    input: Pick<AssignRoleInput, 'actor' | 'store_id'>,
  ): Promise<number | null> {
    // 5. Resolver la tienda de la asignación.
    const requested = this.resolveScopeStoreId(input.actor, input.store_id);
    let target_store_id: number | null;

    if (role.store_id != null) {
      // Rol de tienda: la asignación vive forzosamente en ESA tienda.
      if (requested != null && requested !== role.store_id) {
        throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_007);
      }
      target_store_id = role.store_id;
    } else {
      target_store_id = requested;
    }

    // 6. La tienda de la asignación debe pertenecer a la organización del rol.
    if (target_store_id != null) {
      const store = await this.prisma.stores.findUnique({
        where: { id: target_store_id },
        select: { id: true, organization_id: true },
      });
      if (!store) {
        throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_007);
      }
      if (
        role.organization_id != null &&
        store.organization_id !== role.organization_id
      ) {
        throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_007);
      }
      if (
        input.actor.level !== 'superadmin' &&
        store.organization_id !== input.actor.organization_id
      ) {
        throw new VendixHttpException(ErrorCodes.ROLE_ASSIGN_007);
      }
    }

    return target_store_id;
  }
}
