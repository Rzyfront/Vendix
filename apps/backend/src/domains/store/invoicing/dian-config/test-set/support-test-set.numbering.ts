import type { dian_configurations, invoice_resolutions } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { parsePlausibleFiscalDate } from '../../../../../common/utils/fiscal-date.util';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertNoCrossTenantNumberingOverlap } from '../../utils/cross-tenant-numbering-guard.util';
import {
  lockResolutionForMaintenance,
  lockResolutionSeries,
} from '../../utils/resolution-selection.util';
import { assertNoSameIssuerRangeOverlap } from '../../utils/same-issuer-numbering.util';
import type { CreateSupportTestNumberingDto } from '../dto/support-test-set.dto';
import { supportTestSetExecutor } from './support-test-set.executor';
import {
  buildSupportTestSetView,
  readUsedNumbers,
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
 * Repetir el prefijo corrige la que ya existe, siempre que sea de pruebas; una
 * registrada como normal solo se convierte si está desactivada y sin usar.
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
  if (valid_from >= valid_to) {
    throw invalid('La fecha final tiene que ser posterior a la inicial.');
  }

  const row = await prisma
    .withoutScope()
    .$transaction(async (tx: any): Promise<invoice_resolutions> => {
      // El prefijo es único por empresa, sin importar el tipo de documento.
      const findByPrefix = (): Promise<invoice_resolutions | null> =>
        tx.invoice_resolutions.findFirst({
          where: {
            accounting_entity_id: config.accounting_entity_id,
            prefix: { equals: dto.prefix, mode: 'insensitive' },
          },
          orderBy: [{ is_test_numbering: 'desc' }, { id: 'asc' }],
        });
      const found = await findByPrefix();
      const series = {
        accounting_entity_id: config.accounting_entity_id,
        document_type: DOCUMENT_TYPE,
      };
      if (found) {
        await lockResolutionForMaintenance(tx, found, {
          issuer: { ...series, prefixes: [dto.prefix] },
        });
      } else {
        if (config.store_id != null) {
          await lockResolutionSeries(tx, {
            ...series,
            store_id: config.store_id,
          });
        }
        await lockResolutionSeries(tx, series);
      }
      // Se decide con lo leído BAJO el candado, no con la primera lectura.
      const existing = await findByPrefix();
      if (existing) assertUsableForTests(existing, dto.prefix);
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
        archived_by_user_id: null,
        current_number: counterFor(existing, dto, config.last_test_result),
      };
      if (existing) {
        // El envío reserva sin este candado: si tomó números después de leer la
        // fila, no se escribe, porque el contador volvería atrás.
        const updated = await tx.invoice_resolutions.updateMany({
          where: {
            id: existing.id,
            current_number: existing.current_number,
            is_active: false,
          },
          data,
        });
        if (updated.count === 0) {
          throw new VendixHttpException(
            ErrorCodes.DIAN_TEST_SET_002,
            'Un envío está usando esta numeración. Espera a que termine y vuelve a guardarla.',
            { dian_configuration_id: config.id, resolution_id: existing.id },
          );
        }
        return { ...existing, ...data };
      }
      return tx.invoice_resolutions.create({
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

/**
 * Contador para el rango corregido: no vuelve a ofrecer números enviados y no
 * descuenta los que nunca se usaron. Sin usar, `current_number` es el inicio
 * menos uno: no prueba que algo se haya enviado.
 */
function counterFor(
  existing: invoice_resolutions | null,
  dto: Pick<CreateSupportTestNumberingDto, 'range_from' | 'range_to'>,
  last_test_result: unknown,
): number {
  const unused = dto.range_from - 1;
  if (!existing) return unused;
  const used = readUsedNumbers(last_test_result).filter(
    (block) => block.resolution_id === existing.id,
  );
  const { current_number, range_from } = existing;
  // Una reserva que el resultado todavía no registra también cuenta.
  if (
    current_number >= range_from &&
    !used.some((block) => block.to >= current_number)
  ) {
    used.push({
      resolution_id: existing.id,
      from: range_from,
      to: current_number,
    });
  }
  return Math.max(
    unused,
    ...used
      .filter(
        (block) => block.from <= dto.range_to && block.to >= dto.range_from,
      )
      .map((block) => block.to),
  );
}

/**
 * Quien ya registró sus pruebas como numeración normal puede convertirla, pero
 * solo tras desactivarla y si no se ha usado: así no se toma una real por error.
 */
function assertUsableForTests(row: invoice_resolutions, prefix: string): void {
  if (row.is_test_numbering) return;
  const unused = row.current_number < row.range_from;
  const convertible = row.document_type === DOCUMENT_TYPE && unused;
  if (convertible && !row.is_active) return;
  throw new VendixHttpException(
    ErrorCodes.INVOICING_RESOLUTION_007,
    convertible
      ? `El prefijo ${prefix} ya está registrado como numeración normal. Si es el de pruebas, desactívala en Resoluciones y vuelve a guardarla aquí.`
      : unused
        ? `El prefijo ${prefix} ya es de otra numeración de esta empresa. Si es el de pruebas, cambia el prefijo de esa numeración en Resoluciones y vuelve a guardarla aquí.`
        : `El prefijo ${prefix} ya es de una numeración que esta empresa ya usó. Revisa el prefijo de pruebas que muestra el portal de la DIAN.`,
    { resolution_id: row.id, prefix },
  );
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
