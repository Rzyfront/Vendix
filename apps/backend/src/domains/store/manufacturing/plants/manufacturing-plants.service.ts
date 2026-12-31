import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { findDefaultPlantId } from './plant-resolution.util';
import {
  assertPlantAccess,
  isPrivilegedCaller,
  plantAccessWhere,
  resolvePlantAccess,
} from './plant-access.util';
import {
  CreateManufacturingPlantDto,
  ManufacturingPlantManagersQueryDto,
  ManufacturingPlantQueryDto,
  UpdateManufacturingPlantDto,
} from '../dto';

/** Orders still waiting for (or in) production: they block deactivating their plant. */
export const OPEN_ORDER_STATUSES = [
  'draft',
  'released',
  'in_progress',
  'partially_completed',
] as const;

const PLANT_INCLUDE = {
  input_location: { select: { id: true, name: true, code: true } },
  output_location: { select: { id: true, name: true, code: true } },
  manager: { select: { id: true, first_name: true, last_name: true } },
  // QUI-1013 fase 2 — people with access to the plant.
  assigned_users: {
    select: { user: { select: { id: true, first_name: true, last_name: true } } },
    orderBy: { user_id: 'asc' },
  },
} satisfies Prisma.manufacturing_plantsInclude;

type PlantUser = { id: number; first_name: string | null; last_name: string | null };

/** `assigned_users` rows → `users` (people with access) + `user_count`. */
function withPlantUsers<T extends { assigned_users?: Array<{ user: PlantUser }> }>(
  plant: T,
): Omit<T, 'assigned_users'> & { users: PlantUser[]; user_count: number } {
  const { assigned_users, ...rest } = plant;
  const users = (assigned_users ?? []).map((a) => a.user);
  return { ...rest, users, user_count: users.length };
}

/** Products a plant can make: produced in batches, or with a live formula. */
const PRODUCIBLE_PRODUCT_WHERE = {
  OR: [
    { is_batch_produced: true },
    { recipes: { some: { is_active: true } } },
  ],
} satisfies Prisma.productsWhereInput;

/** Staff only: a user whose only role is `customer` is never a plant manager. */
const STAFF_USER_WHERE = {
  state: 'active',
  user_roles: { some: { roles: { name: { not: 'customer' } } } },
} satisfies Prisma.usersWhereInput;

/**
 * QUI-1013 — production plants of the store. Each plant consumes inputs from
 * its input location and puts finished goods into its output location. Plants
 * are deactivated, never deleted.
 *
 * Planta por defecto (como la estación por defecto del KDS): produce todo lo
 * que no tiene planta propia (`products.production_plant_id`). Es la activa
 * marcada `is_default` (una sola por tienda, índice único parcial); sin marca,
 * la activa de menor id —y por tanto la única, si solo hay una—. `is_main` se
 * conserva como alias de `is_default` para clientes existentes.
 */
@Injectable()
export class ManufacturingPlantsService {
  constructor(private readonly prisma: StorePrismaService) {}

  private requireStoreId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return store_id;
  }

  // ------------------------------------------------------------------- read
  async findAll(query?: ManufacturingPlantQueryDto) {
    this.requireStoreId();
    // QUI-1013 fase 2: a user assigned to plants only lists those plants.
    const access = await resolvePlantAccess(this.prisma);
    const plants = await this.prisma.manufacturing_plants.findMany({
      where: {
        ...(query?.include_inactive ? {} : { is_active: true }),
        ...plantAccessWhere(access, 'id'),
      },
      orderBy: { id: 'asc' },
      include: {
        ...PLANT_INCLUDE,
        // Productos asignados a la planta (sin archivados), para Configuración.
        _count: {
          select: { products_produced: { where: { state: { not: 'archived' } } } },
        },
      },
    });
    const active = plants.filter((p) => p.is_active);
    const defaultId = (active.find((p) => p.is_default) ?? active[0])?.id ?? null;
    return plants.map(({ _count, ...p }) => ({
      ...withPlantUsers(p),
      is_default: p.id === defaultId,
      is_main: p.id === defaultId,
      product_count: _count?.products_produced ?? 0,
    }));
  }

  async findOne(id: number) {
    const plant = await this.readPlant(id);
    assertPlantAccess(await resolvePlantAccess(this.prisma), plant.id);
    return plant;
  }

  /** The plant with its people, without the access check (callers decide). */
  private async readPlant(id: number) {
    this.requireStoreId();
    const plant = await this.prisma.manufacturing_plants.findFirst({
      where: { id },
      include: PLANT_INCLUDE,
    });
    if (!plant) throw new VendixHttpException(ErrorCodes.MFG_PLANT_NOT_FOUND);
    return withPlantUsers(plant);
  }

  /** Active staff of the store for the "Responsable" picker. */
  async managers(query?: ManufacturingPlantManagersQueryDto) {
    this.requireStoreId();
    const search = query?.search?.trim();
    const rows = await this.prisma.store_users.findMany({
      where: {
        user: {
          ...STAFF_USER_WHERE,
          ...(search && {
            OR: [
              { first_name: { contains: search, mode: 'insensitive' } },
              { last_name: { contains: search, mode: 'insensitive' } },
            ],
          }),
        },
      },
      select: { user: { select: { id: true, first_name: true, last_name: true } } },
      take: query?.limit ?? 50,
      orderBy: { user: { first_name: 'asc' } },
    });
    // store_users is unique per (store, user): one row per person.
    return rows.map((r) => r.user);
  }

  /**
   * QUI-1532 — everything the store produces (batch products, products with a
   * live formula and whatever a plant already has), with the plant that makes
   * each one, for the plant screen.
   */
  async producibleProducts() {
    this.requireStoreId();
    return this.prisma.products.findMany({
      where: {
        OR: [...PRODUCIBLE_PRODUCT_WHERE.OR, { production_plant_id: { not: null } }],
        state: { not: 'archived' },
      },
      select: { id: true, name: true, production_plant_id: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  // ------------------------------------------------------------- validation
  private async assertLocation(location_id: number | null | undefined): Promise<void> {
    if (location_id == null) return;
    const location = await this.prisma.inventory_locations.findFirst({
      where: { id: location_id },
      select: { id: true },
    });
    if (!location) throw new VendixHttpException(ErrorCodes.MFG_INVALID_LOCATION);
  }

  private async assertManager(user_id: number | null | undefined): Promise<void> {
    if (user_id == null) return;
    const member = await this.prisma.store_users.findFirst({
      where: { user_id, user: STAFF_USER_WHERE },
      select: { id: true },
    });
    if (!member) throw new VendixHttpException(ErrorCodes.MFG_PLANT_INVALID_MANAGER);
  }

  /** Every id must be active staff of the store (same rule as the manager). */
  private async assertPlantUsers(user_ids: number[] | undefined): Promise<void> {
    if (!user_ids?.length) return;
    const ids = [...new Set(user_ids)];
    const members = await this.prisma.store_users.findMany({
      where: { user_id: { in: ids }, user: STAFF_USER_WHERE },
      select: { user_id: true },
    });
    const found = new Set(members.map((m) => m.user_id));
    if (ids.some((id) => !found.has(id))) {
      throw new VendixHttpException(ErrorCodes.MFG_PLANT_INVALID_USER);
    }
  }

  /**
   * QUI-1013 r1: only owner/admin assign people to plants. Anyone else (also a
   * user restricted to some plants) may save the plant only with its people
   * unchanged: no self-assignment, no adding or removing others.
   */
  private async assertCanAssignUsers(
    plant_id: number | null,
    user_ids: number[] | undefined,
  ): Promise<void> {
    if (user_ids === undefined || isPrivilegedCaller()) return;
    const wanted = [...new Set(user_ids)].sort((a, b) => a - b);
    const current =
      plant_id == null
        ? []
        : (
            await this.prisma.manufacturing_plant_users.findMany({
              where: { plant_id },
              select: { user_id: true },
            })
          )
            .map((r) => r.user_id)
            .sort((a, b) => a - b);
    const same = wanted.length === current.length && wanted.every((id, i) => id === current[i]);
    if (!same) throw new VendixHttpException(ErrorCodes.MFG_PLANT_USERS_FORBIDDEN);
  }

  /**
   * Replaces the people with access to the plant by `user_ids` (validated
   * before), inside the caller's transaction so the plant and its people are
   * saved together. Removes only this plant's rows that are no longer listed.
   */
  private async replacePlantUsers(
    tx: Prisma.TransactionClient,
    store_id: number,
    plant_id: number,
    user_ids: number[],
  ): Promise<void> {
    const ids = [...new Set(user_ids)];
    const created_by = RequestContextService.getContext()?.user_id ?? null;
    await tx.manufacturing_plant_users.deleteMany({
      where: { store_id, plant_id, user_id: { notIn: ids } },
    });
    if (ids.length > 0) {
      await tx.manufacturing_plant_users.createMany({
        data: ids.map((user_id) => ({ store_id, plant_id, user_id, created_by })),
        skipDuplicates: true,
      });
    }
  }

  /** Names are unique per store, case-insensitively (the DB index is case-sensitive). */
  private async assertUniqueName(name: string, exceptId?: number): Promise<void> {
    const clash = await this.prisma.manufacturing_plants.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        ...(exceptId != null && { NOT: { id: exceptId } }),
      },
      select: { id: true },
    });
    if (clash) throw new VendixHttpException(ErrorCodes.MFG_PLANT_NAME_DUPLICATE);
  }

  /** Codes are stored in upper case, so an exact match is enough. */
  private async assertUniqueCode(
    code: string | null | undefined,
    exceptId?: number,
  ): Promise<void> {
    if (!code) return;
    const clash = await this.prisma.manufacturing_plants.findFirst({
      where: { code, ...(exceptId != null && { NOT: { id: exceptId } }) },
      select: { id: true },
    });
    if (clash) throw new VendixHttpException(ErrorCodes.MFG_PLANT_CODE_DUPLICATE);
  }

  /**
   * Every id must be a product the store makes. The ones the plant already has
   * always pass: a formula switched off later never blocks saving the plant.
   */
  private async assertPlantProducts(
    plant_id: number | null,
    product_ids: number[] | undefined,
  ): Promise<void> {
    if (!product_ids?.length) return;
    const ids = [...new Set(product_ids)];
    const found = await this.prisma.products.count({
      where: {
        id: { in: ids },
        OR: [
          ...PRODUCIBLE_PRODUCT_WHERE.OR,
          ...(plant_id != null ? [{ production_plant_id: plant_id }] : []),
        ],
      },
    });
    if (found !== ids.length) {
      throw new VendixHttpException(ErrorCodes.MFG_PLANT_INVALID_PRODUCT);
    }
  }

  /**
   * Leaves exactly `product_ids` assigned to the plant. The ones taken out go
   * back to the default plant (`production_plant_id` NULL). Archived products
   * are not shown on the screen, so they keep their plant.
   */
  private async replacePlantProducts(
    tx: Prisma.TransactionClient,
    store_id: number,
    plant_id: number,
    product_ids: number[],
  ): Promise<void> {
    const ids = [...new Set(product_ids)];
    await tx.products.updateMany({
      where: {
        store_id,
        production_plant_id: plant_id,
        id: { notIn: ids },
        state: { not: 'archived' },
      },
      data: { production_plant_id: null },
    });
    if (ids.length > 0) {
      await tx.products.updateMany({
        where: { store_id, id: { in: ids } },
        data: { production_plant_id: plant_id },
      });
    }
  }

  private rethrowDuplicate(error: unknown): never {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      // Which unique index: (store_id, code) or (store_id, name).
      if (/_code_key|code\\?"\]/.test(JSON.stringify(error.meta ?? {}))) {
        throw new VendixHttpException(ErrorCodes.MFG_PLANT_CODE_DUPLICATE);
      }
      throw new VendixHttpException(ErrorCodes.MFG_PLANT_NAME_DUPLICATE);
    }
    throw error;
  }

  // ----------------------------------------------------------------- write
  async create(dto: CreateManufacturingPlantDto) {
    const store_id = this.requireStoreId();
    await this.assertUniqueName(dto.name);
    await this.assertUniqueCode(dto.code);
    await this.assertLocation(dto.input_location_id);
    await this.assertLocation(dto.output_location_id);
    await this.assertManager(dto.manager_user_id);
    await this.assertCanAssignUsers(null, dto.user_ids);
    await this.assertPlantUsers(dto.user_ids);
    await this.assertPlantProducts(null, dto.product_ids);

    let createdId: number;
    try {
      // The plant and its people commit together. The `tx` is the base client
      // (no scope): the store goes explicitly in every write.
      createdId = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const created = await tx.manufacturing_plants.create({
          data: {
            store_id,
            name: dto.name,
            ...(dto.code && { code: dto.code }),
            input_location_id: dto.input_location_id,
            output_location_id: dto.output_location_id,
            manager_user_id: dto.manager_user_id ?? null,
            is_active: true,
          },
          select: { id: true },
        });
        if (dto.user_ids?.length) {
          await this.replacePlantUsers(tx, store_id, created.id, dto.user_ids);
        }
        if (dto.product_ids?.length) {
          await this.replacePlantProducts(tx, store_id, created.id, dto.product_ids);
        }
        return created.id;
      });
    } catch (error) {
      this.rethrowDuplicate(error);
    }
    // The creator gets the plant back even when they are restricted to others.
    return this.readPlant(createdId);
  }

  async update(id: number, dto: UpdateManufacturingPlantDto) {
    const store_id = this.requireStoreId();
    const plant = await this.findOne(id);
    if (dto.name !== undefined) await this.assertUniqueName(dto.name, id);
    await this.assertUniqueCode(dto.code, id);
    await this.assertLocation(dto.input_location_id);
    await this.assertLocation(dto.output_location_id);
    await this.assertManager(dto.manager_user_id);
    await this.assertCanAssignUsers(id, dto.user_ids);
    await this.assertPlantUsers(dto.user_ids);
    await this.assertPlantProducts(id, dto.product_ids);

    const deactivating = dto.is_active === false && plant.is_active;
    if (deactivating) {
      const open = await this.prisma.production_orders.count({
        where: { plant_id: id, status: { in: [...OPEN_ORDER_STATUSES] } },
      });
      if (open > 0) {
        throw new VendixHttpException(ErrorCodes.MFG_PLANT_HAS_OPEN_ORDERS, undefined, {
          open_orders: open,
        });
      }
      // La planta por defecto EFECTIVA (marcada o, sin marca, la activa de menor
      // id) no se desactiva sin elegir otra (si la hay).
      if ((await findDefaultPlantId(this.prisma, store_id)) === id) {
        const others = await this.prisma.manufacturing_plants.count({
          where: { is_active: true, NOT: { id } },
        });
        if (others > 0) throw new VendixHttpException(ErrorCodes.MFG_PLANT_DEFAULT_LOCKED);
      }
    }

    try {
      // The plant and its people commit together. The `tx` is the base client
      // (no scope): the store goes explicitly in the WHERE.
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.manufacturing_plants.updateMany({
          where: { id, store_id },
          data: {
            ...(dto.name !== undefined && { name: dto.name }),
            ...(dto.code !== undefined && { code: dto.code || null }),
            ...(dto.input_location_id !== undefined && {
              input_location_id: dto.input_location_id,
            }),
            ...(dto.output_location_id !== undefined && {
              output_location_id: dto.output_location_id,
            }),
            ...(dto.manager_user_id !== undefined && {
              manager_user_id: dto.manager_user_id,
            }),
            ...(dto.is_active !== undefined && { is_active: dto.is_active }),
            // La última planta activa se desactiva y deja de ser la por defecto.
            ...(deactivating && { is_default: false }),
            updated_at: new Date(),
          },
        });
        if (dto.user_ids !== undefined) {
          await this.replacePlantUsers(tx, store_id, id, dto.user_ids);
        }
        if (dto.product_ids !== undefined) {
          await this.replacePlantProducts(tx, store_id, id, dto.product_ids);
        }
      });
    } catch (error) {
      this.rethrowDuplicate(error);
    }
    return this.findOne(id);
  }

  /**
   * «Planta por defecto»: marca esta planta (activa) y desmarca la anterior en
   * la misma transacción. El índice único parcial
   * `manufacturing_plants_one_default_per_store` impide dos marcadas.
   */
  async setDefault(id: number) {
    const store_id = this.requireStoreId();
    const plant = await this.findOne(id);
    if (!plant.is_active) throw new VendixHttpException(ErrorCodes.MFG_PLANT_INACTIVE);
    const now = new Date();
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Primero se desmarca la anterior: el índice único se valida por sentencia.
      await tx.manufacturing_plants.updateMany({
        where: { store_id, is_default: true, NOT: { id } },
        data: { is_default: false, updated_at: now },
      });
      await tx.manufacturing_plants.updateMany({
        where: { id, store_id },
        data: { is_default: true, updated_at: now },
      });
    });
    return this.findOne(id);
  }

  // ------------------------------------------------------ order assignment
  /**
   * Plant of a new (or edited) manufacturing order:
   * - explicit `plant_id` → must exist in the store and be active;
   * - none and exactly one active plant → that plant (no extra step);
   * - none and no plant → `null` (store keeps today's settings defaults);
   * - none and several active plants → `MFG_PLANT_REQUIRED`.
   *
   * QUI-1013 fase 2: a user assigned to plants only creates orders in them —
   * an explicit plant of someone else → `MFG_PLANT_ACCESS_DENIED`; without
   * `plant_id`, only their active plants count (one → that one).
   */
  async resolveForOrder(plant_id?: number | null): Promise<number | null> {
    this.requireStoreId();
    const access = await resolvePlantAccess(this.prisma);
    if (plant_id != null) {
      const plant = await this.prisma.manufacturing_plants.findFirst({
        where: { id: plant_id },
        select: { id: true, is_active: true },
      });
      if (!plant) throw new VendixHttpException(ErrorCodes.MFG_PLANT_NOT_FOUND);
      if (!plant.is_active) throw new VendixHttpException(ErrorCodes.MFG_PLANT_INACTIVE);
      assertPlantAccess(access, plant.id);
      return plant.id;
    }
    const active = await this.prisma.manufacturing_plants.findMany({
      where: { is_active: true, ...plantAccessWhere(access, 'id') },
      orderBy: { id: 'asc' },
      select: { id: true },
      take: 2,
    });
    if (active.length === 0) {
      // A restricted user never creates an order without plant: they could
      // not see it afterwards.
      if (access.restricted) throw new VendixHttpException(ErrorCodes.MFG_PLANT_ACCESS_DENIED);
      return null;
    }
    if (active.length === 1) return active[0].id;
    throw new VendixHttpException(ErrorCodes.MFG_PLANT_REQUIRED);
  }
}
