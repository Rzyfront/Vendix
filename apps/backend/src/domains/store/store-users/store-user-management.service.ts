import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { revokeMcpKeysOfUser } from '../integrations/api-keys/api-key.util';
import { DefaultPanelUIService } from '../../../common/services/default-panel-ui.service';
import { mergePanelUiByAppType } from '@common/utils/panel-ui.util';
import { StaffProvisioningService } from '../../../common/services/staff-provisioning.service';
import { UserRoleAssignmentService } from '@common/services/user-role-assignment.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';
import {
  RoleActor,
  buildActiveUserRolesWhere,
  deriveRoleScope,
} from '@common/utils/role-scope.util';
import {
  CreateStoreUserDto,
  UpdateStoreUserDto,
  QueryStoreUsersDto,
  ResetPasswordStoreUserDto,
  UpdateUserRolesDto,
  UpdateUserPanelUIDto,
  SetCarrierTariffDto,
  SetAppTypeDto,
} from './dto';
import * as bcrypt from 'bcryptjs';
import { toTitleCase } from '@common/utils/format.util';
import { emailEquals, normalizeEmail } from '@common/utils/email.util';
import { SAFE_USER_SELECT } from '@common/utils/safe-user-select.util';
import {
  assertStoreWhatsappUsernameFree,
  saveStoreWhatsappUsername,
} from '../customers/store-whatsapp-username';
import { assertSellerCodeFree, saveSellerCode } from '../sellers/seller-code.util';
import { UsernameService } from '@common/services/username.service';
import {
  ADMIN_UNLOCK_RESET_DATA,
  ADMIN_UNLOCK_SELECT,
  AdminPasswordUnlockService,
} from '../../auth/services/admin-password-unlock.service';
import {
  STORE_USERNAME_PATTERN,
  normalizeUsername,
} from '@common/utils/username.util';

@Injectable()
export class StoreUserManagementService {
  constructor(
    private prisma: StorePrismaService,
    private defaultPanelUIService: DefaultPanelUIService,
    private staffProvisioning: StaffProvisioningService,
    private userRoleAssignment: UserRoleAssignmentService,
    private usernames: UsernameService,
    private adminPasswordUnlock: AdminPasswordUnlockService,
  ) {}

  /**
   * QUI-72 — Actor de este dominio: SIEMPRE nivel `store`.
   *
   * Fail-closed en ambos IDs: sin tienda en contexto, una asignación quedaría
   * org-wide y otorgaría el rol en TODAS las tiendas hermanas.
   */
  private buildActor(): RoleActor & {
    organization_id: number;
    store_id: number;
  } {
    const context = RequestContextService.getContext();
    const organization_id = context?.organization_id;
    const store_id = context?.store_id;

    if (!organization_id) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_002);
    }
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_003);
    }

    // QUI-581 — `actor_roles` alimenta la matriz de ASIGNACIÓN (`canAssignRole`):
    // es lo que permite al `owner` de un tenant de tienda única asignar `admin` y
    // `fiscal_supervisor` sin tener panel ORG_ADMIN al que salir.
    return {
      level: 'store',
      organization_id,
      store_id,
      actor_roles: RequestContextService.getRoles(),
    };
  }

  async create(dto: CreateStoreUserDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    const organization_id = context?.organization_id;

    if (!store_id || !organization_id) {
      throw new BadRequestException('Store and organization context required');
    }
    // Antes de cualquier escritura: un rol rechazado no deja usuario a medias.
    const authorizedRole = await this.authorizeInitialRole(dto);

    const email = normalizeEmail(dto.email);

    // A1 (hard check): a staff/owner account must have a globally-unique email.
    // Throws VendixHttpException ORG_USER_002 (409) if a non-customer account
    // already uses this email anywhere in Vendix.
    await this.staffProvisioning.assertEmailAvailableForStaff(email);

    // UX-only guard: also reject if a user with this email is already linked to
    // this store (friendlier message than the generic uniqueness error).
    const existing_user = await this.prisma.users.findFirst({
      where: { email: emailEquals(email) },
    });

    if (existing_user) {
      // Check if already linked to this store
      const existing_store_user = await this.prisma.store_users.findFirst({
        where: { user_id: existing_user.id },
      });

      if (existing_store_user) {
        throw new ConflictException(
          'A user with this email already exists in this store',
        );
      }
    }

    const hashed_password = await bcrypt.hash(dto.password, 10);

    const formatted_first_name = toTitleCase(dto.first_name || '');
    const formatted_last_name = toTitleCase(dto.last_name || '');

    // `users.username` is unique across ALL of Vendix: a typed one must be
    // free (409 USER_USERNAME_TAKEN otherwise); a generated one is unique and
    // fits the 50-char column.
    const requested_username = normalizeUsername(dto.username);
    let username: string;
    if (requested_username) {
      await this.usernames.assertAvailable(requested_username);
      username = requested_username;
    } else {
      const base = [formatted_first_name, formatted_last_name]
        .map((part) =>
          part
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]/g, ''),
        )
        .filter(Boolean)
        .join('_');
      username = await this.usernames.generateUnique(base);
    }

    // Regla de negocio: `app_type` es MANUAL únicamente — asignar el rol
    // `carrier` NO mueve al usuario a la app de reparto (evita dejarlo atrapado
    // por error). Todo usuario nuevo nace en STORE_ADMIN; STORE_DELIVERY se fija después a mano
    // vía PATCH management/:id/app-type (que exige rol carrier).
    const appType: 'STORE_ADMIN' | 'STORE_DELIVERY' = 'STORE_ADMIN';

    // Create the user and provision its staff membership atomically. The
    // StaffProvisioningService handles store_users + user_roles + user_settings
    // (default panel_ui) + users.main_store_id, satisfying CD7 (role +
    // main_store_id were previously missing here).
    const normalized_phone = dto.phone?.trim() ? dto.phone.trim() : null;

    const creation = this.prisma.withoutScope().$transaction(async (tx) => {
      const user = await tx.users.create({
        data: {
          first_name: formatted_first_name,
          last_name: formatted_last_name,
          email,
          username,
          password: hashed_password,
          phone: normalized_phone,
          organization_id,
          state: 'active',
          updated_at: new Date(),
        },
        select: {
          id: true,
          first_name: true,
          last_name: true,
          username: true,
          email: true,
          state: true,
          created_at: true,
        },
      });

      await this.staffProvisioning.provisionStaffMembership(tx, {
        userId: user.id,
        storeId: store_id,
        organizationId: organization_id,
        authorizedRole,
        appType,
        setMainStore: true,
      });
      if (dto.whatsapp_username) {
        await saveStoreWhatsappUsername(tx, store_id, user.id, dto.whatsapp_username);
      }
      if (dto.seller_code) {
        await saveSellerCode(tx, store_id, user.id, dto.seller_code);
      }

      return user;
    });

    // Race safety net: a concurrent create can still hit users_username_key.
    return creation.catch((error: unknown) =>
      this.usernames.rethrowAsConflict(error),
    );
  }

  /**
   * QUI-1276 — Rol con el que nace el usuario: `role_id`, o el rol de sistema
   * llamado `role` (contrato anterior; por defecto `employee`). Ambos pasan por
   * la misma autorización que asignar el rol al editar.
   */
  private async authorizeInitialRole(dto: CreateStoreUserDto) {
    const actor = this.buildActor();
    if (dto.role_id != null) {
      return this.userRoleAssignment.authorizeRoleForNewUser(
        dto.role_id,
        actor,
      );
    }

    const role = await this.prisma.roles.findFirst({
      where: {
        name: dto.role ?? 'employee',
        organization_id: null,
        is_system_role: true,
      },
      select: { id: true },
    });
    if (!role) {
      throw new VendixHttpException(ErrorCodes.AUTH_ROLE_001);
    }
    return this.userRoleAssignment.authorizeRoleForNewUser(role.id, actor);
  }

  async findAll(query: QueryStoreUsersDto) {
    const {
      page = 1,
      limit = 10,
      search,
      state,
      sort_by = 'createdAt',
      sort_order = 'desc',
    } = query;

    const skip = (page - 1) * limit;

    const where: any = {};

    // Build user filter
    const user_filter: any = {};

    if (state) {
      user_filter.state = state;
    } else {
      user_filter.state = { notIn: ['suspended', 'archived'] };
    }

    if (search) {
      user_filter.OR = [
        { first_name: { contains: search, mode: 'insensitive' } },
        { last_name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }

    // Exclude users with "customer" role — they belong to the customers module
    user_filter.user_roles = {
      none: {
        roles: { name: 'customer' },
      },
    };

    where.user = user_filter;

    const [total, data] = await Promise.all([
      this.prisma.store_users.count({ where }),
      this.prisma.store_users.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              username: true,
              email: true,
              phone: true,
              state: true,
              last_login: true,
              created_at: true,
              avatar_url: true,
            },
          },
        },
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
      }),
    ]);

    return {
      data: data.map((item) => ({
        id: item.user.id,
        first_name: item.user.first_name,
        last_name: item.user.last_name,
        username: item.user.username,
        email: item.user.email,
        phone: item.user.phone,
        state: item.user.state,
        last_login: item.user.last_login,
        created_at: item.user.created_at,
        avatar_url: item.user.avatar_url,
        whatsapp_username: item.whatsapp_username ?? null,
        seller_code: item.seller_code ?? null,
        store_user_id: item.id,
      })),
      meta: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(userId: number) {
    // QUI-72: `user_roles` ya tiene dimensión de tienda. Sin este filtro, la
    // ficha de un usuario en la tienda A listaba también los roles que se le
    // asignaron en la tienda B, y al guardar esa misma lista el nivel tienda
    // intentaría reasignar roles que no puede ver (404 ROLE_SCOPE_004).
    // Aplicables aquí = org-wide (`store_id` NULL, heredadas) + las de ESTA
    // tienda. Sin tienda en contexto sólo quedan las org-wide (fail-closed).
    const contextStoreId = RequestContextService.getContext()?.store_id ?? null;

    const store_user = await this.prisma.store_users.findFirst({
      where: { user_id: userId },
      include: {
        user: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            username: true,
            email: true,
            phone: true,
            state: true,
            last_login: true,
            created_at: true,
            avatar_url: true,
            email_verified: true,
            user_roles: {
              where: buildActiveUserRolesWhere(userId, contextStoreId),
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
              },
            },
            user_settings: {
              select: { config: true, app_type: true },
            },
          },
        },
      },
    });

    if (!store_user) {
      throw new NotFoundException('User not found in this store');
    }

    const { user_roles, user_settings, ...userData } = store_user.user;

    // Extract roles from junction table. Se añade el `scope` derivado y el
    // `assignment_store_id` para que el frontend distinga un rol heredado de la
    // organización (no editable desde aquí) de uno propio de la tienda.
    const roles = user_roles
      .filter((ur: any) => ur.roles)
      .map((ur: any) => ({
        ...ur.roles,
        scope: deriveRoleScope(ur.roles),
        assignment_store_id: ur.store_id ?? null,
      }));

    // Merge user's panel_ui with defaults so the frontend sees ALL available keys
    const defaults =
      await this.defaultPanelUIService.generatePanelUI('STORE_ADMIN');
    const defaultPanelUI = defaults.panel_ui; // { ORG_ADMIN: {...}, STORE_ADMIN: {...}, ... }
    const userConfig = user_settings?.config || {};
    const userPanelUI = userConfig.panel_ui || {};

    // Merge: default keys as base, user overrides on top
    const mergedPanelUI: Record<string, Record<string, boolean>> = {};
    for (const appType of Object.keys(defaultPanelUI)) {
      mergedPanelUI[appType] = {
        ...defaultPanelUI[appType],
        ...(userPanelUI[appType] || {}),
      };
    }

    return {
      ...userData,
      store_user_id: store_user.id,
      whatsapp_username: store_user.whatsapp_username ?? null,
      seller_code: store_user.seller_code ?? null,
      roles,
      panel_ui: mergedPanelUI,
      app_type: user_settings?.app_type ?? 'STORE_ADMIN',
    };
  }

  async update(userId: number, dto: UpdateStoreUserDto) {
    // Verify user belongs to this store
    const user = await this.findOne(userId);

    // QUI-1257: `whatsapp_username` belongs to the membership in this store.
    // QUI-1284: y el código de vendedor también.
    const { whatsapp_username, seller_code, ...user_dto } = dto;
    const update_data: any = { ...user_dto, updated_at: new Date() };
    const store_id = RequestContextService.getContext()?.store_id;
    if (whatsapp_username !== undefined && store_id) {
      await assertStoreWhatsappUsernameFree(this.prisma, store_id, userId, whatsapp_username);
    }
    if (seller_code !== undefined && store_id) {
      await assertSellerCodeFree(this.prisma, store_id, userId, seller_code);
    }
    if (typeof dto.email === 'string') {
      const email = normalizeEmail(dto.email);
      update_data.email = email;
      const isCustomer =
        user.roles.length > 0 &&
        user.roles.every((role) => role.name === 'customer');
      if (!isCustomer) {
        await this.staffProvisioning.assertEmailAvailableForStaff(email, {
          excludeUserId: userId,
        });
      }
    }

    if (typeof dto.username === 'string') {
      const username = normalizeUsername(dto.username);
      update_data.username = username;
      // Unchanged username (forms always send it): nothing to check.
      if (username !== user.username) {
        await this.usernames.assertAvailable(username, {
          excludeUserId: userId,
        });
      }
    }

    if (dto.first_name) {
      update_data.first_name = toTitleCase(dto.first_name);
    }
    if (dto.last_name) {
      update_data.last_name = toTitleCase(dto.last_name);
    }
    if (dto.phone !== undefined) {
      const trimmed = dto.phone?.trim();
      update_data.phone = trimmed ? trimmed : null;
    }

    const update = this.prisma.users.update({
      where: { id: userId },
      data: update_data,
      select: {
        id: true,
        first_name: true,
        last_name: true,
        username: true,
        email: true,
        phone: true,
        state: true,
        created_at: true,
      },
    });
    const updated_user = await update.catch((error: unknown) =>
      this.usernames.rethrowAsConflict(error),
    );
    if (whatsapp_username !== undefined && store_id) {
      await saveStoreWhatsappUsername(this.prisma, store_id, userId, whatsapp_username);
    }
    if (seller_code !== undefined && store_id) {
      await saveSellerCode(this.prisma, store_id, userId, seller_code);
    }

    return updated_user;
  }

  /**
   * Live availability for the store create/edit user modals. `excludeUserId`
   * only applies to a user of this store: an outside id is ignored, so the
   * answer never reveals who owns a username in another tenant.
   */
  async checkUsernameAvailability(username: string, excludeUserId?: number) {
    const visible = excludeUserId
      ? await this.prisma.store_users.findFirst({
          where: { user_id: excludeUserId },
          select: { id: true },
        })
      : null;
    return this.usernames.checkAvailability(username, {
      excludeUserId: visible ? excludeUserId : undefined,
      pattern: STORE_USERNAME_PATTERN,
    });
  }

  async deactivate(userId: number) {
    await this.findOne(userId);

    return this.prisma.users.update({
      where: { id: userId },
      data: {
        state: 'inactive',
        updated_at: new Date(),
      },
      select: SAFE_USER_SELECT,
    });
  }

  async reactivate(userId: number) {
    await this.findOne(userId);

    return this.prisma.users.update({
      where: { id: userId },
      data: {
        state: 'active',
        updated_at: new Date(),
      },
      select: SAFE_USER_SELECT,
    });
  }

  async resetPassword(userId: number, dto: ResetPasswordStoreUserDto) {
    if (dto.new_password !== dto.confirm_password) {
      throw new BadRequestException('Passwords do not match');
    }

    // Verify user belongs to this store
    await this.findOne(userId);
    const lockBefore = await this.prisma.users.findUnique({
      where: { id: userId },
      select: ADMIN_UNLOCK_SELECT,
    });
    if (!lockBefore) {
      throw new NotFoundException('User not found in this store');
    }

    const hashed_password = await bcrypt.hash(dto.new_password, 10);

    const updated = await this.prisma.users.update({
      where: { id: userId },
      data: {
        password: hashed_password,
        // QUI-1264: la contraseña fijada por un administrador desbloquea.
        ...ADMIN_UNLOCK_RESET_DATA,
        updated_at: new Date(),
      },
      select: SAFE_USER_SELECT,
    });
    await revokeMcpKeysOfUser(this.prisma.withoutScope(), userId);
    await this.adminPasswordUnlock.afterPasswordSet(lockBefore, 'store_users');
    return updated;
  }

  /**
   * QUI-72 — Reemplaza los roles del usuario DENTRO del alcance de esta tienda.
   *
   * Antes escribía `user_roles` a mano y sin `store_id`: el borrado barría las
   * asignaciones del usuario en TODAS las tiendas de la organización y las
   * nuevas nacían org-wide, otorgando el rol también en las tiendas hermanas.
   *
   * Ahora se delega en `UserRoleAssignmentService`, que es el único escritor de
   * `user_roles` en los tres niveles. Ese servicio ya cubre lo que aquí se hacía
   * a mano: preserva los roles núcleo (`owner`/`super_admin`) al borrar y
   * rechaza asignarlos (ROLE_ASSIGN_002), valida visibilidad del rol y
   * pertenencia del usuario, y sólo toca las asignaciones de ESTA tienda — las
   * org-wide son heredadas y se administran desde el nivel organización.
   */
  async updateRoles(userId: number, dto: UpdateUserRolesDto) {
    // Verify user belongs to this store
    await this.findOne(userId);

    await this.userRoleAssignment.replaceUserRoles({
      user_id: userId,
      role_ids: dto.role_ids,
      actor: this.buildActor(),
    });

    // Salvaguarda de reversión (Vendix Repartos): asignar `carrier` YA NO mueve
    // al usuario a STORE_DELIVERY — esa decisión es explícita vía `setAppType`.
    // Aquí sólo SACAMOS: si un carrier "puro" (app_type STORE_DELIVERY y sin rol
    // de alto privilegio) pierde el rol `carrier`, lo devolvemos a STORE_ADMIN
    // para que no quede atrapado en la app de reparto sin ser repartidor.
    await this.revertAppTypeOnCarrierLoss(userId);

    return this.findOne(userId);
  }

  /**
   * Salvaguarda de reversión de `user_settings.app_type` tras un cambio de
   * roles (Vendix Repartos).
   *
   * Regla (sólo SACA, nunca METE):
   * - Asignar/conservar `carrier` NO mueve a `STORE_DELIVERY`. Esa promoción es
   *   explícita mediante el endpoint/servicio `setAppType`.
   * - Quitar `carrier` a un carrier puro (app_type actual `STORE_DELIVERY` y sin
   *   rol de alto privilegio) ⇒ revierte a `STORE_ADMIN`, para que no quede
   *   atrapado en la app de reparto.
   * - En cualquier otro caso, `app_type` se deja intacto.
   */
  private async revertAppTypeOnCarrierLoss(userId: number): Promise<void> {
    const finalRoles = await this.prisma.user_roles.findMany({
      where: { user_id: userId },
      select: { roles: { select: { name: true } } },
    });
    const finalRoleNames = finalRoles.map((r) => r.roles.name.toLowerCase());
    const willHaveCarrier = finalRoleNames.includes('carrier');
    const isHighPrivilege =
      StaffProvisioningService.hasHighPrivilege(finalRoleNames);

    const settings = await this.prisma.user_settings.findFirst({
      where: { user_id: userId },
      select: { app_type: true },
    });

    // Sólo reversión: carrier puro que pierde el rol recupera el panel de tienda.
    let nextAppType: 'STORE_ADMIN' | null = null;
    if (
      !willHaveCarrier &&
      settings?.app_type === 'STORE_DELIVERY' &&
      !isHighPrivilege
    ) {
      nextAppType = 'STORE_ADMIN';
    }

    if (!nextAppType) return;
    if (settings && settings.app_type === nextAppType) return;

    if (settings) {
      await this.prisma.user_settings.update({
        where: { user_id: userId },
        data: { app_type: nextAppType as any, updated_at: new Date() },
      });
    } else {
      // Caso legacy sin user_settings: crear con el app_type derivado.
      const defaultConfig =
        await this.defaultPanelUIService.generatePanelUI(nextAppType);
      await this.prisma.user_settings.create({
        data: {
          user_id: userId,
          app_type: nextAppType as any,
          config: defaultConfig as any,
        },
      });
    }
  }

  /**
   * Vendix Repartos: setea manualmente `user_settings.app_type` de un usuario de
   * tienda (STORE_ADMIN | STORE_DELIVERY). Desacopla el app_type del rol
   * `carrier`: mover a la app de reparto es una acción explícita, no un efecto
   * colateral de asignar el rol.
   *
   * Reglas:
   * - `findOne` valida que el usuario pertenece a la tienda del contexto (404).
   * - `STORE_DELIVERY` sólo es válido si el usuario TIENE el rol `carrier`
   *   (de lo contrario ⇒ BadRequest). No tiene sentido mandar a la app de
   *   reparto a quien no es repartidor.
   * - Upsert por user_id sobre `user_settings.app_type`; el legacy sin fila crea
   *   con el panel_ui por defecto del app_type destino.
   */
  async setAppType(userId: number, dto: SetAppTypeDto) {
    const appType = dto.app_type;

    // Verify user belongs to this store (404 si no pertenece).
    await this.findOne(userId);

    // Guardado en un solo paso (rol + app_type): si el request trae `role_ids`,
    // persistirlos ANTES de validar el app_type. Así la validación de `carrier`
    // evalúa el estado FINAL (roles entrantes) y no el estado previo en DB, y no
    // hace falta guardar el rol en una petición separada. Reutiliza `updateRoles`
    // para conservar los guards de roles inmutables y la reversión carrier.
    if (dto.role_ids) {
      await this.updateRoles(userId, { role_ids: dto.role_ids });
    }

    if (appType === 'STORE_DELIVERY') {
      const carrierRole = await this.prisma.user_roles.findFirst({
        where: { user_id: userId, roles: { name: 'carrier' } },
        select: { role_id: true },
      });
      if (!carrierRole) {
        throw new BadRequestException(
          'Solo un usuario con rol carrier puede acceder a la app de reparto (STORE_DELIVERY)',
        );
      }
    }

    const settings = await this.prisma.user_settings.findFirst({
      where: { user_id: userId },
      select: { app_type: true },
    });

    if (settings) {
      await this.prisma.user_settings.update({
        where: { user_id: userId },
        data: { app_type: appType as any, updated_at: new Date() },
      });
    } else {
      // Caso legacy sin user_settings: crear con el panel_ui del app_type destino.
      const defaultConfig =
        await this.defaultPanelUIService.generatePanelUI(appType);
      await this.prisma.user_settings.create({
        data: {
          user_id: userId,
          app_type: appType as any,
          config: defaultConfig as any,
        },
      });
    }

    return this.findOne(userId);
  }

  async updatePanelUI(userId: number, dto: UpdateUserPanelUIDto) {
    // Verify user belongs to this store
    await this.findOne(userId);

    // Read existing user_settings to preserve preferences
    const existing = await this.prisma.user_settings.findFirst({
      where: { user_id: userId },
    });

    const existingConfig = existing?.config || {};
    // Deep-merge por `app_type`: NO sobrescribir `panel_ui` entero. Este
    // endpoint comparte `user_settings.config.panel_ui` con
    // `organization/users.updateConfiguration`; sobrescribir toda la clave
    // borra la configuración por app que el otro guardó (B.3).
    const newConfig = {
      ...existingConfig,
      panel_ui: mergePanelUiByAppType(existingConfig.panel_ui, dto.panel_ui),
    };

    if (existing) {
      await this.prisma.user_settings.update({
        where: { user_id: userId },
        data: { config: newConfig, updated_at: new Date() },
      });
    } else {
      await this.prisma.user_settings.create({
        data: {
          user_id: userId,
          app_type: 'STORE_ADMIN',
          config: newConfig,
        },
      });
    }

    return this.findOne(userId);
  }

  /**
   * Vendix Repartos (B8): setear la tarifa configurable de un repartidor.
   *
   * MERGE en `user_settings.config` (upsert por user_id): NO sobreescribe el
   * resto del JSON de config, sólo la clave `carrier_tariff`. Dinero SIEMPRE
   * string (nunca float); `currency` fijado a 'COP'. `findOne` valida que el
   * usuario pertenece a la tienda del contexto (lanza 404 si no).
   */
  async setCarrierTariff(userId: number, dto: SetCarrierTariffDto) {
    // Verify user belongs to this store (404 si no pertenece).
    await this.findOne(userId);

    const existing = await this.prisma.user_settings.findFirst({
      where: { user_id: userId },
    });

    const existingConfig = (existing?.config as Record<string, any>) || {};
    const newConfig = {
      ...existingConfig,
      carrier_tariff: {
        mode: dto.mode,
        amount: dto.amount,
        currency: 'COP',
      },
    };

    if (existing) {
      await this.prisma.user_settings.update({
        where: { user_id: userId },
        data: { config: newConfig, updated_at: new Date() },
      });
    } else {
      // Legacy sin user_settings: crear con app_type carrier (STORE_DELIVERY),
      // coherente con que la tarifa es propia del rol de reparto.
      await this.prisma.user_settings.create({
        data: {
          user_id: userId,
          app_type: 'STORE_DELIVERY',
          config: newConfig,
        },
      });
    }

    return this.findOne(userId);
  }

  async getStats() {
    const excludeCustomers = {
      user: {
        user_roles: {
          none: { roles: { name: 'customer' } },
        },
      },
    };

    const [total, activos, inactivos, pendientes] = await Promise.all([
      this.prisma.store_users.count({ where: excludeCustomers }),
      this.prisma.store_users.count({
        where: {
          ...excludeCustomers,
          user: { ...excludeCustomers.user, state: 'active' },
        },
      }),
      this.prisma.store_users.count({
        where: {
          ...excludeCustomers,
          user: { ...excludeCustomers.user, state: 'inactive' },
        },
      }),
      this.prisma.store_users.count({
        where: {
          ...excludeCustomers,
          user: { ...excludeCustomers.user, state: 'pending_verification' },
        },
      }),
    ]);

    return {
      total,
      activos,
      inactivos,
      pendientes,
    };
  }
}
