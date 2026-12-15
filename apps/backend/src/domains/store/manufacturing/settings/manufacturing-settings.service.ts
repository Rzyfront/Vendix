import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  entityAccountProblem,
  WIP_ACCOUNT_RULE,
} from '../../accounting/shared/entity-account-code';
import {
  ManufacturingCostMethod,
  UpdateManufacturingSettingsDto,
} from '../dto';

export interface ManufacturingSettingsView {
  default_input_location_id: number | null;
  default_output_location_id: number | null;
  cost_method: ManufacturingCostMethod;
  lot_required: boolean;
  wip_account_id: number | null;
}

export const DEFAULT_MANUFACTURING_SETTINGS: ManufacturingSettingsView = {
  default_input_location_id: null,
  default_output_location_id: null,
  cost_method: 'fifo',
  lot_required: false,
  wip_account_id: null,
};

/**
 * Configuración de planta (una fila por tienda). Sin fila devuelve los
 * valores por defecto; el primer PATCH crea la fila.
 */
@Injectable()
export class ManufacturingSettingsService {
  constructor(private readonly prisma: StorePrismaService) {}

  private requireStoreId(): number {
    const store_id = RequestContextService.getContext()?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return store_id;
  }

  async get(): Promise<ManufacturingSettingsView> {
    this.requireStoreId();
    const row = await this.prisma.manufacturing_settings.findFirst();
    if (!row) return { ...DEFAULT_MANUFACTURING_SETTINGS };
    return {
      default_input_location_id: row.default_input_location_id,
      default_output_location_id: row.default_output_location_id,
      cost_method: (row.cost_method === 'cpp' ? 'cpp' : 'fifo'),
      lot_required: row.lot_required,
      wip_account_id: row.wip_account_id,
    };
  }

  async update(
    dto: UpdateManufacturingSettingsDto,
  ): Promise<ManufacturingSettingsView> {
    const store_id = this.requireStoreId();

    for (const location_id of [
      dto.default_input_location_id,
      dto.default_output_location_id,
    ]) {
      if (location_id != null) {
        const location = await this.prisma.inventory_locations.findFirst({
          where: { id: location_id },
          select: { id: true },
        });
        if (!location) {
          throw new VendixHttpException(ErrorCodes.MFG_INVALID_LOCATION);
        }
      }
    }

    const existing = await this.prisma.manufacturing_settings.findFirst({
      select: { id: true, wip_account_id: true },
    });
    // r8 H10: validated only when it changes (a link saved before the rule
    // must not block saving the other settings).
    if (
      dto.wip_account_id != null &&
      Number(dto.wip_account_id) !== Number(existing?.wip_account_id)
    ) {
      await this.assertWipAccount(dto.wip_account_id);
    }

    const data = {
      ...(dto.default_input_location_id !== undefined && {
        default_input_location_id: dto.default_input_location_id,
      }),
      ...(dto.default_output_location_id !== undefined && {
        default_output_location_id: dto.default_output_location_id,
      }),
      ...(dto.cost_method !== undefined && { cost_method: dto.cost_method }),
      ...(dto.lot_required !== undefined && { lot_required: dto.lot_required }),
      ...(dto.wip_account_id !== undefined && {
        wip_account_id: dto.wip_account_id,
      }),
      updated_at: new Date(),
    };

    if (existing) {
      await this.prisma.manufacturing_settings.update({
        where: { id: existing.id },
        data,
      });
    } else {
      await this.prisma.manufacturing_settings.create({
        data: { store_id, ...data },
      });
    }
    return this.get();
  }

  /**
   * r4 H4 — the work-in-process account is an entity account like the
   * category ones: it must be in the PUC the store posts to (the scoped
   * client reads only the store's accounting entity), active, auxiliary and
   * of 1410/71. Nothing posts to it yet; validating on save keeps a foreign
   * account from entering silently the day it does.
   */
  private async assertWipAccount(account_id: number): Promise<void> {
    const account = await this.prisma.chart_of_accounts.findFirst({
      where: { id: account_id },
      select: { code: true, name: true, is_active: true, accepts_entries: true },
    });
    const problem = account
      ? entityAccountProblem(account.code, account, WIP_ACCOUNT_RULE)
      : 'la cuenta elegida no existe en el plan de cuentas de esta tienda. Elige una cuenta de Contabilidad → Plan de Cuentas';
    if (problem) {
      throw new VendixHttpException(
        ErrorCodes.ACC_ENTITY_ACCOUNT_001,
        `${WIP_ACCOUNT_RULE.entity_label} no se guardó: ${problem}.`,
        { wip_account_id: account_id },
      );
    }
  }
}
