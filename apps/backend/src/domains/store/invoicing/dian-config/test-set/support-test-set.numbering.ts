import type { dian_configurations, invoice_resolutions } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { parsePlausibleFiscalDate } from '../../../../../common/utils/fiscal-date.util';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertNoCrossTenantNumberingOverlap } from '../../utils/cross-tenant-numbering-guard.util';
import { assertNoSameIssuerRangeOverlap } from '../../utils/same-issuer-numbering.util';
import type { CreateSupportTestNumberingDto } from '../dto/support-test-set.dto';
import { supportTestSetExecutor } from './support-test-set.executor';
import {
  buildSupportTestSetView,
  type SupportTestSetView,
} from './support-test-set.verdict';

const DOCUMENT_TYPE = 'support_document' as const;

export interface SupportTestNumberingView {
  id: number;
  prefix: string;
  resolution_number: string;
  range_from: number;
  range_to: number;
  valid_from: Date;
  valid_to: Date;
  /** Números que quedan por usar. */
  available: number;
}

export type SupportTestSetPanel = SupportTestSetView & {
  test_numberings: SupportTestNumberingView[];
};

/** Todo lo que la pantalla del set necesita, en una sola lectura. */
export async function buildSupportTestSetPanel(
  prisma: StorePrismaService,
  config: { accounting_entity_id: number; last_test_result: unknown },
): Promise<SupportTestSetPanel> {
  const rows = await prisma.invoice_resolutions.findMany({
    where: {
      accounting_entity_id: config.accounting_entity_id,
      document_type: DOCUMENT_TYPE,
      archived_at: null,
    },
    orderBy: { id: 'desc' },
  });
  return {
    ...buildSupportTestSetView(config.last_test_result),
    test_numberings: rows
      .filter((row) => supportTestSetExecutor.isTestNumbering(row))
      .map(toView),
  };
}

/**
 * Registra la numeración de pruebas del portal para la empresa de la
 * configuración. Nace INACTIVA y marcada: ningún documento real la puede tomar.
 * Repetir el prefijo corrige la que ya existe, siempre que sea de pruebas.
 */
export async function saveSupportTestNumbering(
  prisma: StorePrismaService,
  config: dian_configurations,
  dto: CreateSupportTestNumberingDto,
): Promise<SupportTestNumberingView> {
  if (config.configuration_type !== DOCUMENT_TYPE) {
    throw new VendixHttpException(
      ErrorCodes.DIAN_SUPPORT_SET_004,
      'Esta numeración de pruebas solo se registra en la configuración de documento soporte.',
      { dian_configuration_id: config.id },
    );
  }
  if (dto.range_from > dto.range_to) {
    throw invalid('El número final tiene que ser mayor o igual que el inicial.');
  }
  const valid_from = parsePlausibleFiscalDate('válida desde', dto.valid_from);
  const valid_to = parsePlausibleFiscalDate('válida hasta', dto.valid_to);
  if (valid_from > valid_to) {
    throw invalid('La fecha final tiene que ser posterior a la inicial.');
  }

  const row = await prisma
    .withoutScope()
    .$transaction(async (tx: any): Promise<invoice_resolutions> => {
      const existing: invoice_resolutions | null =
        await tx.invoice_resolutions.findFirst({
          where: {
            accounting_entity_id: config.accounting_entity_id,
            document_type: DOCUMENT_TYPE,
            prefix: { equals: dto.prefix, mode: 'insensitive' },
          },
        });
      if (existing && !existing.is_test_numbering) {
        throw new VendixHttpException(
          ErrorCodes.INVOICING_RESOLUTION_007,
          `El prefijo ${dto.prefix} ya es de otra numeración de esta empresa. Escribe el prefijo de pruebas que muestra el portal de la DIAN.`,
          { resolution_id: existing.id, prefix: dto.prefix },
        );
      }
      const guard = {
        lock_in_transaction: true,
        accounting_entity_id: config.accounting_entity_id,
        document_type: DOCUMENT_TYPE,
        prefix: dto.prefix,
        range_from: dto.range_from,
        range_to: dto.range_to,
        ...(existing ? { exclude_resolution_id: existing.id } : {}),
      };
      await assertNoSameIssuerRangeOverlap(tx, {
        ...guard,
        organization_id: config.organization_id,
      });
      await assertNoCrossTenantNumberingOverlap(tx, guard);

      const data = {
        resolution_number: dto.resolution_number,
        resolution_date: valid_from,
        range_from: dto.range_from,
        range_to: dto.range_to,
        valid_from,
        valid_to,
        is_active: false,
        is_test_numbering: true,
        archived_at: null,
        // Corregir el rango no puede volver a ofrecer números ya enviados.
        current_number:
          existing && existing.current_number >= dto.range_from
            ? existing.current_number
            : dto.range_from - 1,
      };
      return existing
        ? tx.invoice_resolutions.update({ where: { id: existing.id }, data })
        : tx.invoice_resolutions.create({
            data: {
              ...data,
              organization_id: config.organization_id,
              store_id: config.store_id,
              accounting_entity_id: config.accounting_entity_id,
              document_type: DOCUMENT_TYPE,
              prefix: dto.prefix,
            },
          });
    });
  return toView(row);
}

function invalid(message: string): VendixHttpException {
  return new VendixHttpException(ErrorCodes.DIAN_SUPPORT_SET_004, message);
}

function toView(row: invoice_resolutions): SupportTestNumberingView {
  const next = Math.max(row.range_from, (row.current_number ?? 0) + 1);
  return {
    id: row.id,
    prefix: row.prefix,
    resolution_number: row.resolution_number,
    range_from: row.range_from,
    range_to: row.range_to,
    valid_from: row.valid_from,
    valid_to: row.valid_to,
    available: Math.max(0, row.range_to - next + 1),
  };
}
