import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  storeSupportsLodging,
  storeSupportsServiceStations,
} from '@common/helpers/industry-capabilities.helper';

/**
 * Industry gate of the staff arrival actions of a booking (`check-in`,
 * `mark-arriving`): they feed the attention queue of service stores and the
 * hotel check-in, so only stores with `service` or `hospitality` reach them.
 * Any other store gets 403 `BOOKING_ARRIVAL_INDUSTRY_001`. Mirrors the agenda
 * UI (`booking-industry-actions.util.ts`). Same pass-through cases as
 * `LodgingIndustryGuard`: no store in context or unknown store belong to other
 * layers.
 */
@Injectable()
export class BookingArrivalIndustryGuard implements CanActivate {
  private readonly logger = new Logger(BookingArrivalIndustryGuard.name);

  constructor(private readonly globalPrisma: GlobalPrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const storeId = req?.user?.store_id as number | null | undefined;
    if (!storeId) return true;

    const store = await this.globalPrisma.stores.findUnique({
      where: { id: storeId },
      select: { industries: true },
    });
    if (!store) return true;
    if (storeSupportsServiceStations(store.industries) || storeSupportsLodging(store.industries)) {
      return true;
    }

    this.logger.warn(
      `Blocked booking arrival: store_id=${storeId} industries=[${(store.industries ?? []).join(',') || 'none'}]`,
    );
    throw new VendixHttpException(ErrorCodes.BOOKING_ARRIVAL_INDUSTRY_001, undefined, {
      store_id: storeId,
      industries: store.industries ?? [],
    });
  }
}
