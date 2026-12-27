import { Injectable } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { CASH_REGISTER_FORMATS, DirectPrintFormat, KITCHEN_FORMAT } from '../vendix-print.constants';
import { SavePrintRouteDto } from '../dto/vendix-print.dto';
import { PrintRouteScope, onlyPrinterRoute } from '../utils/print-routing.util';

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

type ConfiguredRoute = ActivePrintRoute & { printer: { is_active: boolean } };

/** Reglas de un documento que hoy aplican. */
export interface ActivePrintRoutes {
  routes: ActivePrintRoute[];
  /** La de la única impresora de la tienda para ese documento (`onlyPrinterRoute`). */
  shared: ActivePrintRoute | null;
}

/** Reglas: qué documento va a qué impresora. */
@Injectable()
export class PrintRoutesService {
  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * Reglas que hoy aplican: impresora activa y equipo vinculado. Una impresora
   * apagada no recibe nada, pero sí cuenta para saber si la tienda usa una sola:
   * apagar la de un área no manda sus hojas a otra.
   */
  async activeRoutes(format: DirectPrintFormat): Promise<ActivePrintRoutes> {
    const found: ConfiguredRoute[] = await this.prisma.print_routes.findMany({
      where: { format_type: format, printer: { agent: USABLE_PRINTER.agent } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        kds_id: true,
        cash_register_id: true,
        copies: true,
        printer: { select: { id: true, agent_id: true, paper_width_mm: true, is_active: true } },
      },
    });
    if (!found.some((r) => r.printer.is_active)) return { routes: [], shared: null };
    const linked = await this.withScopeNames(found);
    const routes = linked.filter((r) => r.printer.is_active);
    return { routes, shared: routes.length ? onlyPrinterRoute(linked) : null };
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

  /** Áreas de cocina y cajas activas a las que se les puede poner impresora. */
  async scopes() {
    const query = {
      where: { is_active: true },
      orderBy: { id: 'asc' },
      select: { id: true, name: true },
    } as const;
    const [stations, cash_registers] = await Promise.all([
      this.prisma.kds.findMany(query),
      this.prisma.cash_registers.findMany(query),
    ]);
    return { stations, cash_registers };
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
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    await this.assertScope(dto);
    const printer = await this.prisma.print_printers.findFirst({
      where: { id: dto.printer_id, ...USABLE_PRINTER },
      select: { id: true },
    });
    if (!printer) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_PRINTER_NOT_FOUND_001);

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
