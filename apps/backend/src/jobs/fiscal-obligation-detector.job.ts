import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type Redis from 'ioredis';

import { REDIS_CLIENT } from '../common/redis/redis.module';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { FiscalStatusService } from '../common/services/fiscal-status.service';
import type { FiscalDetectorSignals } from '../common/interfaces/fiscal-status.interface';
import { COMPLETED_SALE_STATES } from '../domains/store/analytics/analytics-metrics.contract';
import {
  bogotaYear,
  bogotaYearStart,
  evaluateRevenueOverUvt,
  resolveUvtValue,
} from './fiscal-revenue-threshold.util';

const TRANSACTION_COUNT_THRESHOLD = 120;
const B2B_INVOICE_SHARE_THRESHOLD = 0.25;
const CACHE_TTL_SECONDS = 24 * 60 * 60;

@Injectable()
export class FiscalObligationDetectorJob {
  private readonly logger = new Logger(FiscalObligationDetectorJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly fiscalStatus: FiscalStatusService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  @Cron('0 3 * * *')
  async handleNightlyDetection(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('Fiscal obligation detector already running, skipping');
      return;
    }

    this.isRunning = true;
    try {
      const organizations = await this.prisma.organizations.findMany({
        where: { state: { in: ['active', 'draft'] } },
        select: { id: true },
        orderBy: { id: 'asc' },
      });

      for (const organization of organizations) {
        await this.detectOrganization(organization.id);
      }
    } catch (error: any) {
      this.logger.error(
        `Fiscal obligation detector failed: ${error?.message ?? error}`,
      );
    } finally {
      this.isRunning = false;
    }
  }

  async detectOrganization(organization_id: number): Promise<void> {
    const organization = await this.prisma.organizations.findUnique({
      where: { id: organization_id },
      select: { id: true, fiscal_scope: true },
    });
    if (!organization) return;

    const stores = await this.prisma.stores.findMany({
      where: { organization_id, is_active: true },
      select: { id: true },
      orderBy: { id: 'asc' },
    });

    const targets =
      organization.fiscal_scope === 'ORGANIZATION'
        ? [null]
        : stores.map((store) => store.id);
    const cachePayload: Record<string, FiscalDetectorSignals> = {};

    for (const store_id of targets) {
      const signals = await this.calculateSignals(organization_id, store_id);
      await this.fiscalStatus.applyDetectorSignals({
        organization_id,
        store_id,
        signals,
      });
      cachePayload[store_id === null ? 'organization' : String(store_id)] =
        signals;
    }

    await this.redis.set(
      this.cacheKey(organization_id),
      JSON.stringify({
        organization_id,
        evaluated_at: new Date().toISOString(),
        fiscal_scope: organization.fiscal_scope,
        targets: cachePayload,
      }),
      'EX',
      CACHE_TTL_SECONDS,
    );
  }

  async invalidateAndReevaluate(
    organization_id: number,
    delayMs = 5000,
  ): Promise<void> {
    await this.redis.del(this.cacheKey(organization_id));
    setTimeout(() => {
      this.detectOrganization(organization_id).catch((error: any) =>
        this.logger.warn(
          `Deferred fiscal detection failed for org=${organization_id}: ${error?.message ?? error}`,
        ),
      );
    }, delayMs);
  }

  private async calculateSignals(
    organization_id: number,
    store_id: number | null,
  ): Promise<FiscalDetectorSignals> {
    const now = new Date();
    const currentYear = bogotaYear(now);
    const previousYear = currentYear - 1;
    const tenantWhere: Record<string, unknown> = { organization_id };
    if (store_id !== null) tenantWhere.store_id = store_id;
    // Ventas de la tienda (alcance STORE) o de todas las tiendas de la
    // organización (alcance ORGANIZATION).
    const orderScope =
      store_id === null ? { stores: { organization_id } } : { store_id };

    const [
      organization,
      store,
      currentUvtRow,
      previousUvtRow,
      currentRevenue,
      previousRevenue,
      transactionCount,
      invoiceCount,
      b2bInvoiceCount,
      activeEmployees,
    ] = await Promise.all([
      this.prisma.organizations.findUnique({
        where: { id: organization_id },
        select: {
          tax_id: true,
          account_type: true,
          legal_name: true,
          created_at: true,
        },
      }),
      store_id === null
        ? Promise.resolve(null)
        : this.prisma.stores.findFirst({
            where: { id: store_id, organization_id },
            select: { created_at: true },
          }),
      this.findUvt(organization_id, currentYear),
      this.findUvt(organization_id, previousYear),
      this.operatingRevenue(orderScope, bogotaYearStart(currentYear), now),
      this.operatingRevenue(
        orderScope,
        bogotaYearStart(previousYear),
        bogotaYearStart(currentYear),
      ),
      this.prisma.orders.count({
        where: {
          ...orderScope,
          state: { in: [...COMPLETED_SALE_STATES] },
        } as any,
      }),
      this.prisma.invoices.count({
        where: {
          ...tenantWhere,
          invoice_type: 'sales_invoice',
          status: { not: 'cancelled' },
        } as any,
      }),
      this.prisma.invoices.count({
        where: {
          ...tenantWhere,
          invoice_type: 'sales_invoice',
          status: { not: 'cancelled' },
          customer_tax_id: { not: null },
        } as any,
      }),
      this.prisma.employees.count({
        where: { organization_id, status: 'active' },
      }),
    ]);

    const b2bShare =
      invoiceCount > 0 ? Number(b2bInvoiceCount) / Number(invoiceCount) : 0;

    // QUI-1286: ingresos operativos sin IVA (no facturas con IVA de toda la
    // historia), del año en curso proyectado y del año anterior, contra
    // 3.500 UVT de cada año. Regla y fuentes en fiscal-revenue-threshold.util.
    const observedFrom =
      store?.created_at ?? organization?.created_at ?? bogotaYearStart(currentYear);
    const revenueCheck = evaluateRevenueOverUvt({
      now,
      currentYearRevenue: currentRevenue,
      previousYearRevenue: previousRevenue,
      observedFrom,
      currentUvt: resolveUvtValue(currentYear, currentUvtRow),
      previousUvt: resolveUvtValue(previousYear, previousUvtRow),
    });

    return {
      revenue_over_uvt: revenueCheck.over,
      transaction_volume: transactionCount >= TRANSACTION_COUNT_THRESHOLD,
      b2b_invoices:
        invoiceCount >= 3 && b2bShare >= B2B_INVOICE_SHARE_THRESHOLD,
      legal_person: Boolean(organization?.tax_id || organization?.legal_name),
      active_employees: activeEmployees > 0,
      evaluated_at: now.toISOString(),
    };
  }

  /**
   * UVT del año registrada por la organización (la general, sin entidad
   * contable, primero), o null para usar la oficial.
   */
  private async findUvt(
    organization_id: number,
    year: number,
  ): Promise<number | null> {
    const row =
      (await this.prisma.uvt_values.findFirst({
        where: { organization_id, year, accounting_entity_id: null },
        select: { value_cop: true },
      })) ??
      (await this.prisma.uvt_values.findFirst({
        where: { organization_id, year },
        select: { value_cop: true },
      }));
    return row ? Number(row.value_cop) : null;
  }

  /**
   * Ingreso operativo (contrato de analítica: subtotal − descuentos + envío
   * sin su impuesto; el IVA no es ingreso) de las ventas completadas en
   * [from, to).
   */
  private async operatingRevenue(
    orderScope: Record<string, unknown>,
    from: Date,
    to: Date,
  ): Promise<number> {
    const sums = await this.prisma.orders.aggregate({
      where: {
        ...orderScope,
        state: { in: [...COMPLETED_SALE_STATES] },
        created_at: { gte: from, lt: to },
      } as any,
      _sum: {
        subtotal_amount: true,
        discount_amount: true,
        shipping_cost: true,
        shipping_tax_amount: true,
      },
    });
    const sum = sums._sum;
    return (
      Number(sum.subtotal_amount ?? 0) -
      Number(sum.discount_amount ?? 0) +
      (Number(sum.shipping_cost ?? 0) - Number(sum.shipping_tax_amount ?? 0))
    );
  }

  private cacheKey(organization_id: number): string {
    return `fiscal:detector:org:${organization_id}:v1`;
  }
}
