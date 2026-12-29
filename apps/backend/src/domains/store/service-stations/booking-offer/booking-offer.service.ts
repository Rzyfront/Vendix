import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { booking_status_enum, Prisma, type service_stations } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { generateSlug } from '@common/utils/slug.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ProductsService } from '../../products/products.service';
import { BookingMode, CreateProductDto, ProductState, ProductType, UpdateProductDto } from '../../products/dto';
import { BusinessHoursService } from '../../reservations/business-hours/business-hours.service';
import { assertStationFitsLinkedServices } from '../station-duration-block.util';
import { bookedMinutes } from './accepted-booking.util';
import { StationBookingOfferDto } from './booking-offer.dto';
import {
  buildStationTerms,
  GROUP_SHARED_FIELDS,
  offerDurationMinutes,
  offerPrice,
  offerSlugSuffix,
  OfferStation,
  stationChargesSpace,
} from './booking-offer.util';

type Tx = Prisma.TransactionClient;

/** What a failed save puts back: the stations involved and the services they offered. */
export interface OfferSnapshot {
  stations: service_stations[];
  links: Array<{ station_id: number; product_id: number }>;
  /** Own rate windows and schedule of the saved station: joining a group or publishing it may write them. */
  station_id: number;
  windows: RateWindowRow[];
  had_schedule: boolean;
  /** Allocations whose conditions this save froze (`freezeLiveBookings`). */
  frozen: number[];
}

const RATE_WINDOW_SELECT = {
  weekday: true,
  block_order: true,
  start_time: true,
  end_time: true,
  block_price: true,
  is_active: true,
} as const;

type RateWindowRow = Prisma.service_station_rate_windowsGetPayload<{ select: typeof RATE_WINDOW_SELECT }>;

/** What a save says the station costs; an absent field is not being changed. */
interface SentRate {
  rental_block_minutes?: number | null;
  rental_block_price?: number | null;
}

/** Week used when the store never configured its hours: the same fallback the booking validator applies. */
const FALLBACK_WEEK = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start_time: '08:00', end_time: '18:00' }));

/**
 * QUI-1413 — the service a station sells to be booked. The station owns it: it is created, renamed, priced
 * and hidden from here, and it is locked in Productos (`ProductsService.assertNotStationProduct`). Equal
 * stations share one service, so the customer picks «Mesa de billar» and not «Billar 3».
 */
@Injectable()
export class StationBookingOfferService {
  private readonly logger = new Logger(StationBookingOfferService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly products: ProductsService,
    private readonly businessHours: BusinessHoursService,
    private readonly s3: S3Service,
  ) {}

  private get storeId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) throw new BadRequestException('No se encontró contexto de tienda');
    return store_id;
  }

  /** Read model for the station form. Null while the station never had an automatic service. */
  async describe(station: { id: number; is_bookable?: boolean | null; booking_product_id?: number | null }) {
    if (!station.booking_product_id) return null;
    const [product, members] = await Promise.all([
      this.prisma.products.findFirst({
        where: { id: station.booking_product_id, store_id: this.storeId },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          base_price: true,
          service_duration_minutes: true,
          available_for_ecommerce: true,
          state: true,
          product_images: { where: { is_main: true }, select: { image_url: true }, take: 1 },
        },
      }),
      this.prisma.service_stations.findMany({
        where: { store_id: this.storeId, booking_product_id: station.booking_product_id, id: { not: station.id } },
        select: { id: true, name: true, status: true },
        orderBy: { name: 'asc' },
      }),
    ]);
    if (!product) return null;
    const image = product.product_images?.[0]?.image_url;
    return {
      enabled: station.is_bookable === true,
      product_id: product.id,
      slug: product.slug,
      name: product.name,
      description: product.description,
      image_url: image ? ((await this.s3.signUrl(image)) ?? null) : null,
      base_price: product.base_price,
      duration_minutes: product.service_duration_minutes,
      online: product.available_for_ecommerce,
      state: product.state,
      group_stations: members,
    };
  }

  /** Stations (and their services) a save of `stationId` may touch. */
  async snapshot(stationId: number): Promise<OfferSnapshot> {
    const station = await this.load(stationId);
    const stations = station.booking_product_id
      ? await this.prisma.service_stations.findMany({
          where: { store_id: this.storeId, OR: [{ id: stationId }, { booking_product_id: station.booking_product_id }] },
        })
      : [station];
    const [links, windows, schedules] = await Promise.all([
      this.prisma.service_station_services.findMany({
        where: { store_id: this.storeId, station_id: { in: stations.map((row) => row.id) } },
        select: { station_id: true, product_id: true },
      }),
      this.prisma.service_station_rate_windows.findMany({
        where: { store_id: this.storeId, station_id: stationId },
        select: RATE_WINDOW_SELECT,
      }),
      this.prisma.service_station_schedules.count({ where: { store_id: this.storeId, station_id: stationId } }),
    ]);
    return { stations, links, station_id: stationId, windows, had_schedule: schedules > 0, frozen: [] };
  }

  /**
   * The bookings these stations already have keep the conditions of today when a save may bring other rules. Only
   * those without frozen conditions are written. Call it before writing the rules. Returns the allocations it froze.
   */
  async freezeLiveBookings(stationIds: number[]): Promise<number[]> {
    const store_id = this.storeId;
    const [stations, windows, rows] = await Promise.all([
      this.loadMany(stationIds),
      this.prisma.service_station_rate_windows.findMany({
        where: { store_id, station_id: { in: stationIds }, is_active: true },
        orderBy: [{ weekday: 'asc' }, { block_order: 'asc' }],
        select: { ...RATE_WINDOW_SELECT, station_id: true },
      }),
      this.prisma.service_allocations.findMany({
        where: {
          store_id,
          station_id: { in: stationIds },
          station_terms: { equals: Prisma.DbNull },
          booking: {
            is: {
              status: { notIn: [booking_status_enum.cancelled, booking_status_enum.completed, booking_status_enum.no_show] },
            },
          },
        },
        select: {
          id: true,
          station_id: true,
          booking: {
            select: {
              product_id: true,
              date: true,
              end_date: true,
              start_time: true,
              end_time: true,
              is_open_ended: true,
              product: { select: { rental_pricing_mode: true, service_duration_minutes: true } },
              product_variants: { select: { service_duration_minutes: true } },
            },
          },
        },
      }),
    ]);
    const stationById = new Map(stations.map((station) => [station.id, station] as const));
    // Bookings of the same station, service and length share their terms: one write for all of them.
    const groups = new Map<string, { terms: Prisma.InputJsonObject; ids: number[] }>();
    for (const { id, station_id, booking } of rows) {
      const station = stationById.get(station_id);
      if (!booking || !station) continue;
      const own = booking.product_id !== null && booking.product_id === station.booking_product_id;
      const terms = buildStationTerms(
        station,
        {
          id: booking.product_id,
          manual: !own,
          rental_pricing_mode: booking.product?.rental_pricing_mode,
          service_duration_minutes:
            bookedMinutes(booking) ?? booking.product_variants?.service_duration_minutes ?? booking.product?.service_duration_minutes,
        },
        windows.filter((window) => window.station_id === station_id),
      );
      const key = `${station_id}:${booking.product_id}:${terms.rental_pricing_mode}:${terms.duration_minutes}`;
      const group: { terms: Prisma.InputJsonObject; ids: number[] } = groups.get(key) ?? { terms, ids: [] };
      group.ids.push(id);
      groups.set(key, group);
    }
    if (!groups.size) return [];
    await this.prisma.$transaction(async (tx) => {
      for (const { terms, ids } of groups.values()) {
        await tx.service_allocations.updateMany({ where: { store_id, id: { in: ids } }, data: { station_terms: terms } });
      }
    });
    return [...groups.values()].flatMap((group) => group.ids);
  }

  /** The save that froze them failed: they follow their station again. */
  async unfreeze(allocationIds: number[]): Promise<void> {
    if (!allocationIds.length) return;
    await this.prisma.service_allocations.updateMany({
      where: { store_id: this.storeId, id: { in: allocationIds } },
      data: { station_terms: Prisma.DbNull },
    });
  }

  /**
   * Joining a group takes its price. A save that brings another one is refused before writing anything, so nobody
   * believes a price was saved when the group kept its own.
   */
  async assertJoinKeepsPrice(sent: SentRate, targetId: number, stationId?: number): Promise<void> {
    if (sent.rental_block_minutes === undefined && sent.rental_block_price === undefined) return;
    const [target, station] = await Promise.all([this.load(targetId), stationId ? this.load(stationId) : null]);
    // Already in that group: what is written reaches every station of it.
    if (station?.booking_product_id && station.booking_product_id === target.booking_product_id) return;
    const wanted = {
      rental_block_minutes: sent.rental_block_minutes === undefined ? target.rental_block_minutes : sent.rental_block_minutes,
      rental_block_price: sent.rental_block_price === undefined ? target.rental_block_price : sent.rental_block_price,
    };
    const rate = (row: OfferStation) => (stationChargesSpace(row) ? `${row.rental_block_minutes}:${Number(row.rental_block_price)}` : 'free');
    if (rate(wanted) !== rate(target)) {
      throw new ConflictException(
        `«${target.name}» tiene otro precio y las estaciones iguales cobran lo mismo. Actualiza la página, agrúpalas primero y después cambia el precio: llegará a todas.`,
      );
    }
  }

  async restore(snapshot: OfferSnapshot): Promise<void> {
    const store_id = this.storeId;
    await this.prisma.$transaction(async (tx) => {
      for (const { id, store_id: _store, public_id: _public, created_at: _created, ...row } of snapshot.stations) {
        await tx.service_stations.updateMany({ where: { id, store_id }, data: row });
      }
      await tx.service_station_services.deleteMany({
        where: { store_id, station_id: { in: snapshot.stations.map((row) => row.id) } },
      });
      if (snapshot.links.length) {
        await tx.service_station_services.createMany({ data: snapshot.links.map((link) => ({ store_id, ...link })) });
      }
      const own = { store_id, station_id: snapshot.station_id };
      await tx.service_station_rate_windows.deleteMany({ where: own });
      if (snapshot.windows.length) {
        await tx.service_station_rate_windows.createMany({ data: snapshot.windows.map((window) => ({ ...own, ...window })) });
      }
      if (!snapshot.had_schedule) await tx.service_station_schedules.deleteMany({ where: own });
    });
    await this.unfreeze(snapshot.frozen);
    // The failed save may have hidden the service it was leaving: its visibility follows the restored stations.
    for (const productId of new Set(snapshot.stations.map((row) => row.booking_product_id))) {
      await this.refreshState(productId).catch((error: unknown) =>
        this.logger.error(`Service ${productId} kept a wrong state after a failed save: ${error instanceof Error ? error.message : error}`),
      );
    }
  }

  /**
   * Leaves the automatic service as the station says. Idempotent: saving twice, or renaming, always lands on
   * the same service. Without `offer` it only refreshes a station that already has one, so the stations that
   * keep their manual services are never touched.
   */
  async apply(stationId: number, offer?: StationBookingOfferDto, previousName?: string): Promise<void> {
    let station = await this.load(stationId);
    if (!(offer?.enabled ?? station.is_bookable)) {
      if (station.is_bookable) await this.disable(station);
      return;
    }
    let sharesWith: number | null = null;
    let keptImage: string | null = null;
    if (offer?.join_station_id != null) {
      const joined = await this.join(station, offer.join_station_id);
      station = joined.station;
      sharesWith = joined.windowsFrom;
    } else if (offer?.join_station_id === null) {
      const formerProductId = station.booking_product_id;
      station = await this.separate(station);
      // Its new service keeps the photo of the one it leaves, unless this save brings or removes one.
      if (offer.image_url === undefined && station.booking_product_id !== formerProductId) {
        keptImage = await this.mainImage(formerProductId);
      }
    }

    await this.shareWithGroup(station);
    const linked = station.booking_product_id
      ? await this.prisma.products.findFirst({
          where: { id: station.booking_product_id, store_id: this.storeId },
          select: { id: true, name: true, service_duration_minutes: true },
        })
      : null;
    const data = await this.productData(station, offer, linked, previousName);
    const existing = linked ?? (await this.findOwnProduct(station.id));
    if (existing) {
      // The service is saved last and in one transaction: if anything fails, what is published was never touched.
      await this.publish(station, existing.id, sharesWith);
      const dto = linked ? data : { available_for_ecommerce: true, ...data };
      await this.products.update(existing.id, dto as UpdateProductDto, { lean: true, from_station: true });
      return;
    }
    const { id, created } = await this.createProduct(station, {
      available_for_ecommerce: true,
      ...data,
      ...(keptImage && { images: [{ image_url: keptImage, is_main: true }] }),
    } as CreateProductDto);
    try {
      await this.publish(station, id, sharesWith);
    } catch (error) {
      if (created) await this.archiveOrphan(id);
      throw error;
    }
  }

  /** The service is visible only while one of its stations is active and can be booked. */
  async refreshState(productId: number | null | undefined): Promise<void> {
    if (!productId) return;
    const [product, active] = await Promise.all([
      this.prisma.products.findFirst({ where: { id: productId, store_id: this.storeId }, select: { state: true } }),
      this.prisma.service_stations.count({
        where: { store_id: this.storeId, booking_product_id: productId, is_bookable: true, status: 'active' },
      }),
    ]);
    if (!product || product.state === ProductState.ARCHIVED) return;
    const state = active > 0 ? ProductState.ACTIVE : ProductState.INACTIVE;
    if (product.state !== state) await this.products.update(productId, { state }, { lean: true, from_station: true });
  }

  // ------------------------------------------------------------------ steps

  private async load(id: number): Promise<service_stations> {
    const station = await this.prisma.service_stations.findFirst({ where: { id, store_id: this.storeId } });
    if (!station) throw new NotFoundException('Estación no encontrada');
    return station;
  }

  /** Stored key of the main photo. Two services may share the file: it is only deleted when none uses it. */
  private async mainImage(productId: number | null): Promise<string | null> {
    if (!productId) return null;
    const product = await this.prisma.products.findFirst({
      where: { id: productId, store_id: this.storeId },
      select: { product_images: { where: { is_main: true }, select: { image_url: true }, take: 1 } },
    });
    return product?.product_images?.[0]?.image_url ?? null;
  }

  /** The scoped client is untyped: the declared return is what gives these rows their type. */
  private loadMany(ids: number[]): Promise<service_stations[]> {
    return this.prisma.service_stations.findMany({ where: { store_id: this.storeId, id: { in: ids } } });
  }

  private groupMates(tx: Pick<Tx, 'service_stations'>, station: service_stations) {
    return tx.service_stations.findMany({
      where: { store_id: this.storeId, booking_product_id: station.booking_product_id, id: { not: station.id } },
      select: { id: true, name: true },
    });
  }

  /** Stops offering the station. A station that shared its service leaves the group; a lone one keeps it to reuse it. */
  private async disable(station: service_stations): Promise<void> {
    const store_id = this.storeId;
    const productId = station.booking_product_id;
    await this.prisma.$transaction(async (tx) => {
      const shared = productId ? (await this.groupMates(tx, station)).length > 0 : false;
      await tx.service_stations.updateMany({
        where: { id: station.id, store_id },
        data: { is_bookable: false, ...(shared ? { booking_product_id: null } : {}), updated_at: new Date() },
      });
      if (productId) {
        await tx.service_station_services.deleteMany({ where: { store_id, station_id: station.id, product_id: productId } });
      }
    });
    await this.refreshState(productId);
  }

  private async join(station: service_stations, targetId: number) {
    if (targetId === station.id) throw new BadRequestException('Elige otra estación para agruparlas.');
    const target = await this.load(targetId);
    if (!target.is_bookable || !target.booking_product_id) {
      throw new BadRequestException(`«${target.name}» todavía no se puede reservar. Actívala primero para agruparlas.`);
    }
    if (target.booking_product_id === station.booking_product_id) return { station, windowsFrom: null };
    const previousProductId = station.booking_product_id;
    await assertStationFitsLinkedServices(
      this.prisma,
      this.storeId,
      { id: station.id, name: station.name, rental_block_minutes: target.rental_block_minutes },
      previousProductId,
    );
    await this.prisma.$transaction(async (tx) => {
      await tx.service_stations.updateMany({
        where: { id: station.id, store_id: this.storeId },
        data: { ...this.sharedData(target), booking_product_id: target.booking_product_id, updated_at: new Date() },
      });
      if (previousProductId) {
        await tx.service_station_services.deleteMany({
          where: { store_id: this.storeId, station_id: station.id, product_id: previousProductId },
        });
      }
    });
    await this.refreshState(previousProductId);
    return { station: await this.load(station.id), windowsFrom: target.id };
  }

  /** Gives the station a service of its own again. Nothing to do when it already has one, or has none. */
  private async separate(station: service_stations): Promise<service_stations> {
    if (!station.booking_product_id) return station;
    const productId = station.booking_product_id;
    if (!(await this.groupMates(this.prisma, station)).length) return station;
    await this.prisma.$transaction(async (tx) => {
      await tx.service_stations.updateMany({
        where: { id: station.id, store_id: this.storeId },
        data: { booking_product_id: null, updated_at: new Date() },
      });
      await tx.service_station_services.deleteMany({
        where: { store_id: this.storeId, station_id: station.id, product_id: productId },
      });
    });
    await this.refreshState(productId);
    return this.load(station.id);
  }

  private sharedData(source: service_stations): Prisma.service_stationsUncheckedUpdateManyInput {
    return Object.fromEntries(GROUP_SHARED_FIELDS.map((field) => [field, source[field]]));
  }

  /** Equal stations charge and ask the same: what changes in one is copied to the others. */
  private async shareWithGroup(station: service_stations): Promise<void> {
    if (!station.booking_product_id) return;
    const mates = await this.groupMates(this.prisma, station);
    if (!mates.length) return;
    for (const mate of mates) {
      await assertStationFitsLinkedServices(
        this.prisma,
        this.storeId,
        { ...mate, rental_block_minutes: station.rental_block_minutes },
        station.booking_product_id,
      );
    }
    await this.prisma.service_stations.updateMany({
      where: { store_id: this.storeId, id: { in: mates.map((mate) => mate.id) } },
      data: { ...this.sharedData(station), updated_at: new Date() },
    });
  }

  /** The service as the station says it must be. `current` = the one it is linked to. */
  private async productData(
    station: service_stations,
    offer: StationBookingOfferDto | undefined,
    current: { name: string; service_duration_minutes: number | null } | null,
    previousName?: string,
  ) {
    const mates = current ? await this.groupMates(this.prisma, station) : [];
    const duration = offerDurationMinutes(station, offer?.duration_minutes ?? current?.service_duration_minutes);
    const taxId = stationChargesSpace(station) ? station.rental_tax_category_id : null;
    const activeStations = await this.prisma.service_stations.count({
      where: { store_id: this.storeId, booking_product_id: station.booking_product_id ?? -1, status: 'active', id: { not: station.id } },
    });
    return {
      name: this.offerName(station, offer, current?.name, mates.length > 0, previousName),
      base_price: offerPrice(station, duration),
      product_type: ProductType.SERVICE,
      requires_booking: true,
      requires_station: true,
      booking_mode: BookingMode.FREE_BOOKING,
      // Without a price there is no rate to quote: the booking is free (and may ask a consumable deposit).
      rental_pricing_mode: stationChargesSpace(station) ? ('station_rate' as const) : ('fixed_price' as const),
      service_duration_minutes: duration,
      state: station.status === 'active' || activeStations > 0 ? ProductState.ACTIVE : ProductState.INACTIVE,
      tax_category_ids: taxId ? [taxId] : [],
      ...(taxId ? { tax_inclusive_map: { [taxId]: station.rental_tax_is_inclusive } } : {}),
      ...(offer?.description !== undefined && { description: offer.description?.trim() ?? '' }),
      ...(offer?.image_url !== undefined && {
        images: offer.image_url ? [{ image_url: offer.image_url, is_main: true }] : [],
      }),
      ...(offer?.online !== undefined && { available_for_ecommerce: offer.online }),
    };
  }

  private offerName(
    station: service_stations,
    offer: StationBookingOfferDto | undefined,
    currentName: string | undefined,
    grouped: boolean,
    previousName?: string,
  ): string {
    const chosen = offer?.name?.trim();
    if (chosen) return chosen;
    if (!currentName) return station.name;
    // A group keeps its own name; a lone service follows its station unless the store named it.
    if (grouped) return currentName;
    if (offer?.name !== undefined || currentName === previousName) return station.name;
    return currentName;
  }

  /** The slug carries the station id and is unique in the store: a repeated creation takes the service it finds. */
  private async createProduct(station: service_stations, dto: CreateProductDto) {
    const suffix = offerSlugSuffix(station.id);
    const base = generateSlug(dto.name) || 'estacion';
    // The service this station founded may now belong to its former group: that slug is taken for good.
    const taken = await this.prisma.products.findFirst({
      where: { store_id: this.storeId, slug: `${base}${suffix}`, state: { not: ProductState.ARCHIVED } },
      select: { id: true },
    });
    const slug = taken ? `${base}-${Date.now().toString(36)}${suffix}` : `${base}${suffix}`;
    try {
      const product = await this.products.create({ ...dto, slug } as CreateProductDto);
      return { id: product.id as number, created: true };
    } catch (error) {
      const winner = await this.findOwnProduct(station.id);
      if (winner) return { id: winner.id, created: false };
      throw error;
    }
  }

  /** The service this station founded and no other station uses, even if its link was lost. */
  private findOwnProduct(stationId: number) {
    return this.prisma.products.findFirst({
      where: {
        store_id: this.storeId,
        slug: { endsWith: offerSlugSuffix(stationId) },
        product_type: ProductType.SERVICE,
        requires_station: true,
        state: { not: ProductState.ARCHIVED },
        service_stations_booking_product_fkey: { none: { id: { not: stationId } } },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Links the station to its service. When it starts being booked it also gets hours (without them nobody could book
   * it), and when the service is new for it, its staff. Later saves respect the hours and the staff the store left.
   */
  private async publish(station: service_stations, productId: number, windowsFrom: number | null): Promise<void> {
    const store_id = this.storeId;
    const isNewService = !station.is_bookable || windowsFrom !== null || station.booking_product_id !== productId;
    const week = station.is_bookable ? [] : await this.defaultWeek(station.id);
    await this.prisma.$transaction(async (tx) => {
      await tx.service_stations.updateMany({
        where: { id: station.id, store_id },
        data: { is_bookable: true, booking_product_id: productId, updated_at: new Date() },
      });
      await tx.service_station_services.createMany({
        data: [{ store_id, station_id: station.id, product_id: productId }],
        skipDuplicates: true,
      });
      if (week.length) {
        await tx.service_station_schedules.createMany({
          data: week.map((block) => ({ store_id, station_id: station.id, is_active: true, ...block })),
          skipDuplicates: true,
        });
      }
      if (windowsFrom) await this.copyRateWindows(tx, windowsFrom, station.id);
    });
    if (isNewService) await this.linkStaff(station.id, productId);
  }

  /**
   * The staff of the station can attend its service, so a booking that names a responsible person is accepted.
   * Only adds: who attends each service is still managed in the staff screen. `onlyIds` = the people just added.
   */
  async linkStaff(stationId: number, productId: number, onlyIds?: number[]): Promise<void> {
    const staff = await this.prisma.service_station_providers.findMany({
      where: { store_id: this.storeId, station_id: stationId, ...(onlyIds ? { provider_id: { in: onlyIds } } : {}) },
      select: { provider_id: true },
    });
    if (!staff.length) return;
    await this.prisma.provider_services.createMany({
      data: staff.map(({ provider_id }) => ({ provider_id, product_id: productId })),
      skipDuplicates: true,
    });
  }

  private async copyRateWindows(tx: Tx, fromStationId: number, toStationId: number): Promise<void> {
    const store_id = this.storeId;
    const windows = await tx.service_station_rate_windows.findMany({
      where: { store_id, station_id: fromStationId },
      select: RATE_WINDOW_SELECT,
    });
    await tx.service_station_rate_windows.deleteMany({ where: { store_id, station_id: toStationId } });
    if (windows.length) {
      await tx.service_station_rate_windows.createMany({
        data: windows.map((window) => ({ store_id, station_id: toStationId, ...window })),
      });
    }
  }

  /** The store hours, for a station without its own. Empty when the station already has a schedule. */
  private async defaultWeek(stationId: number) {
    const own = await this.prisma.service_station_schedules.count({ where: { store_id: this.storeId, station_id: stationId } });
    if (own > 0) return [];
    const windows = await this.businessHours.loadStoreWindows(this.storeId);
    const week = [...windows].flatMap(([weekday, blocks]) => blocks.map((block) => ({ weekday, ...block })));
    const source = week.length ? week : FALLBACK_WEEK;
    const order = new Map<number, number>();
    return source.map(({ weekday, start_time, end_time }) => {
      const block_order = order.get(weekday) ?? 0;
      order.set(weekday, block_order + 1);
      return { weekday, block_order, start_time, end_time };
    });
  }

  private async archiveOrphan(productId: number): Promise<void> {
    await this.products.remove(productId, { from_station: true }).catch((error: unknown) =>
      this.logger.error(`Service ${productId} was left without its station: ${error instanceof Error ? error.message : error}`),
    );
  }
}
