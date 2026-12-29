import { Injectable } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PrintGatewayService } from '../../print-formats/services/print-gateway.service';
import {
  ALL_ROUTE_FORMATS,
  CASH_REGISTER_FORMATS,
  DirectPrintFormat,
  KITCHEN_FORMAT,
  RouteFormat,
  TEMPLATE_PAPER_FORMATS,
  isCertificate,
  isSheetRoute,
} from '../vendix-print.constants';
import { ReleasePrintRouteDto, SavePrintRouteDto } from '../dto/vendix-print.dto';
import { PaperKind, paperKindOf } from '../utils/print-paper.util';
import {
  ActivePrintRoute,
  GeneralPrintAgent,
  PrintPlace,
  PrintRouteScope,
  generalPlace,
} from '../utils/print-routing.util';

/** Impresora a la que se le puede mandar algo. */
export const USABLE_PRINTER = { is_active: true, agent: { revoked_at: null } } as const;

const AGENT_PLACE = {
  id: true,
  name: true,
  kind: true,
  last_seen_at: true,
  only_cash_register_ids: true,
  only_kds_ids: true,
  only_user_ids: true,
} as const;

const PRINTER_PLACE = {
  id: true,
  name: true,
  paper_width_mm: true,
  is_available: true,
} as const;

/** Una impresora con lo que hace falta para decidir si una hoja sale por ella. */
export const PLACE_VIEW = { ...PRINTER_PLACE, agent: { select: AGENT_PLACE } } as const;

const ROUTE_VIEW = {
  id: true,
  format_type: true,
  cash_register_id: true,
  printer_id: true,
  copy_printer_ids: true,
  copies: true,
  printer: { select: { name: true, is_active: true, is_available: true } },
} as const;

export interface SavedRoute extends PrintRouteScope {
  id: number;
  format_type: RouteFormat;
  printer_id: number;
  copy_printer_ids: number[];
  copies: number | null;
}

const printersOf = (route: Pick<SavedRoute, 'printer_id' | 'copy_printer_ids'>): number[] => [
  route.printer_id,
  ...route.copy_printer_ids,
];

/** Reglas: qué documento va a qué impresora. La única fuente de lo que eligió cada equipo. */
@Injectable()
export class PrintRoutesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly gateway: PrintGatewayService,
  ) {}

  /** Cuentas y reservas viven aparte (`print_sheet_routes`), con la misma forma. */
  private table(format: RouteFormat) {
    return isSheetRoute(format) ? this.prisma.print_sheet_routes : this.prisma.print_routes;
  }

  /** Todas las reglas guardadas, o las de un documento. */
  private async saved(format?: RouteFormat): Promise<SavedRoute[]> {
    const orderBy = { id: 'asc' } as const;
    const [routes, sheets] = await Promise.all([
      format && isSheetRoute(format)
        ? []
        : this.prisma.print_routes.findMany({
            ...(format && { where: { format_type: format } }),
            orderBy,
            select: { ...ROUTE_VIEW, kds_id: true },
          }),
      format && !isSheetRoute(format)
        ? []
        : this.prisma.print_sheet_routes.findMany({
            ...(format && { where: { format_type: format } }),
            orderBy,
            select: ROUTE_VIEW,
          }),
    ]);
    return [
      ...routes,
      ...sheets.map((r: Omit<SavedRoute, 'kds_id'>) => ({ ...r, kds_id: null })),
    ];
  }

  /** Papel del documento: el de su plantilla, salvo los que siempre usan el mismo. */
  async paperOf(format: RouteFormat): Promise<PaperKind> {
    if (isCertificate(format)) return 'sheet';
    if (!(TEMPLATE_PAPER_FORMATS as readonly string[]).includes(format)) return 'roll';
    const { definition } = await this.gateway.resolveEffectiveConfig(
      this.requireStoreId(),
      format as DirectPrintFormat,
      undefined,
      { seed: false },
    );
    return definition.paper.is_roll ? 'roll' : 'sheet';
  }

  /** ¿La impresora tiene asignado algo que no sale en ese papel? */
  async hasOtherPaper(printerId: number, kind: PaperKind): Promise<boolean> {
    const saved = (await this.saved()).filter((r) => printersOf(r).includes(printerId));
    // La regla de un área o caja borrada no se aplica ni se ve: tampoco estorba.
    const routes = saved.length ? await this.withScopeNames(saved) : [];
    const papers = await Promise.all(
      [...new Set(routes.map((r) => r.format_type))].map((format) => this.paperOf(format)),
    );
    return papers.some((paper) => paper !== kind);
  }

  /** Reglas que hoy aplican: impresora activa y equipo vinculado. */
  async activeRoutes(format: RouteFormat): Promise<ActivePrintRoute[]> {
    return this.withPlaces(await this.saved(format));
  }

  /** Lo mismo para todos los documentos a la vez. */
  async activeRoutesByFormat(): Promise<Map<RouteFormat, ActivePrintRoute[]>> {
    const byFormat = new Map<RouteFormat, ActivePrintRoute[]>();
    for (const route of await this.withPlaces(await this.saved())) {
      byFormat.set(route.format_type, [...(byFormat.get(route.format_type) ?? []), route]);
    }
    return byFormat;
  }

  /** Cambia los ids por las impresoras que sirven; una regla sin ninguna no aplica. */
  private async withPlaces(saved: SavedRoute[]) {
    if (saved.length === 0) return [];
    const printers: PrintPlace[] = await this.prisma.print_printers.findMany({
      where: { id: { in: [...new Set(saved.flatMap(printersOf))] }, ...USABLE_PRINTER },
      select: PLACE_VIEW,
    });
    const byId = new Map(printers.map((p) => [p.id, p]));
    const routes = saved
      .map((route) => ({ ...route, places: printersOf(route).flatMap((id) => byId.get(id) ?? []) }))
      .filter((route) => route.places.length > 0);
    return routes.length ? this.withScopeNames(routes) : [];
  }

  /** Los equipos en «Todo» y el de respaldo. */
  async generalAgents(): Promise<GeneralPrintAgent[]> {
    return this.prisma.print_agents.findMany({
      where: { revoked_at: null, OR: [{ prints_all: true }, { is_backup: true }] },
      orderBy: { id: 'asc' },
      select: {
        ...AGENT_PLACE,
        prints_all: true,
        is_backup: true,
        roll_printer_id: true,
        sheet_printer_id: true,
        printers: { where: { is_active: true }, orderBy: { id: 'asc' }, select: PRINTER_PLACE },
      },
    });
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
    const linked: Array<{ id: number }> = await this.prisma.print_printers.findMany({
      where: { agent: { revoked_at: null } },
      select: { id: true },
    });
    const ids = new Set(linked.map((p) => p.id));
    return this.withScopeNames(
      (await this.saved()).filter((route) => printersOf(route).some((id) => ids.has(id))),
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
        select: { id: true, name: true, is_active: true, is_default: true },
      }),
      this.prisma.cash_registers.findMany({
        where: { is_active: true },
        orderBy: { id: 'asc' },
        select: { id: true, name: true },
      }),
      Promise.all(ALL_ROUTE_FORMATS.map(async (format) => [format, await this.paperOf(format)])),
    ]);
    return {
      stations,
      cash_registers,
      /** Rollo u hoja, para ofrecer solo las impresoras que sirven. */
      papers: Object.fromEntries(papers) as Record<RouteFormat, PaperKind>,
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

    const table = this.table(dto.format_type);
    const where = this.scopeWhere(dto);
    const copies = dto.copies ?? null;
    // `print_routes_scope_uq` descarta la segunda de dos altas simultáneas; el
    // UPDATE deja siempre el último valor pedido.
    const { count } = await table.createMany({
      data: [{ store_id: storeId, ...where, printer_id: dto.printer_id, copies }],
      skipDuplicates: true,
    });
    if (count === 0) {
      const current: SavedRoute = await table.findFirst({ where });
      const others = await this.usableIds(printersOf(current));
      const [printer_id, ...copy_printer_ids] = this.nextPrinters(others, dto);
      await table.updateMany({ where, data: { printer_id, copy_printer_ids, copies } });
    }
    return table.findFirst({ where, select: ROUTE_VIEW });
  }

  /**
   * Quién queda en una regla que ya existía: `copy` se suma a los demás;
   * `replaces_printer_id` cambia una impresora por otra en su mismo puesto; sin nada,
   * la nueva manda sola.
   */
  private nextPrinters(current: number[], dto: SavePrintRouteDto): number[] {
    const id = dto.printer_id;
    if (current.includes(id)) return current;
    if (dto.copy) return [...current, id];
    if (dto.replaces_printer_id && current.includes(dto.replaces_printer_id)) {
      return current.map((other) => (other === dto.replaces_printer_id ? id : other));
    }
    return [id];
  }

  /** Una impresora apagada o desvinculada no se arrastra al guardar. */
  private async usableIds(ids: number[]): Promise<number[]> {
    const usable: Array<{ id: number }> = await this.prisma.print_printers.findMany({
      where: { id: { in: ids }, ...USABLE_PRINTER },
      select: { id: true },
    });
    return ids.filter((id) => usable.some((p) => p.id === id));
  }

  private scopeWhere(dto: { format_type: RouteFormat } & Partial<PrintRouteScope>) {
    const cash_register_id = dto.cash_register_id ?? null;
    return isSheetRoute(dto.format_type)
      ? { format_type: dto.format_type, cash_register_id }
      : { format_type: dto.format_type, cash_register_id, kds_id: dto.kds_id ?? null };
  }

  async remove(id: number) {
    const { count } = await this.prisma.print_routes.deleteMany({ where: { id } });
    if (count === 0) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_ROUTE_NOT_FOUND_001);
    return { id };
  }

  /** Ese equipo deja de imprimir ese documento; si había copia, la copia queda sola. */
  async release(dto: ReleasePrintRouteDto) {
    const route: SavedRoute | null = await this.table(dto.format_type).findFirst({
      where: this.scopeWhere(dto),
    });
    if (route) await this.drop(route, new Set([dto.printer_id]));
    return { released: route !== null };
  }

  /** Quita esas impresoras de todas las reglas. */
  async releasePrinters(printerIds: number[]): Promise<void> {
    const leaving = new Set(printerIds);
    for (const route of await this.saved()) {
      if (printersOf(route).some((id) => leaving.has(id))) await this.drop(route, leaving);
    }
  }

  /** Los documentos que salen en alguno de esos papeles. */
  private async formatsOn(papers: ReadonlySet<PaperKind>): Promise<Set<RouteFormat>> {
    const kinds = await Promise.all(ALL_ROUTE_FORMATS.map((format) => this.paperOf(format)));
    return new Set(ALL_ROUTE_FORMATS.filter((_, i) => papers.has(kinds[i])));
  }

  /** ¿Otra impresora que sirva tiene elegido algo que sale en esos papeles? */
  async hasOthers(keep: number[], papers: ReadonlySet<PaperKind>): Promise<boolean> {
    const routes = await this.withPlaces(await this.saved());
    if (routes.length === 0) return false;
    const formats = await this.formatsOn(papers);
    return routes.some(
      (route) =>
        formats.has(route.format_type) && route.places.some((place) => !keep.includes(place.id)),
    );
  }

  /** Lo de los demás en esos papeles pasa a «Todo» de este; lo de otro papel sigue allá. */
  async releaseOthers(keep: number[], papers: ReadonlySet<PaperKind>): Promise<void> {
    const mine = new Set(keep);
    const formats = await this.formatsOn(papers);
    for (const route of await this.saved()) {
      if (!formats.has(route.format_type)) continue;
      const others = printersOf(route).filter((id) => !mine.has(id));
      if (others.length > 0) await this.drop(route, new Set(others));
    }
  }

  /**
   * Esos equipos dejan «Todo», pero nadie más saca el papel que falta en `papers`: se
   * quedan con esos documentos como elegidos. Cuentas y reservas siguen a los tickets.
   */
  async keepOtherPapers(
    leaving: GeneralPrintAgent[],
    papers: ReadonlySet<PaperKind>,
  ): Promise<void> {
    const covered = await this.formatsOn(papers);
    const active = await this.activeRoutesByFormat();
    for (const format_type of ALL_ROUTE_FORMATS) {
      if (covered.has(format_type) || isSheetRoute(format_type)) continue;
      const general = active
        .get(format_type)
        ?.some((route) => route.kds_id === null && route.cash_register_id === null);
      if (general) continue;
      const paper = await this.paperOf(format_type);
      const places = leaving.flatMap((agent) => generalPlace(agent, paper) ?? []);
      for (const [i, { id }] of places.entries()) {
        await this.save({ format_type, printer_id: id, ...(i > 0 && { copy: true }) });
      }
    }
  }

  private async drop(route: SavedRoute, leaving: Set<number>): Promise<void> {
    const table = this.table(route.format_type);
    const where = { id: route.id };
    const [printer_id, ...copy_printer_ids] = printersOf(route).filter((id) => !leaving.has(id));
    if (printer_id === undefined) await table.deleteMany({ where });
    else await table.updateMany({ where, data: { printer_id, copy_printer_ids } });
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
