import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { normalizeSearchText } from '@common/utils/search-text.util';
import { DispatchCourierNameDto } from './dto';

const COURIER_SELECT = {
  id: true,
  name: true,
  normalized_name: true,
  uses_count: true,
  last_used_at: true,
} as const;

type CourierRow = Prisma.dispatch_couriersGetPayload<{
  select: typeof COURIER_SELECT;
}>;

export interface DispatchCourierView {
  id: number;
  name: string;
  uses_count: number;
  last_used_at: Date | null;
  /** «Juan P.» se parece a «Juan»: candidato a unir. */
  similar_to: { id: number; name: string } | null;
}

/** Texto como se muestra: sin espacios al borde ni repetidos. */
export function cleanCourierName(name: unknown): string {
  return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Nombres de quien lleva el despacho, por tienda. `dispatch_notes.courier_name`
 * es texto propio de cada remisión y ninguna operación de aquí lo toca.
 */
@Injectable()
export class DispatchCouriersService {
  private readonly logger = new Logger(DispatchCouriersService.name);

  constructor(private readonly prisma: StorePrismaService) {}

  /** Los más usados primero. */
  async findAll(): Promise<DispatchCourierView[]> {
    const rows: CourierRow[] = await this.prisma.dispatch_couriers.findMany({
      where: { store_id: this.storeId() },
      select: COURIER_SELECT,
      orderBy: [
        { uses_count: 'desc' },
        { last_used_at: { sort: 'desc', nulls: 'last' } },
        { name: 'asc' },
      ],
    });
    const byName = new Map(rows.map((row) => [row.normalized_name, row]));
    return rows.map((row) => this.view(row, similarTo(row, byName)));
  }

  async create(dto: DispatchCourierNameDto): Promise<DispatchCourierView> {
    const store_id = this.storeId();
    const { name, normalized_name } = this.parse(dto.name);
    return this.orDuplicate(async () =>
      this.view(
        await this.prisma.dispatch_couriers.create({
          data: { store_id, name, normalized_name },
          select: COURIER_SELECT,
        }),
      ),
    );
  }

  async update(id: number, dto: DispatchCourierNameDto): Promise<DispatchCourierView> {
    const store_id = this.storeId();
    const { name, normalized_name } = this.parse(dto.name);
    return this.orDuplicate(async () => {
      const { count } = await this.prisma.dispatch_couriers.updateMany({
        where: { id, store_id },
        data: { name, normalized_name, updated_at: new Date() },
      });
      if (count === 0) {
        throw new VendixHttpException(ErrorCodes.DSP_COURIER_FIND_001);
      }
      return this.view(
        await this.prisma.dispatch_couriers.findFirst({
          where: { id, store_id },
          select: COURIER_SELECT,
        }),
      );
    });
  }

  /** `id` desaparece y sus despachos se suman a `into_id`. */
  async merge(id: number, into_id: number): Promise<DispatchCourierView> {
    if (id === into_id) {
      throw new VendixHttpException(ErrorCodes.DSP_COURIER_MERGE_001);
    }
    const store_id = this.storeId();
    const merged: CourierRow = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        // Bloqueo en orden de id: dos uniones cruzadas no se traban, y un
        // despacho que suma uso al mismo nombre espera.
        const rows = await tx.$queryRaw<
          { id: number; uses_count: number; last_used_at: Date | null }[]
        >(Prisma.sql`
          SELECT id, uses_count, last_used_at
          FROM dispatch_couriers
          WHERE store_id = ${store_id} AND id IN (${id}, ${into_id})
          ORDER BY id
          FOR UPDATE`);
        const from = rows.find((row) => row.id === id);
        const into = rows.find((row) => row.id === into_id);
        if (!from || !into) {
          throw new VendixHttpException(ErrorCodes.DSP_COURIER_FIND_001);
        }
        await tx.dispatch_couriers.deleteMany({ where: { id, store_id } });
        return tx.dispatch_couriers.update({
          where: { id: into_id },
          data: {
            uses_count: into.uses_count + from.uses_count,
            last_used_at: latest(into.last_used_at, from.last_used_at),
            updated_at: new Date(),
          },
          select: COURIER_SELECT,
        });
      },
    );
    return this.view(merged);
  }

  async remove(id: number): Promise<{ id: number; deleted: true }> {
    const { count } = await this.prisma.dispatch_couriers.deleteMany({
      where: { id, store_id: this.storeId() },
    });
    if (count === 0) {
      throw new VendixHttpException(ErrorCodes.DSP_COURIER_FIND_001);
    }
    return { id, deleted: true };
  }

  /**
   * Guarda el nombre usado en un despacho ya confirmado, o le suma un uso si
   * existe. Nunca lanza: el despacho ya quedó hecho.
   */
  async recordUse(store_id: number, courier_name: unknown): Promise<void> {
    const name = cleanCourierName(courier_name).slice(0, 255);
    const normalized_name = normalizeSearchText(name);
    if (!normalized_name) return;
    try {
      await this.prisma.$executeRaw(Prisma.sql`
        INSERT INTO dispatch_couriers (store_id, name, normalized_name, uses_count, last_used_at)
        VALUES (${store_id}, ${name}, ${normalized_name}, 1, now())
        ON CONFLICT (store_id, normalized_name) DO UPDATE
        SET uses_count = dispatch_couriers.uses_count + 1,
            last_used_at = now(),
            updated_at = now()`);
    } catch (error) {
      this.logger.error(
        `No se guardó el nombre del domiciliario en la tienda #${store_id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private parse(raw: string): { name: string; normalized_name: string } {
    const name = cleanCourierName(raw);
    const normalized_name = normalizeSearchText(name);
    if (!normalized_name) {
      throw new VendixHttpException(ErrorCodes.DSP_COURIER_NAME_001);
    }
    return { name, normalized_name };
  }

  private async orDuplicate<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.DSP_COURIER_DUP_001);
      }
      throw error;
    }
  }

  private view(
    row: CourierRow | null,
    similar_to: DispatchCourierView['similar_to'] = null,
  ): DispatchCourierView {
    if (!row) throw new VendixHttpException(ErrorCodes.DSP_COURIER_FIND_001);
    const { id, name, uses_count, last_used_at } = row;
    return { id, name, uses_count, last_used_at, similar_to };
  }

  private storeId(): number {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return store_id;
  }
}

/**
 * El nombre más largo que sea su comienzo por palabras: «juan» de «juan p». Solo
 * si se usa igual o más: al unir queda ese, y no debe ganar el que casi no se usa.
 * Al revés, «juan» sugiere «juan p» si se usa menos y es el único que empieza así.
 */
function similarTo(
  row: CourierRow,
  byName: Map<string, CourierRow>,
): { id: number; name: string } | null {
  const words = row.normalized_name.split(' ');
  for (let size = words.length - 1; size > 0; size--) {
    const match = byName.get(words.slice(0, size).join(' '));
    if (match && match.uses_count >= row.uses_count) return { id: match.id, name: match.name };
  }
  const longer = [...byName.values()].filter((other) =>
    other.normalized_name.startsWith(`${row.normalized_name} `),
  );
  if (longer.length === 1 && longer[0].uses_count > row.uses_count) {
    return { id: longer[0].id, name: longer[0].name };
  }
  return null;
}

function latest(a: Date | null, b: Date | null): Date | null {
  if (!a || !b) return a ?? b;
  return a > b ? a : b;
}
