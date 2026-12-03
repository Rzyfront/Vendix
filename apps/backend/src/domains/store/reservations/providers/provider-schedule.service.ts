import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  ProviderScheduleItemDto,
  SCHEDULE_TIME_PATTERN,
} from './dto/upsert-provider-schedule.dto';
import { CreateProviderExceptionDto } from './dto/create-provider-exception.dto';
import { BusinessHoursService } from '../business-hours/business-hours.service';
import { ProvidersService } from './providers.service';
import {
  isOvernight,
  validateWeeklyBlocks,
} from '../../../../common/utils/schedule-window.util';

const DAY_NAMES = [
  'domingo',
  'lunes',
  'martes',
  'miércoles',
  'jueves',
  'viernes',
  'sábado',
];

@Injectable()
export class ProviderScheduleService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly businessHours: BusinessHoursService,
    private readonly providersService: ProvidersService,
  ) {}

  /**
   * The provider's weekly schedule. A provider that works the store hours
   * (`uses_store_hours`, Parte 1) gets the store blocks it really offers,
   * each marked `inherited: true` (read-only: they are edited in the store
   * hours). Otherwise its own rows, as before, marked `inherited: false`.
   */
  async getSchedule(providerId: number) {
    const provider = await this.providersService.assertProviderInStore(providerId);
    if (provider.uses_store_hours === true) {
      return this.businessHours.loadProviderBlocks([providerId]);
    }
    const rows = await this.prisma.provider_schedules.findMany({
      where: { provider_id: providerId },
      orderBy: [{ day_of_week: 'asc' }, { block_order: 'asc' }],
    });
    return rows.map((row) => ({ ...row, inherited: false }));
  }

  async upsertSchedule(providerId: number, items: ProviderScheduleItemDto[]) {
    await this.providersService.assertProviderInStore(providerId);

    // Validate + normalize BEFORE touching the DB: an invalid payload
    // fails with 400 while the current schedule stays intact (QUI-968).
    const rows = this.normalizeScheduleItems(items ?? []);

    return this.prisma.$transaction(async (tx: any) => {
      // Saving an own schedule means the provider no longer works the store
      // hours (Parte 1). Going back to the store hours never deletes these rows.
      await tx.service_providers.update({
        where: { id: providerId },
        data: { uses_store_hours: false, updated_at: new Date() },
      });

      // Delete existing schedules
      await tx.provider_schedules.deleteMany({
        where: { provider_id: providerId },
      });

      // Create new schedules. The frontend sends one item per
      // (day_of_week, block_order) pair; items without `block_order`
      // were already assigned per-day counters above so multiple
      // blocks on the same day never collide.
      if (rows.length > 0) {
        try {
          await tx.provider_schedules.createMany({
            data: rows.map((item) => ({
              provider_id: providerId,
              day_of_week: item.day_of_week,
              block_order: item.block_order as number,
              start_time: item.start_time,
              end_time: item.end_time,
              is_active: item.is_active ?? true,
            })),
          });
        } catch (error) {
          // Last line of defense (e.g. two concurrent saves racing the
          // delete+recreate): surface a clear 400 instead of a 500.
          const code = (error as { code?: string })?.code;
          if (code === 'P2002' || code === 'P2000') {
            throw new BadRequestException(
              'Los bloques del horario están duplicados o tienen un formato inválido. Revisa los bloques de cada día e inténtalo de nuevo.',
            );
          }
          throw error;
        }
      }

      const saved = await tx.provider_schedules.findMany({
        where: { provider_id: providerId },
        orderBy: [{ day_of_week: 'asc' }, { block_order: 'asc' }],
      });
      return saved.map((row: Record<string, unknown>) => ({ ...row, inherited: false }));
    });
  }

  /**
   * Validates schedule items and resolves missing `block_order` values
   * with per-day counters. Throws `BadRequestException` (never a raw
   * Prisma error) on: bad time format, overlapping overnight blocks, or a duplicated
   * (day_of_week, block_order) pair within the payload.
   */
  private normalizeScheduleItems(
    items: ProviderScheduleItemDto[],
  ): ProviderScheduleItemDto[] {
    const usedByDay = new Map<number, Set<number>>();

    const normalized = items.map((item) => {
      const dayName = DAY_NAMES[item.day_of_week] ?? `día ${item.day_of_week}`;

      if (
        typeof item.start_time !== 'string' ||
        !SCHEDULE_TIME_PATTERN.test(item.start_time)
      ) {
        throw new BadRequestException(
          `La hora de inicio del ${dayName} no es válida (usa HH:mm de 00:00 a 23:59)`,
        );
      }
      if (
        typeof item.end_time !== 'string' ||
        !SCHEDULE_TIME_PATTERN.test(item.end_time)
      ) {
        throw new BadRequestException(
          `La hora de fin del ${dayName} no es válida (usa HH:mm de 00:00 a 23:59)`,
        );
      }
      const used = usedByDay.get(item.day_of_week) ?? new Set<number>();
      let order = item.block_order;
      if (order === undefined || order === null) {
        order = 0;
        while (used.has(order)) order += 1;
      }
      if (used.has(order)) {
        throw new BadRequestException(
          `El ${dayName} trae dos bloques con el mismo orden (${order})`,
        );
      }
      used.add(order);
      usedByDay.set(item.day_of_week, used);

      return { ...item, block_order: order };
    });

    // S21: end <= start means the block ends the next day (00:00-00:00 = 24 h).
    // Blocks that cross midnight must not overlap another block of the same day
    // nor the previous day's spill. QUI-1037: la comprobación corre SIEMPRE, no
    // solo cuando hay bloques nocturnos; antes un payload diurno con dos bloques
    // cruzados se guardaba con 200 aunque la UI lo bloqueara.
    {
      const invalid = validateWeeklyBlocks(
        normalized.map((item) => ({
          day: item.day_of_week,
          start_time: item.start_time,
          end_time: item.end_time,
        })),
        // A block of length 0 is only valid as the explicit 24 h `00:00-00:00`.
        { rejectZeroLength: true },
      );
      if (invalid) {
        const dayName = DAY_NAMES[invalid.day] ?? `día ${invalid.day}`;
        throw new BadRequestException(
          invalid.reason === 'zero'
            ? `El bloque del ${dayName} empieza y termina a la misma hora: usa 00:00 a 00:00 para atender las 24 horas`
            : `Los bloques del ${dayName} se cruzan entre sí o con el bloque que termina de madrugada del día anterior`,
        );
      }
    }
    return normalized;
  }

  async getExceptions(providerId: number, dateFrom?: string, dateTo?: string) {
    await this.providersService.assertProviderInStore(providerId);

    const where: any = { provider_id: providerId };

    if (dateFrom || dateTo) {
      where.date = {};
      if (dateFrom) where.date.gte = new Date(dateFrom);
      if (dateTo) where.date.lte = new Date(dateTo);
    }

    return this.prisma.provider_exceptions.findMany({
      where,
      orderBy: { date: 'asc' },
    });
  }

  async createException(providerId: number, dto: CreateProviderExceptionDto) {
    await this.providersService.assertProviderInStore(providerId);

    return this.prisma.provider_exceptions.create({
      data: {
        provider_id: providerId,
        date: new Date(dto.date),
        is_unavailable: dto.is_unavailable ?? true,
        custom_start_time: dto.custom_start_time,
        custom_end_time: dto.custom_end_time,
        reason: dto.reason,
      },
    });
  }

  async deleteException(exceptionId: number, providerId?: number) {
    if (providerId !== undefined) {
      await this.providersService.assertProviderInStore(providerId);
    }

    const storeId = RequestContextService.getContext()?.store_id;
    const exception = await this.prisma.provider_exceptions.findFirst({
      where: {
        id: exceptionId,
        ...(providerId !== undefined && { provider_id: providerId }),
        ...(storeId != null && { provider: { store_id: storeId } }),
      },
    });

    if (!exception) {
      throw new NotFoundException(`Excepcion #${exceptionId} no encontrada`);
    }

    await this.prisma.provider_exceptions.deleteMany({
      where: {
        id: exception.id,
        provider_id: exception.provider_id,
        ...(storeId != null && { provider: { store_id: storeId } }),
      },
    });
  }
}
