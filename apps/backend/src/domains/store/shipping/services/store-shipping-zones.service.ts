import { Injectable } from '@nestjs/common';
import { Prisma, shipping_rate_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  CreateZoneDto,
  UpdateZoneDto,
  CreateRateDto,
  UpdateRateDto,
} from '../dto/store-shipping-zones.dto';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  SHIPPING_TAX_CATEGORY_SELECT,
  ShippingTaxService,
  type ShippingRateTaxCategoryView,
  type ShippingRateTaxOptions,
} from './shipping-tax.service';

/** Include canónico de toda lectura de tarifa (método + categoría de impuesto). */
const RATE_INCLUDE = {
  shipping_method: {
    select: {
      id: true,
      name: true,
      type: true,
      logo_url: true,
    },
  },
  tax_category: { select: SHIPPING_TAX_CATEGORY_SELECT },
} as const;

/**
 * Proyecta `tax_category` a la forma pública del contrato:
 * `{ id, name, tax_type: 'iva'|'inc', rate_percent } | null`.
 */
function withTaxCategoryView<T extends { tax_category?: unknown }>(
  rate: T,
): Omit<T, 'tax_category'> & { tax_category: ShippingRateTaxCategoryView | null } {
  return {
    ...rate,
    tax_category: ShippingTaxService.toTaxCategoryView(
      (rate.tax_category ?? null) as Parameters<
        typeof ShippingTaxService.toTaxCategoryView
      >[0],
    ),
  };
}

/**
 * Normaliza la escala del DTO a JSON plano para Prisma. `null` (quitar la
 * escala) se persiste como NULL de columna (`Prisma.DbNull`): el `null`
 * plano en un campo Json lo rechaza Prisma con error de validación (500).
 */
function toDistanceTiersJson(
  tiers: Array<{ from_km: number; to_km?: number | null; price: number }> | null,
):
  | Array<{ from_km: number; to_km: number | null; price: number }>
  | typeof Prisma.DbNull {
  if (tiers == null) return Prisma.DbNull;
  return tiers.map((tier) => ({
    from_km: tier.from_km,
    to_km: tier.to_km ?? null,
    price: tier.price,
  }));
}

@Injectable()
export class StoreShippingZonesService {
  constructor(
    private prisma: StorePrismaService,
    private shippingTax: ShippingTaxService,
  ) {}

  // ========== ZONAS DEL SISTEMA (Solo lectura) ==========

  /**
   * Get all active system shipping zones (for reference)
   * These are created by super-admin and visible to all stores
   */
  async getSystemZones() {
    const base_client = this.prisma.withoutScope();
    return base_client.shipping_zones.findMany({
      where: {
        is_system: true,
        is_active: true,
        store_id: null,
      },
      include: {
        _count: {
          select: { shipping_rates: true },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Get rates for a specific system zone
   */
  async getSystemZoneRates(zone_id: number) {
    const base_client = this.prisma.withoutScope();

    // Verify it's a system zone
    const zone = await base_client.shipping_zones.findFirst({
      where: {
        id: zone_id,
        is_system: true,
        store_id: null,
      },
    });

    if (!zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    const rates = await base_client.shipping_rates.findMany({
      where: {
        shipping_zone_id: zone_id,
        is_active: true,
      },
      include: RATE_INCLUDE,
      orderBy: { name: 'asc' },
    });
    return rates.map(withTaxCategoryView);
  }

  // ========== ZONAS DE TIENDA (CRUD) ==========

  /**
   * Get all shipping zones owned by the current store
   */
  async getStoreZones() {
    // StorePrismaService automatically filters by store_id
    return this.prisma.shipping_zones.findMany({
      where: {
        is_system: false, // Only store-specific zones
      },
      include: {
        _count: {
          select: { shipping_rates: true },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Zonas de la tienda con TODAS sus tarifas (de todos los métodos, también
   * los del sistema: esas tarifas se cobran igual). Una sola consulta para
   * «Gestionar zonas»; `getStoreZones` sigue liviana para sus otros usos.
   */
  async getStoreZonesWithRates() {
    const zones = await this.prisma.shipping_zones.findMany({
      where: { is_system: false },
      include: {
        _count: { select: { shipping_rates: true } },
        shipping_rates: {
          include: {
            shipping_method: {
              select: {
                ...RATE_INCLUDE.shipping_method.select,
                is_active: true,
                is_system: true,
              },
            },
            tax_category: RATE_INCLUDE.tax_category,
          },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        },
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return zones.map((zone) => ({
      ...zone,
      shipping_rates: zone.shipping_rates.map(withTaxCategoryView),
    }));
  }

  /**
   * Create a new shipping zone for the store
   */
  async createStoreZone(dto: CreateZoneDto) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // Use base client to create with explicit store_id
    const base_client = this.prisma.withoutScope();

    return base_client.shipping_zones.create({
      data: {
        name: dto.name,
        display_name: dto.display_name,
        countries: dto.countries,
        regions: dto.regions || [],
        cities: dto.cities || [],
        zip_codes: dto.zip_codes || [],
        is_active: dto.is_active ?? true,
        store_id: store_id,
        is_system: false,
        source_type: 'custom', // Zones created from scratch are custom
      },
      include: {
        _count: {
          select: { shipping_rates: true },
        },
      },
    });
  }

  /**
   * Update a store's shipping zone
   */
  async updateStoreZone(id: number, dto: UpdateZoneDto) {
    const zone = await this.prisma.shipping_zones.findFirst({
      where: { id },
    });

    if (!zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    if (zone.is_system) {
      throw new VendixHttpException(ErrorCodes.SHIP_PERM_001);
    }

    return this.prisma.shipping_zones.update({
      where: { id },
      data: dto,
      include: {
        _count: {
          select: { shipping_rates: true },
        },
      },
    });
  }

  /**
   * Delete a store's shipping zone (cascade deletes rates)
   */
  async deleteStoreZone(id: number) {
    const zone = await this.prisma.shipping_zones.findFirst({
      where: { id },
    });

    if (!zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    if (zone.is_system) {
      throw new VendixHttpException(ErrorCodes.SHIP_PERM_001);
    }

    // Rates are deleted automatically via onDelete: Cascade
    return this.prisma.shipping_zones.delete({
      where: { id },
    });
  }

  /**
   * Duplica una zona propia con sus tarifas. La copia nace APAGADA: cubre los
   * mismos lugares que la original, y encendida cambiaría lo que se le ofrece
   * y cobra al cliente antes de que la tienda la ajuste.
   */
  async duplicateStoreZone(id: number) {
    const zone = await this.prisma.shipping_zones.findFirst({
      where: { id, is_system: false },
      include: { shipping_rates: { orderBy: { id: 'asc' } } },
    });

    if (!zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    const copyName = (name: string) => `Copia de ${name}`.slice(0, 100);

    // Creación anidada: zona y tarifas en una sola transacción.
    return this.prisma.withoutScope().shipping_zones.create({
      data: {
        store_id: zone.store_id,
        name: copyName(zone.name),
        display_name: zone.display_name ? copyName(zone.display_name) : null,
        countries: zone.countries,
        regions: zone.regions,
        cities: zone.cities,
        zip_codes: zone.zip_codes,
        is_active: false,
        is_system: false,
        source_type: 'custom',
        shipping_rates: {
          create: zone.shipping_rates.map((rate) => ({
            shipping_method_id: rate.shipping_method_id,
            name: rate.name,
            type: rate.type,
            base_cost: rate.base_cost,
            per_unit_cost: rate.per_unit_cost,
            min_val: rate.min_val,
            max_val: rate.max_val,
            free_shipping_threshold: rate.free_shipping_threshold,
            is_active: rate.is_active,
            source_type: 'custom' as const,
            tax_category_id: rate.tax_category_id,
            tax_is_inclusive: rate.tax_is_inclusive,
            distance_tiers:
              rate.distance_tiers === null
                ? Prisma.DbNull
                : (rate.distance_tiers as Prisma.InputJsonValue),
          })),
        },
      },
      include: { _count: { select: { shipping_rates: true } } },
    });
  }

  // ========== TARIFAS DE ZONAS DE TIENDA (CRUD) ==========

  /**
   * Get rates for a store's zone
   */
  async getStoreZoneRates(zone_id: number) {
    // Verify the zone belongs to this store and is not a system zone
    const zone = await this.prisma.shipping_zones.findFirst({
      where: {
        id: zone_id,
        is_system: false,
      },
    });

    if (!zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    const rates = await this.prisma.shipping_rates.findMany({
      where: { shipping_zone_id: zone_id },
      include: RATE_INCLUDE,
      orderBy: { name: 'asc' },
    });
    return rates.map(withTaxCategoryView);
  }

  /**
   * Create a rate for a store's zone
   */
  async createStoreRate(dto: CreateRateDto) {
    // Verify the zone belongs to this store and is not a system zone
    const zone = await this.prisma.shipping_zones.findFirst({
      where: {
        id: dto.shipping_zone_id,
        is_system: false,
      },
    });

    if (!zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    // Verify shipping method exists
    const base_client = this.prisma.withoutScope();
    const method = await base_client.shipping_methods.findFirst({
      where: { id: dto.shipping_method_id },
    });

    if (!method) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    // Impuesto opcional: 404 fuera de alcance, 400 no elegible, 412 IVA sin O-48.
    await this.shippingTax.assertCategoryAssignable(dto.tax_category_id);

    const created = await this.prisma.shipping_rates.create({
      data: {
        tax_category_id: dto.tax_category_id ?? null,
        // El modo vive en la tarifa (default incluido); el update lo lleva el
        // spread de `update_data` (el DTO lo declara opcional).
        tax_is_inclusive: dto.tax_is_inclusive ?? true,
        shipping_zone_id: dto.shipping_zone_id,
        shipping_method_id: dto.shipping_method_id,
        name: dto.name,
        type: dto.type,
        base_cost: dto.base_cost,
        per_unit_cost: dto.per_unit_cost,
        min_val: dto.min_val,
        max_val: dto.max_val,
        free_shipping_threshold: dto.free_shipping_threshold,
        is_active: dto.is_active ?? true,
        // Escala de km: ausente ⇒ precio plano; se persiste como JSON plano.
        // Release-853 paso 11 — `free` no lleva escala: se limpia aunque el
        // DTO traiga una (el wizard manda `[]` al pasar a `free`).
        ...(dto.distance_tiers !== undefined ||
        dto.type === shipping_rate_type_enum.free
          ? {
              distance_tiers:
                dto.type === shipping_rate_type_enum.free
                  ? Prisma.DbNull
                  : toDistanceTiersJson(dto.distance_tiers ?? null),
            }
          : {}),
      },
      include: RATE_INCLUDE,
    });
    return withTaxCategoryView(created);
  }

  /**
   * Update a rate in a store's zone.
   *
   * `shipping_zone_id` distinto al actual ⇒ la tarifa se MUEVE (QUI-1373),
   * siempre a una zona propia de la tienda (404 si es ajena o del sistema).
   * Igual al actual ⇒ se ignora: la ventana siempre lo reenvía.
   */
  async updateStoreRate(id: number, dto: UpdateRateDto) {
    const rate = await this.prisma.shipping_rates.findFirst({
      where: { id },
      include: {
        shipping_zone: true,
      },
    });

    if (!rate) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    if (rate.shipping_zone?.is_system) {
      throw new VendixHttpException(ErrorCodes.SHIP_PERM_001);
    }

    const { shipping_zone_id, tax_category_id, distance_tiers, ...update_data } =
      dto;
    const zone_changes =
      shipping_zone_id != null &&
      Number(shipping_zone_id) !== rate.shipping_zone_id;
    if (zone_changes) {
      const target_zone = await this.prisma.shipping_zones.findFirst({
        where: { id: Number(shipping_zone_id), is_system: false },
        select: { id: true },
      });
      if (!target_zone) {
        throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
      }
    }

    // `undefined` ⇒ no se toca; `null` ⇒ se quita el impuesto; número ⇒ se
    // valida (404/400/412) y se asigna. Solo se valida si CAMBIA: el frontend
    // reenvía la categoría actual en toda edición, y si esa categoría dejó de
    // ser elegible (otra tasa, emisor sin O-48) no debe bloquear un cambio de
    // nombre o de activo.
    const tax_category_changes =
      tax_category_id !== undefined &&
      (tax_category_id === null ? null : Number(tax_category_id)) !==
        (rate.tax_category_id ?? null);
    if (tax_category_changes) {
      await this.shippingTax.assertCategoryAssignable(tax_category_id);
    }

    // Release-853 paso 11 — tipo efectivo: `free` limpia la escala aunque
    // el DTO no la toque (pasar a gratis no debe dejar tramos huérfanos).
    const effective_type = dto.type ?? rate.type;

    const updated = await this.prisma.shipping_rates.update({
      where: { id },
      data: {
        ...update_data,
        ...(zone_changes ? { shipping_zone_id: Number(shipping_zone_id) } : {}),
        ...(tax_category_changes ? { tax_category_id } : {}),
        // `undefined` ⇒ no se toca; `null` ⇒ se quita la escala (DbNull, no
        // `null` plano: Prisma rechaza el `null` plano en Json con 500).
        ...(distance_tiers !== undefined ||
        effective_type === shipping_rate_type_enum.free
          ? {
              distance_tiers:
                effective_type === shipping_rate_type_enum.free
                  ? Prisma.DbNull
                  : toDistanceTiersJson(distance_tiers ?? null),
            }
          : {}),
      },
      include: RATE_INCLUDE,
    });
    return withTaxCategoryView(updated);
  }

  /**
   * Delete a rate from a store's zone
   */
  async deleteStoreRate(id: number) {
    const rate = await this.prisma.shipping_rates.findFirst({
      where: { id },
      include: {
        shipping_zone: true,
      },
    });

    if (!rate) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    if (rate.shipping_zone?.is_system) {
      throw new VendixHttpException(ErrorCodes.SHIP_PERM_001);
    }

    return this.prisma.shipping_rates.delete({
      where: { id },
    });
  }

  // ========== DUPLICACIÓN DEL SISTEMA ==========

  /**
   * Duplicate a system zone to create an editable copy for the store.
   * The copy will have source_type='custom' and can be fully edited.
   */
  async duplicateSystemZone(system_zone_id: number) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const base_client = this.prisma.withoutScope();

    // Verify it's a system zone
    const system_zone = await base_client.shipping_zones.findFirst({
      where: {
        id: system_zone_id,
        is_system: true,
        store_id: null,
      },
      include: {
        shipping_rates: true,
      },
    });

    if (!system_zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    // Create a copy with source_type='custom'
    return base_client.$transaction(async (tx) => {
      // Create the zone copy
      const zone_copy = await tx.shipping_zones.create({
        data: {
          store_id: store_id,
          name: `Copia de ${system_zone.name}`,
          display_name: system_zone.display_name
            ? `Copia de ${system_zone.display_name}`
            : null,
          countries: system_zone.countries,
          regions: system_zone.regions,
          cities: system_zone.cities,
          zip_codes: system_zone.zip_codes,
          is_active: true,
          is_system: false,
          source_type: 'custom', // Mark as custom for full editing
          copied_from_system_zone_id: system_zone.id,
        },
      });

      // Copy all rates
      const rate_copies: Awaited<
        ReturnType<typeof tx.shipping_rates.create>
      >[] = [];
      for (const rate of system_zone.shipping_rates) {
        const rate_copy = await tx.shipping_rates.create({
          data: {
            shipping_zone_id: zone_copy.id,
            shipping_method_id: rate.shipping_method_id,
            name: rate.name,
            type: rate.type,
            base_cost: rate.base_cost,
            per_unit_cost: rate.per_unit_cost,
            min_val: rate.min_val,
            max_val: rate.max_val,
            free_shipping_threshold: rate.free_shipping_threshold,
            // El clonado copia el modo (sin impuesto: la categoría es de la
            // tienda y la tarifa del sistema no la lleva).
            tax_is_inclusive: rate.tax_is_inclusive,
            is_active: true,
            source_type: 'custom',
            copied_from_system_rate_id: rate.id,
          },
        });
        rate_copies.push(rate_copy);
      }

      return {
        ...zone_copy,
        shipping_rates: rate_copies,
        _count: { shipping_rates: rate_copies.length },
      };
    });
  }

  /**
   * Duplicate a specific system rate to a store zone.
   * Useful for selectively adding rates from system zones.
   */
  async duplicateSystemRate(system_rate_id: number, target_zone_id: number) {
    const base_client = this.prisma.withoutScope();

    // Verify the rate is from a system zone
    const system_rate = await base_client.shipping_rates.findFirst({
      where: { id: system_rate_id },
      include: {
        shipping_zone: true,
        shipping_method: true,
      },
    });

    if (!system_rate || !system_rate.shipping_zone?.is_system) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    // Verify target zone belongs to this store
    const target_zone = await this.prisma.shipping_zones.findFirst({
      where: {
        id: target_zone_id,
        is_system: false,
      },
    });

    if (!target_zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    // Create the rate copy (sin impuesto: la categoría es de la tienda y la
    // tarifa del sistema no la lleva; el modo sí se copia).
    const copy = await this.prisma.shipping_rates.create({
      data: {
        shipping_zone_id: target_zone_id,
        shipping_method_id: system_rate.shipping_method_id,
        name: system_rate.name,
        type: system_rate.type,
        base_cost: system_rate.base_cost,
        per_unit_cost: system_rate.per_unit_cost,
        min_val: system_rate.min_val,
        max_val: system_rate.max_val,
        free_shipping_threshold: system_rate.free_shipping_threshold,
        tax_is_inclusive: system_rate.tax_is_inclusive,
        is_active: true,
        source_type: 'custom',
        copied_from_system_rate_id: system_rate.id,
      },
      include: RATE_INCLUDE,
    });
    return withTaxCategoryView(copy);
  }

  /**
   * Get pending updates for system zones that were copied to this store.
   * Shows changes made by super-admin that the store might want to sync.
   */
  async getSystemZoneUpdates(zone_id: number) {
    // Verify the zone belongs to this store and was copied from system
    const zone = await this.prisma.shipping_zones.findFirst({
      where: {
        id: zone_id,
        is_system: false,
        source_type: 'system_copy',
        copied_from_system_zone_id: { not: null },
      },
    });

    if (!zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    const base_client = this.prisma.withoutScope();

    // Get updates for the source system zone since this copy was last updated
    return base_client.system_zone_updates.findMany({
      where: {
        system_zone_id: zone.copied_from_system_zone_id!,
        created_at: { gt: zone.updated_at || zone.created_at },
      },
      orderBy: { created_at: 'desc' },
    });
  }

  /**
   * Sync a store zone with its source system zone.
   * Only applies to zones with source_type='system_copy'.
   */
  async syncWithSystem(zone_id: number) {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;

    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // Verify the zone belongs to this store and was copied from system
    const store_zone = await this.prisma.shipping_zones.findFirst({
      where: {
        id: zone_id,
        is_system: false,
        source_type: 'system_copy',
        copied_from_system_zone_id: { not: null },
      },
    });

    if (!store_zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    const base_client = this.prisma.withoutScope();

    // Get the source system zone with its rates
    const system_zone = await base_client.shipping_zones.findFirst({
      where: {
        id: store_zone.copied_from_system_zone_id!,
        is_system: true,
      },
      include: {
        shipping_rates: true,
      },
    });

    if (!system_zone) {
      throw new VendixHttpException(ErrorCodes.SHIP_FIND_001);
    }

    // Sync in a transaction
    return base_client.$transaction(async (tx) => {
      // Update zone properties
      const updated_zone = await tx.shipping_zones.update({
        where: { id: zone_id },
        data: {
          name: system_zone.name,
          display_name: system_zone.display_name,
          countries: system_zone.countries,
          regions: system_zone.regions,
          cities: system_zone.cities,
          zip_codes: system_zone.zip_codes,
          updated_at: new Date(),
        },
      });

      // Sync rates: add new ones, update existing ones
      let synced_rates = 0;
      let new_rates = 0;

      for (const system_rate of system_zone.shipping_rates) {
        const existing_rate = await tx.shipping_rates.findFirst({
          where: {
            shipping_zone_id: zone_id,
            copied_from_system_rate_id: system_rate.id,
          },
        });

        if (existing_rate) {
          // Update existing rate
          await tx.shipping_rates.update({
            where: { id: existing_rate.id },
            data: {
              name: system_rate.name,
              type: system_rate.type,
              base_cost: system_rate.base_cost,
              per_unit_cost: system_rate.per_unit_cost,
              min_val: system_rate.min_val,
              max_val: system_rate.max_val,
              free_shipping_threshold: system_rate.free_shipping_threshold,
              tax_is_inclusive: system_rate.tax_is_inclusive,
              updated_at: new Date(),
            },
          });
          synced_rates++;
        } else {
          // Create new rate
          await tx.shipping_rates.create({
            data: {
              shipping_zone_id: zone_id,
              shipping_method_id: system_rate.shipping_method_id,
              name: system_rate.name,
              type: system_rate.type,
              base_cost: system_rate.base_cost,
              per_unit_cost: system_rate.per_unit_cost,
              min_val: system_rate.min_val,
              max_val: system_rate.max_val,
              free_shipping_threshold: system_rate.free_shipping_threshold,
              tax_is_inclusive: system_rate.tax_is_inclusive,
              is_active: true,
              source_type: 'system_copy',
              copied_from_system_rate_id: system_rate.id,
            },
          });
          new_rates++;
        }
      }

      return {
        zone: updated_zone,
        _sync_stats: {
          rates_updated: synced_rates,
          rates_added: new_rates,
        },
      };
    });
  }

  // ========== IMPUESTO DEL ENVÍO ==========

  /**
   * Categorías que se pueden asignar a una tarifa (con motivo si no), la
   * identidad fiscal del emisor, la sugerencia no vinculante para
   * restaurantes O-33 y advertencias (INC sin O-33).
   */
  async getRateTaxOptions(): Promise<ShippingRateTaxOptions> {
    return this.shippingTax.getRateTaxOptions();
  }

  // ========== ESTADÍSTICAS ==========

  /**
   * Get statistics for zones and rates
   */
  async getStats() {
    const base_client = this.prisma.withoutScope();

    const [system_zones, store_zones, store_rates] = await Promise.all([
      // Count active system zones
      base_client.shipping_zones.count({
        where: {
          is_system: true,
          is_active: true,
          store_id: null,
        },
      }),
      // Count store zones (StorePrismaService filters by store_id)
      this.prisma.shipping_zones.count({
        where: { is_system: false },
      }),
      // Count rates in store zones
      this.prisma.shipping_rates.count({
        where: {
          shipping_zone: {
            is_system: false,
          },
        },
      }),
    ]);

    return {
      system_zones,
      store_zones,
      store_rates,
    };
  }

  // ========== MÉTODOS DE ENVÍO DISPONIBLES ==========

  /**
   * Get shipping methods available for creating rates
   * Returns both system methods and store-enabled methods
   */
  async getAvailableShippingMethods() {
    const base_client = this.prisma.withoutScope();

    // Get system shipping methods (active ones)
    const system_methods = await base_client.shipping_methods.findMany({
      where: {
        is_system: true,
        is_active: true,
        store_id: null,
      },
      select: {
        id: true,
        name: true,
        type: true,
        logo_url: true,
      },
      orderBy: { name: 'asc' },
    });

    return system_methods;
  }
}
