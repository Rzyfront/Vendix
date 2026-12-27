import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { RequestContextService } from '../context/request-context.service';
import {
  storeSupportsLodging,
  storeSupportsServiceStations,
} from '../helpers/industry-capabilities.helper';
import { AccessGateModeService } from './access-gate-mode.service';
import { industryAllowsKey, isIndustryAlwaysEnforced } from './module-industries';

const BLOCKED =
  'Este módulo no está disponible para el tipo de negocio de esta tienda.';

/**
 * El bloqueo por tipo de negocio de las pantallas (`IndustryModuleGuard`,
 * `ServiceIndustryGuard`, `LodgingIndustryGuard`) para quien no entra por HTTP:
 * las herramientas de Vex llaman al servicio directo y se lo saltarían.
 *
 * Devuelve la razón, o `null` si se puede seguir.
 */
@Injectable()
export class StoreModuleGateService {
  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly modeService: AccessGateModeService,
  ) {}

  /** Igual que la pantalla: en modo `audit` no bloquea. */
  async blockFor(moduleKey: string): Promise<string | null> {
    const store = await this.store();
    if (!store || industryAllowsKey(moduleKey, store.industries)) return null;
    const enforce =
      isIndustryAlwaysEnforced(moduleKey) ||
      (await this.modeService.modeForStore(store.id)) === 'enforce';
    return enforce ? BLOCKED : null;
  }

  async blockForServiceStations(): Promise<string | null> {
    const store = await this.store();
    return !store || storeSupportsServiceStations(store.industries)
      ? null
      : BLOCKED;
  }

  async blockForLodging(): Promise<string | null> {
    const store = await this.store();
    return !store || storeSupportsLodging(store.industries) ? null : BLOCKED;
  }

  private async store() {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return null;
    return this.globalPrisma.stores.findUnique({
      where: { id: storeId },
      select: { id: true, industries: true },
    });
  }
}
