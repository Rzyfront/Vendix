import { Injectable } from '@nestjs/common';
import { RequestContextService } from '../common/context/request-context.service';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { StorePrismaService } from '../prisma/services/store-prisma.service';
import { resolveStoreTimezoneOrDefault } from '../common/utils/store-timezone.util';

type Names = Map<number, string>;

/**
 * Nombres de la tienda para las tarjetas de Vex: una lista guarda ids de
 * bodegas, productos o categorías, y la persona aprueba nombres. Solo lectura y
 * siempre con el alcance de la tienda del contexto.
 */
@Injectable()
export class StoreLookupsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly globalPrisma: GlobalPrismaService,
  ) {}

  private get storeId(): number {
    // Sin tienda no hay nombres que dar: -1 no existe y todo queda apartado.
    return RequestContextService.getStoreId() ?? -1;
  }

  async locations(ids: number[]): Promise<Names> {
    const rows = await this.prisma.inventory_locations.findMany({
      where: { id: { in: ids }, store_id: this.storeId, is_active: true },
      select: { id: true, name: true },
    });
    return this.names(rows);
  }

  async products(ids: number[]): Promise<Names> {
    const rows = await this.prisma.products.findMany({
      where: {
        id: { in: ids },
        store_id: this.storeId,
        state: { not: 'archived' },
      },
      select: { id: true, name: true },
    });
    return this.names(rows);
  }

  /** Variantes con su producto: una opción solo admite las del suyo. */
  async variants(
    ids: number[],
  ): Promise<Map<number, { name: string; product_id: number }>> {
    const rows = await this.prisma.product_variants.findMany({
      where: { id: { in: ids }, products: { store_id: this.storeId } },
      select: { id: true, name: true, sku: true, product_id: true },
    });
    return new Map(
      rows.map(({ id, name, sku, product_id }) => [
        id,
        { name: name || sku, product_id },
      ]),
    );
  }

  async categories(ids: number[]): Promise<Names> {
    const rows = await this.prisma.categories.findMany({
      where: {
        id: { in: ids },
        store_id: this.storeId,
        state: { not: 'archived' },
      },
      select: { id: true, name: true },
    });
    return this.names(rows);
  }

  async roomTypes(): Promise<Names> {
    const rows = await this.prisma.lodging_unit_types.findMany({
      where: { store_id: this.storeId },
      select: { id: true, name: true },
    });
    return this.names(rows);
  }

  /** Zona horaria de la tienda, para decir el día en que pasó algo. */
  timezone(): Promise<string> {
    return resolveStoreTimezoneOrDefault(
      this.prisma,
      RequestContextService.getStoreId(),
    );
  }

  /** Formularios de ingreso que puede usar una estación. */
  async intakeTemplates(): Promise<Names> {
    const rows = await this.prisma.data_collection_templates.findMany({
      where: { store_id: this.storeId, status: { not: 'archived' } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return this.names(rows);
  }

  /**
   * La persona del turno como la entrega el inicio de sesión: varios servicios
   * validan su acceso a la tienda con sus roles y no con el contexto.
   */
  async currentUser(): Promise<Record<string, unknown> | null> {
    const id = RequestContextService.getContext()?.user_id;
    if (!id) return null;
    return this.globalPrisma.users.findUnique({
      where: { id },
      select: {
        id: true,
        organization_id: true,
        user_roles: {
          select: { store_id: true, roles: { select: { name: true } } },
        },
      },
    });
  }

  private names(rows: Array<{ id: number; name: string }>): Names {
    return new Map(rows.map(({ id, name }) => [id, name]));
  }
}
