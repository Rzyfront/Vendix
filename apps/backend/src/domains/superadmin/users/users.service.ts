import {
  Injectable,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  CreateUserDto,
  UpdateUserDto,
  UserQueryDto,
} from '../../organization/users/dto';
import { user_state_enum, Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { DefaultPanelUIService } from '../../../common/services/default-panel-ui.service';
import { StaffProvisioningService } from '../../../common/services/staff-provisioning.service';
import { toTitleCase } from '@common/utils/format.util';
import { emailEquals, normalizeEmail } from '@common/utils/email.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { SyncPanelUiDto } from './dto/sync-panel-ui.dto';
import { UsernameService } from '../../../common/services/username.service';
import { normalizeUsername } from '@common/utils/username.util';
import { PRIVILEGED_ROLE_NAMES } from '../../../common/utils/privileged-roles.util';
import { omitUserCredentials } from '@common/utils/safe-user-select.util';
import { AuditAction, AuditService } from '@common/audit/audit.service';
import { LoginLockoutService } from '../../auth/services/login-lockout.service';
import {
  ADMIN_UNLOCK_RESET_DATA,
  AdminPasswordUnlockService,
} from '../../auth/services/admin-password-unlock.service';
import { SuperadminRoleAssignmentService } from '../roles/superadmin-role-assignment.service';
import {
  CUSTOMER_ROLE_NAME,
  vendixUserWhere,
  withVendixUser,
} from '@common/utils/vendix-user.util';

const ELIGIBLE_ROLES = Array.from(PRIVILEGED_ROLE_NAMES);

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly defaultPanelUIService: DefaultPanelUIService,
    private readonly staffProvisioning: StaffProvisioningService,
    private readonly roleAssignments: SuperadminRoleAssignmentService,
    private readonly usernames: UsernameService,
    private readonly loginLockout: LoginLockoutService,
    private readonly audit: AuditService,
    private readonly adminPasswordUnlock: AdminPasswordUnlockService,
  ) {}

  async create(createUserDto: CreateUserDto) {
    const email = normalizeEmail(createUserDto.email);
    // A1: unicidad de email para cuentas staff/owner (no-customer).
    await this.staffProvisioning.assertEmailAvailableForStaff(email);

    if (!createUserDto.organization_id) {
      throw new BadRequestException('organization_id is required');
    }

    // Capturamos en consts locales para preservar el narrowing dentro del
    // callback de $transaction (una property de createUserDto se re-ensancha
    // a `| undefined` al cruzar la frontera de la closure).
    const organizationId = createUserDto.organization_id;
    const mainStoreId = createUserDto.main_store_id;

    // `users.username` es único en todo Vendix: 409 legible si ya existe.
    const username = normalizeUsername(createUserDto.username);
    await this.usernames.assertAvailable(username);

    // Hash password
    const hashedPassword = await bcrypt.hash(createUserDto.password, 10);

    // Convertir nombres a Title Case
    const formatted_first_name = toTitleCase(createUserDto.first_name || '');
    const formatted_last_name = toTitleCase(createUserDto.last_name || '');

    const creation = this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const user = await tx.users.create({
          data: {
            email,
            first_name: formatted_first_name,
            last_name: formatted_last_name,
            username,
            password: hashedPassword,
            organization_id: organizationId,
            state: createUserDto.state,
          },
          include: {
            organizations: true,
            user_roles: {
              include: {
                roles: true,
              },
            },
          },
        });

        if (mainStoreId) {
          // CASO A: usuario CON tienda — provisión atómica de la membresía.
          // El helper crea store_users + user_settings (panel_ui default) +
          // users.main_store_id. NO pasamos roleName: el rol se asigna aparte
          // vía assignRole (que a su vez re-provisiona el vínculo de tienda).
          await this.staffProvisioning.provisionStaffMembership(tx, {
            userId: user.id,
            storeId: mainStoreId,
            organizationId,
            appType: createUserDto.app ?? 'STORE_ADMIN',
            setMainStore: true,
          });
        } else {
          // CD7: usuario sin tienda (p.ej. super_admin) — requiere segundo paso
          // (assignRole + vínculo de tienda). No forzamos store_users.
          const adminConfig = await this.defaultPanelUIService.generatePanelUI(
            createUserDto.app ?? 'ORG_ADMIN',
          );
          await tx.user_settings.create({
            data: {
              user_id: user.id,
              app_type: (createUserDto.app ?? 'ORG_ADMIN') as any,
              config: adminConfig,
            },
          });
        }

        // Credentials never leave; the lockout stays for the unlock screen
        return omitUserCredentials(user);
      },
    );
    // Carrera: un create concurrente aún puede chocar con users_username_key.
    return creation.catch((error: unknown) =>
      this.usernames.rethrowAsConflict(error),
    );
  }

  /** Disponibilidad en vivo para los modales crear/editar de super-admin. */
  checkUsernameAvailability(username: string, excludeUserId?: number) {
    return this.usernames.checkAvailability(username, { excludeUserId });
  }

  async findAll(query: UserQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      state,
      organization_id,
      include_non_production,
    } = query;
    const skip = (page - 1) * Number(limit);

    const filters: Prisma.usersWhereInput = {};

    if (search) {
      filters.OR = [
        { first_name: { contains: search, mode: 'insensitive' } },
        { last_name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (state) {
      filters.state = state;
    }

    if (organization_id) {
      filters.organization_id = organization_id;
    }

    // Filter users by organization mode (exclude demo/test by default)
    if (!include_non_production) {
      filters.organizations = { mode: 'production' };
    }

    // Solo usuarios de Vendix: los clientes finales de las tiendas nunca se
    // listan aquí. `UserQueryDto.role` no se aplica en este listado, así que
    // pedir `role=customer` no abre ninguna puerta hacia ellos.
    const where = withVendixUser(filters);

    const [users, total] = await Promise.all([
      this.prisma.users.findMany({
        where,
        skip,
        take: Number(limit),
        include: {
          organizations: true,
          user_roles: {
            include: {
              roles: true,
            },
          },
        },
        orderBy: {
          created_at: 'desc',
        },
      }),
      this.prisma.users.count({ where }),
    ]);

    // Credentials never leave; the lockout stays for the unlock screen
    const usersWithoutPasswords = users.map((user: any) => {
      return omitUserCredentials(user);
    });

    return {
      data: usersWithoutPasswords,
      meta: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    };
  }

  /**
   * Detalle de un usuario de Vendix. Un cliente final puro (solo rol
   * `customer` o sin roles) responde 404 igual que un id inexistente: el
   * Super Admin no expone clientes de las tiendas por esta puerta.
   */
  async findOne(id: number) {
    const user = await this.prisma.users.findFirst({
      where: withVendixUser({ id }),
      include: {
        organizations: true,
        user_roles: {
          include: {
            roles: {
              include: {
                role_permissions: {
                  include: {
                    permissions: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    // Credentials never leave; the lockout stays for the unlock screen
    return omitUserCredentials(user);
  }

  async update(id: number, updateUserDto: UpdateUserDto) {
    const user = await this.prisma.users.findUnique({
      where: { id },
      include: { user_roles: { include: { roles: true } } },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    // Hash password if it's being updated
    const updateData = { ...updateUserDto };
    if (typeof updateUserDto.email === 'string') {
      const email = normalizeEmail(updateUserDto.email);
      updateData.email = email;
      const isCustomer =
        user.user_roles.length > 0 &&
        user.user_roles.every(
          (assignment) => assignment.roles?.name === 'customer',
        );
      if (!isCustomer) {
        await this.staffProvisioning.assertEmailAvailableForStaff(email, {
          excludeUserId: id,
        });
      }
      // Customers can share an email across organizations, but not within
      // the organization being edited. A casing-only edit is not a new identity.
      if (email !== normalizeEmail(user.email ?? '')) {
        const existingUser = await this.prisma.users.findFirst({
          where: {
            email: emailEquals(email),
            organization_id:
              updateUserDto.organization_id ?? user.organization_id,
            id: { not: id },
          },
        });
        if (existingUser) {
          throw new ConflictException('Email already exists');
        }
      }
    }
    if (typeof updateUserDto.username === 'string') {
      updateData.username = normalizeUsername(updateUserDto.username);
      // Unchanged username (forms always send it): nothing to check.
      if (updateData.username !== user.username) {
        await this.usernames.assertAvailable(updateData.username, {
          excludeUserId: id,
        });
      }
    }
    if (updateUserDto.password) {
      updateData.password = await bcrypt.hash(updateUserDto.password, 10);
    }

    // Filter out fields that don't exist in the users model
    const allowedFields = [
      'first_name',
      'last_name',
      'username',
      'email',
      'password',
      'organization_id',
      'state',
      'failed_login_attempts',
      'locked_until',
    ];

    const sanitizedData: any = {};
    for (const field of allowedFields) {
      if (updateData[field] !== undefined) {
        sanitizedData[field] = updateData[field];
      }
    }
    // QUI-1264: una contraseña fijada por un administrador desbloquea.
    if (sanitizedData.password) {
      Object.assign(sanitizedData, ADMIN_UNLOCK_RESET_DATA);
    }

    const update = this.prisma.users.update({
      where: { id },
      data: sanitizedData,
      include: {
        organizations: true,
        user_roles: {
          include: {
            roles: true,
          },
        },
      },
    });
    const updatedUser = await update.catch((error: unknown) =>
      this.usernames.rethrowAsConflict(error),
    );
    if (sanitizedData.password) {
      await this.adminPasswordUnlock.afterPasswordSet(
        user,
        'superadmin_users',
        updatedUser,
      );
    }

    // Credentials never leave; the lockout stays for the unlock screen
    return omitUserCredentials(updatedUser);
  }

  async remove(id: number) {
    const user = await this.prisma.users.findUnique({
      where: { id },
      include: {
        user_roles: true,
      },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    // Check if user is a super admin
    const hasSuperAdminRole = user.user_roles.some(
      (userRole: any) => userRole.roles?.name === 'super_admin',
    );

    if (hasSuperAdminRole) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_PERM_001);
    }

    // Check if user has important data that shouldn't be deleted
    const [ordersCount, auditLogsCount, ...attendanceCounts] = await Promise.all([
      this.prisma.orders.count({
        where: { customer_id: id },
      }),
      this.prisma.audit_logs.count({
        where: { user_id: id },
      }),
      // QUI-1375: el historial de asistencia nunca se borra.
      this.prisma.attendance_records.count({ where: { user_id: id } }),
      this.prisma.attendance_marks.count({ where: { actor_user_id: id } }),
      this.prisma.attendance_exclusions.count({ where: { user_id: id } }),
      this.prisma.attendance_consents.count({ where: { user_id: id } }),
    ]);

    if (
      ordersCount > 0 ||
      auditLogsCount > 0 ||
      attendanceCounts.some((count) => count > 0)
    ) {
      // Instead of deleting, deactivate the user
      return this.deactivateUser(id);
    }

    // Plant access (`manufacturing_plant_users`, FK RESTRICT to users) is a
    // grant of this user only: it goes away with the user instead of blocking
    // the delete.
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.manufacturing_plant_users.deleteMany({ where: { user_id: id } });
      await tx.users.delete({ where: { id } });
    });

    return { message: 'User deleted successfully' };
  }

  async activateUser(id: number) {
    const user = await this.prisma.users.findUnique({
      where: { id },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    await this.prisma.users.update({
      where: { id },
      data: { state: user_state_enum.active },
    });

    return { message: 'User activated successfully' };
  }

  async deactivateUser(id: number) {
    const user = await this.prisma.users.findUnique({
      where: { id },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    await this.prisma.users.update({
      where: { id },
      data: { state: user_state_enum.inactive },
    });

    return { message: 'User deactivated successfully' };
  }

  /**
   * QUI-72 — Roles asignados al usuario, con el `store_id` de cada asignación.
   *
   * Contrapartida exacta de `GET /superadmin/roles/:id/users`: misma fila de
   * `user_roles` leída desde el otro extremo y por el mismo servicio.
   */
  listUserRoles(userId: number) {
    return this.roleAssignments.listUserRoles(userId);
  }

  /**
   * QUI-72 — Delega la escritura en `SuperadminRoleAssignmentService`.
   *
   * Antes esta ruta hacía su propio INSERT en `user_roles`. Con la dirección
   * rol→usuario recién añadida eso significaría dos escritores del mismo dato
   * con reglas distintas (y ninguno consciente de `store_id`), que es
   * literalmente el riesgo que documenta el ticket.
   */
  async assignRole(
    userId: number,
    roleId: number,
    storeId?: number | null,
  ): Promise<Record<string, unknown>> {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    const assignment = await this.roleAssignments.assign({
      user_id: userId,
      role_id: roleId,
      store_id: storeId,
    });

    // `message` se conserva: el panel de superadmin lo lee tal cual.
    return { message: 'Role assigned successfully', ...assignment };
  }

  async removeRole(
    userId: number,
    roleId: number,
    storeId?: number | null,
  ): Promise<Record<string, unknown>> {
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    const removal = await this.roleAssignments.remove({
      user_id: userId,
      role_id: roleId,
      store_id: storeId,
    });

    return { message: 'Role removed successfully', ...removal };
  }

  async getDashboardStats() {
    const [
      totalUsers,
      activeUsers,
      inactiveUsers,
      pendingUsers,
      suspendedUsers,
      archivedUsers,
      with2FA,
      emailVerified,
      usersByRole,
      recentUsers,
    ] = await Promise.all([
      // Todas las cifras cuentan solo usuarios de Vendix (sin clientes finales).
      // Total users
      this.prisma.users.count({ where: withVendixUser() }),

      // Active users
      this.prisma.users.count({
        where: withVendixUser({ state: user_state_enum.active }),
      }),

      // Inactive users
      this.prisma.users.count({
        where: withVendixUser({ state: user_state_enum.inactive }),
      }),

      // Pending verification users
      this.prisma.users.count({
        where: withVendixUser({
          state: user_state_enum.pending_verification,
        }),
      }),

      // Suspended users
      this.prisma.users.count({
        where: withVendixUser({ state: user_state_enum.suspended }),
      }),

      // Archived users
      this.prisma.users.count({
        where: withVendixUser({ state: user_state_enum.archived }),
      }),

      // Users with 2FA enabled
      this.prisma.users.count({
        where: withVendixUser({ two_factor_enabled: true }),
      }),

      // Users with verified email
      this.prisma.users.count({
        where: withVendixUser({ email_verified: true }),
      }),

      // Group by role: asignaciones de usuarios de Vendix, sin el tramo
      // `customer` (ese segmento sería, por definición, clientes finales).
      this.prisma.user_roles.groupBy({
        by: ['role_id'],
        where: {
          users: vendixUserWhere(),
          roles: { name: { not: CUSTOMER_ROLE_NAME } },
        },
        _count: true,
      }),

      // Recent users
      this.prisma.users.findMany({
        where: withVendixUser(),
        take: 5,
        orderBy: { created_at: 'desc' },
        include: {
          organizations: true,
        },
      }),
    ]);

    // Get role details for usersByRole
    const roleIds = usersByRole.map((item: any) => item.role_id);
    const roles = await this.prisma.roles.findMany({
      where: { id: { in: roleIds } },
      select: { id: true, name: true },
    });

    const usersByRoleWithNames = usersByRole.map((item: any) => {
      const role = roles.find((r: any) => r.id === item.role_id);
      return {
        roleName: role?.name || 'Unknown',
        count: item._count,
      };
    });

    // Credentials never leave; the lockout stays for the unlock screen
    const recentUsersWithoutPasswords = recentUsers.map((user: any) => {
      return omitUserCredentials(user);
    });

    return {
      total_usuarios: totalUsers,
      activos: activeUsers,
      inactivos: inactiveUsers,
      pendientes: pendingUsers,
      suspendidos: suspendedUsers,
      archivados: archivedUsers,
      con_2fa: with2FA,
      email_verificado: emailVerified,
      usersByRole: usersByRoleWithNames,
      recentUsers: recentUsersWithoutPasswords,
    };
  }

  async verifyEmail(id: number) {
    const user = await this.prisma.users.findUnique({
      where: { id },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    const updatedUser = await this.prisma.users.update({
      where: { id },
      data: {
        email_verified: true,
        state:
          user.state === user_state_enum.pending_verification
            ? user_state_enum.active
            : undefined,
      },
      include: {
        organizations: true,
        user_roles: {
          include: {
            roles: true,
          },
        },
      },
    });

    // Credentials never leave; the lockout stays for the unlock screen
    return omitUserCredentials(updatedUser);
  }

  async toggle2FA(id: number, enabled: boolean) {
    const user = await this.prisma.users.findUnique({
      where: { id },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    const updatedUser = await this.prisma.users.update({
      where: { id },
      data: { two_factor_enabled: enabled },
      include: {
        organizations: true,
        user_roles: {
          include: {
            roles: true,
          },
        },
      },
    });

    return omitUserCredentials(updatedUser);
  }

  async unlock(id: number, adminId?: number) {
    const user = await this.prisma.users.findUnique({
      where: { id },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.SUP_ADMIN_USER_001);
    }

    const updatedUser = await this.prisma.users.update({
      where: { id },
      data: {
        locked_until: null,
        failed_login_attempts: 0,
      },
      include: {
        organizations: true,
        user_roles: {
          include: {
            roles: true,
          },
        },
      },
    });

    // QUI-1264: el bloqueo del ingreso se decide por correo, en Redis.
    const loginWasLocked = await this.loginLockout.clearAccount(updatedUser);
    if (
      loginWasLocked ||
      (user.locked_until && user.locked_until > new Date())
    ) {
      await this.audit.logAuth(id, AuditAction.ACCOUNT_UNLOCKED, {
        method: 'superadmin',
        unlocked_by: adminId,
        organization_id: updatedUser.organization_id,
        store_id: updatedUser.main_store_id ?? undefined,
      });
    }

    return omitUserCredentials(updatedUser);
  }

  async previewPanelUISync() {
    // 1. Get current defaults from DefaultPanelUIService
    const defaults =
      await this.defaultPanelUIService.generatePanelUI('STORE_ADMIN');

    // 2. Count eligible users (those with admin/owner roles)
    const eligible_users = await this.prisma.user_settings.findMany({
      where: {
        user: {
          user_roles: {
            some: {
              roles: {
                name: { in: ELIGIBLE_ROLES },
              },
            },
          },
        },
      },
      include: {
        user: {
          select: { id: true, first_name: true, last_name: true, email: true },
        },
      },
    });

    // 3. Calculate how many have outdated configs (missing keys)
    const default_panel_ui = defaults.panel_ui;
    let outdated_count = 0;
    const sample_diff: Record<string, string[]> = {};

    for (const settings of eligible_users) {
      const config = (settings.config as any) || {};
      const user_panel_ui = config.panel_ui || {};
      let has_missing = false;

      for (const app_type of Object.keys(default_panel_ui)) {
        const default_keys = Object.keys(default_panel_ui[app_type] || {});
        const user_keys = Object.keys(user_panel_ui[app_type] || {});
        const missing = default_keys.filter((k) => !user_keys.includes(k));

        if (missing.length > 0) {
          has_missing = true;
          if (!sample_diff[app_type]) sample_diff[app_type] = [];
          // Only track unique missing keys
          for (const m of missing) {
            if (!sample_diff[app_type].includes(m))
              sample_diff[app_type].push(m);
          }
        }
      }
      if (has_missing) outdated_count++;
    }

    return {
      total_eligible: eligible_users.length,
      outdated_count,
      eligible_roles: ELIGIBLE_ROLES,
      default_panel_ui,
      missing_keys_sample: sample_diff,
    };
  }

  async syncPanelUI(
    dto: SyncPanelUiDto,
  ): Promise<{ updated: number; skipped: number; errors: string[] }> {
    const strategy = dto.strategy || 'merge';
    const defaults =
      await this.defaultPanelUIService.generatePanelUI('STORE_ADMIN');
    const default_panel_ui = defaults.panel_ui;

    // Build where clause
    const where: any = {
      user: {
        user_roles: {
          some: {
            roles: {
              name: { in: ELIGIBLE_ROLES },
            },
          },
        },
      },
    };

    // If specific user_ids provided, add filter
    if (dto.user_ids && dto.user_ids.length > 0) {
      where.user_id = { in: dto.user_ids };
    }

    // Get all eligible user_settings
    const settings_list = await this.prisma.user_settings.findMany({
      where,
      include: {
        user: { select: { id: true, email: true } },
      },
    });

    let updated = 0;
    let skipped = 0;
    const errors: string[] = [];

    // Determine which app_types to sync
    const target_app_types =
      dto.app_types && dto.app_types.length > 0
        ? dto.app_types
        : Object.keys(default_panel_ui);

    for (const settings of settings_list) {
      try {
        const config = (settings.config as any) || {};
        const current_panel_ui = config.panel_ui || {};
        let changed = false;

        const new_panel_ui = { ...current_panel_ui };

        for (const app_type of target_app_types) {
          if (!default_panel_ui[app_type]) continue;

          if (strategy === 'replace') {
            new_panel_ui[app_type] = { ...default_panel_ui[app_type] };
            changed = true;
          } else {
            // merge: add missing keys, keep existing values
            const current_app = current_panel_ui[app_type] || {};
            const merged = { ...current_app };

            for (const [key, value] of Object.entries(
              default_panel_ui[app_type],
            )) {
              if (!(key in merged)) {
                merged[key] = value;
                changed = true;
              }
            }

            new_panel_ui[app_type] = merged;
          }
        }

        if (!changed && strategy === 'merge') {
          skipped++;
          continue;
        }

        // Update user_settings
        await this.prisma.user_settings.update({
          where: { id: settings.id },
          data: {
            config: {
              ...config,
              panel_ui: new_panel_ui,
            },
            updated_at: new Date(),
          },
        });

        updated++;
      } catch (error) {
        errors.push(
          `User #${settings.user_id} (${settings.user?.email}): ${error.message}`,
        );
      }
    }

    this.logger.log(
      `Panel UI sync completed: ${updated} updated, ${skipped} skipped, ${errors.length} errors (strategy: ${strategy})`,
    );

    return { updated, skipped, errors };
  }
}
