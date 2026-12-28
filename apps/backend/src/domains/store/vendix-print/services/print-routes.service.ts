import { Injectable } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PrintGatewayService } from '../../print-formats/services/print-gateway.service';
import {
  CASH_REGISTER_FORMATS,
  DirectPrintFormat,
  KITCHEN_FORMAT,
  ROUTE_FORMATS,
  TEMPLATE_PAPER_FORMATS,
  isCertificate,
} from '../vendix-print.constants';
import { SavePrintRouteDto } from '../dto/vendix-print.dto';
import { PaperKind, paperKindOf } from '../utils/print-paper.util';
import { PrintRouteScope } from '../utils/print-routing.util';

/** Impresora a la que se le puede mandar algo. */
export const USABLE_PRINTER = { is_active: true, agent: { revoked_at: null } } as const;

export interface ActivePrintRoute extends PrintRouteScope {
  id: number;
  copies: number | null;
  printer: { id: number; agent_id: number; paper_width_mm: number };
}

const ROUTE_VIEW = {
  id: true,
  format_type: true,
  kds_id: true,
  cash_register_id: true,
  printer_id: true,
  copies: true,
  printer: { select: { name: true, is_active: true, is_available: true } },
} as const;

/** Reglas: qué documento va a qué impresora. */
@Injectable()
export class PrintRoutesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly gateway: PrintGatewayService,
  ) {}

  /** Papel del documento: el de su plantilla, salvo los que siempre usan el mismo. */
  private async paperOf(format: DirectPrintFormat): Promise<PaperKind> {
    if (isCertificate(format)) return 'sheet';
    if (!(TEMPLATE_PAPER_FORMATS as readonly string[]).includes(format)) return 'roll';
    const { definition } = await this.gateway.resolveEffectiveConfig(
      this.requireStoreId(),
      format,
      undefined,
      { seed: false },
    );
    return definition.paper.is_roll ? 'roll' : 'sheet';
  }

  /** ¿La impresora tiene asignado algo que no sale en ese papel? */
  async hasOtherPaper(printerId: number, kind: PaperKind): Promise<boolean> {
    const saved: Array<PrintRouteScope & { format_type: string }> =
      await this.prisma.print_routes.findMany({
        where: { printer_id: printerId },
        select: { format_type: true, kds_id: true, cash_register_id: true },
      });
    // La regla de un área o caja borrada no se aplica ni se ve: tampoco estorba.
    const routes = saved.length ? await this.withScopeNames(saved) : [];
    const formats = new Set(routes.map((r) => r.format_type as DirectPrintFormat));
    const papers = await Promise.all([...formats].map((format) => this.paperOf(format)));
    return papers.some((paper) => paper !== kind);
  }

  /** Reglas que hoy aplican: impresora activa y equipo vinculado. */
  async activeRoutes(format: DirectPrintFormat): Promise<ActivePrintRoute[]> {
    const routes: ActivePrintRoute[] = await this.prisma.print_routes.findMany({
      where: { format_type: format, printer: USABLE_PRINTER },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        kds_id: true,
        cash_register_id: true,
        copies: true,
        printer: { select: { id: true, agent_id: true, paper_width_mm: true } },
      },
    });
    return routes.length ? this.withScopeNames(routes) : [];
  }

  /** ¿El área tiene su propia regla, aunque su impresora esté apagada o desvinculada? */
  async hasOwnKitchenRoute(kdsId: number): Promise<boolean> {
    return (
      (await this.prisma.print_routes.count({
        where: { format_type: KITCHEN_FORMAT, kds_id: kdsId },
      })) > 0
    );
  }

  async list() {
    return this.withScopeNames(
      await this.prisma.print_routes.findMany({
        where: { printer: { agent: { revoked_at: null } } },
        orderBy: { id: 'asc' },
        select: ROUTE_VIEW,
      }),
    );
  }

  /**
   * Áreas y cajas activas a las que se les puede poner impresora. También un área
   * apagada que todavía tiene productos: sigue recibiendo platos.
   */
  async scopes() {
    const [stations, cash_registers, papers] = await Promise.all([
      this.prisma.kds.findMany({
        where: { OR: [{ is_active: true }, { products: { some: {} } }] },
        orderBy: { id: 'asc' },
        select: { id: true, name: true, is_active: true },
      }),
      this.prisma.cash_registers.findMany({
        where: { is_active: true },
        orderBy: { id: 'asc' },
        select: { id: true, name: true },
      }),
      Promise.all(ROUTE_FORMATS.map(async (format) => [format, await this.paperOf(format)])),
    ]);
    return {
      stations,
      cash_registers,
      /** Rollo u hoja, para ofrecer solo las impresoras que sirven. */
      papers: Object.fromEntries(papers) as Record<DirectPrintFormat, PaperKind>,
    };
  }

  /** Agrega el nombre de la estación o caja y descarta las reglas de una que se borró. */
  private async withScopeNames<T extends PrintRouteScope>(routes: T[]) {
    const [stations, registers] = await Promise.all([
      this.prisma.kds.findMany({ select: { id: true, name: true } }),
      this.prisma.cash_registers.findMany({ select: { id: true, name: true } }),
    ]);
    const stationNames = new Map(stations.map((s) => [s.id, s.name]));
    const registerNames = new Map(registers.map((r) => [r.id, r.name]));
    return routes
      .map((route) => ({
        ...route,
        kds_name: route.kds_id ? (stationNames.get(route.kds_id) ?? null) : null,
        cash_register_name: route.cash_register_id
          ? (registerNames.get(route.cash_register_id) ?? null)
          : null,
      }))
      .filter(
        (r) => (!r.kds_id || r.kds_name) && (!r.cash_register_id || r.cash_register_name),
      );
  }

  async save(dto: SavePrintRouteDto) {
    const storeId = this.requireStoreId();
    await this.assertScope(dto);
    const printer = await this.prisma.print_printers.findFirst({
      where: { id: dto.printer_id, ...USABLE_PRINTER },
      select: { id: true, paper_width_mm: true },
    });
    if (!printer) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_PRINTER_NOT_FOUND_001);
    if ((await this.paperOf(dto.format_type)) !== paperKindOf(printer.paper_width_mm)) {
      throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_PAPER_MISMATCH_001);
    }

    const where = {
      format_type: dto.format_type,
      kds_id: dto.kds_id ?? null,
      cash_register_id: dto.cash_register_id ?? null,
    };
    const data = { printer_id: dto.printer_id, copies: dto.copies ?? null };
    // `print_routes_scope_uq` descarta la segunda de dos altas simultáneas; el
    // UPDATE deja siempre el último valor pedido.
    await this.prisma.print_routes.createMany({
      data: [{ store_id: storeId, ...where, ...data }],
      skipDuplicates: true,
    });
    await this.prisma.print_routes.updateMany({ where, data });
    return this.prisma.print_routes.findFirst({ where, select: ROUTE_VIEW });
  }

  async remove(id: number) {
    const { count } = await this.prisma.print_routes.deleteMany({ where: { id } });
    if (count === 0) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_ROUTE_NOT_FOUND_001);
    return { id };
  }

  private requireStoreId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  /** Estación solo en comandas, caja solo en lo que sale de una caja, y de esta tienda. */
  private async assertScope(dto: SavePrintRouteDto) {
    const wrongScope =
      (dto.kds_id && dto.format_type !== KITCHEN_FORMAT) ||
      (dto.cash_register_id && !CASH_REGISTER_FORMATS.includes(dto.format_type));
    const found = dto.kds_id
      ? await this.prisma.kds.findFirst({ where: { id: dto.kds_id }, select: { id: true } })
      : dto.cash_register_id
        ? await this.prisma.cash_registers.findFirst({
            where: { id: dto.cash_register_id },
            select: { id: true },
          })
        : true;
    if (wrongScope || !found) {
      throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_ROUTE_INVALID_001);
    }
  }
}
