import { Injectable, Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { CloseKdsSessionDto, OpenKdsSessionDto } from '../dto';

/**
 * Roles que pueden actuar sobre cualquier turno abierto de KDS sin importar
 * quién es el dueño del turno. Espejo lógico de `PRIVILEGED_ROLE_NAMES` del
 * backend (ver `apps/backend/src/common/utils/privileged-roles.util.ts`),
 * replicado acá porque el KDS necesita denegar al cook normal, no operar
 * permisos abstractos sobre endpoints administrativos.
 */
const KDS_FORCE_TAKE_ROLES = new Set(['owner', 'admin', 'super_admin']);

/**
 * Inactividad máxima de un turno abierto antes de que el helper
 * `assertCanMutateStationTicket` lo considere vencido y libere la estación
 * para el siguiente operador. 5 minutos — el chef que se levanta sin
 * cerrar deja el turno accesible para el relevo sin pedir acción.
 */
const KDS_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * KdsSessionsService — turnos de estación (QUI-651).
 *
 * Espejo de `cash-registers/sessions`, con una diferencia sustantiva: la sesión
 * de caja custodia DINERO, la de KDS custodia RESPONSABILIDAD SOBRE EL CONSUMO
 * DE INSUMOS. En el KDS se consume inventario real y se genera COGS, así que
 * para que ese consumo sea contabilizable por persona el movimiento queda atado
 * a la sesión y no solo a quien pidió el fire.
 *
 * Convención de caja respetada: la sesión se exige AL ACTUAR, no al entrar. El
 * tablero se lee sin sesión abierta — leer no genera dato que necesite dueño.
 */
@Injectable()
export class KdsSessionsService {
  private readonly logger = new Logger(KdsSessionsService.name);

  constructor(private prisma: StorePrismaService) {}

  private requireContext(): { storeId: number; userId: number } {
    const ctx = RequestContextService.getContext();
    if (!ctx?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (!ctx.user_id) {
      // La sesión necesita un operador responsable: es todo su propósito.
      // Un diner anónimo por QR nunca debe poder reclamar una estación.
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }
    return { storeId: ctx.store_id, userId: ctx.user_id };
  }

  /** Roles efectivos del caller como set — útil para chequeos rápidos. */
  private callerRoles(): Set<string> {
    return new Set(RequestContextService.getContext()?.roles ?? []);
  }

  /** True si el caller está en `KDS_FORCE_TAKE_ROLES` (owner/admin/super_admin). */
  isCallerPrivileged(): boolean {
    const r = this.callerRoles();
    return r.has('owner') || r.has('admin') || r.has('super_admin');
  }

  /** Sesión abierta de una estación, o null. Lo consulta el fire y la UI. */
  async findOpenByKds(kdsId: number) {
    return this.prisma.kds_sessions.findFirst({
      where: { kds_id: kdsId, status: 'open' },
      include: {
        // La estación va incluida porque la UI nombra el turno con ella. Sin esto
        // `session.kds` llega undefined y la pantalla muestra "Estación" genérico,
        // que es justo el dato que el turno existe para identificar.
        kds: { select: { id: true, name: true, code: true } },
        opened_by_user: { select: { id: true, first_name: true, last_name: true } },
      },
    });
  }

  async findAll(kdsId?: number) {
    const sessions = await this.prisma.kds_sessions.findMany({
      where: { ...(kdsId != null && { kds_id: kdsId }) },
      orderBy: { opened_at: 'desc' },
      take: 100,
      include: {
        kds: { select: { id: true, name: true, code: true } },
        opened_by_user: { select: { id: true, first_name: true, last_name: true } },
        closed_by_user: { select: { id: true, first_name: true, last_name: true } },
      },
    });
    return sessions.map((s) => ({ ...s, summary: this.stripSummaryCost(s.summary) }));
  }

  /**
   * ADR-10: el KDS nunca muestra dinero. El snapshot `summary` persistido al
   * cerrar un turno ANTES de esta regla puede traer `total_cost`/`unit_cost` en
   * su JSON. Al servirlo se proyecta sin dinero: se conservan las cantidades por
   * insumo y se descartan las claves de costo. No borra nada en base — solo deja
   * de enviarlas en el payload.
   */
  private stripSummaryCost(summary: any): any {
    if (!summary || typeof summary !== 'object') return summary;
    const clean = { ...summary };
    delete clean.total_cost;
    if (Array.isArray(clean.ingredients)) {
      clean.ingredients = clean.ingredients.map((i: any) => {
        if (!i || typeof i !== 'object') return i;
        const copy = { ...i };
        delete copy.total_cost;
        delete copy.unit_cost;
        return copy;
      });
    }
    return clean;
  }

  /**
   * Abre la sesión. La sesión RECLAMA la estación: una sola abierta por KDS.
   *
   * El guard de aplicación existe para dar un error legible, pero la garantía
   * real es el índice único parcial `kds_sessions_one_open_per_kds`: dos
   * operadores concurrentes pasarían ambos este chequeo y dejarían la estación
   * con dos dueños. Por eso el P2002 se traduce, no se propaga crudo.
   *
   * NOTA — QUI-760 movió la imputación al momento de la primera ACCIÓN
   * de gestión sobre un ticket (`start`/`ready`/`delivered`), vía
   * {@link attributeOpenSessionToTicketConsumption}: el responsable del
   * consumo es quien COCINA, no quien ABRE turno. Este `open()` conserva
   * además un backfill de HUÉRFANOS (ver
   * {@link backfillOrphanConsumption}) porque hay un hueco que el
   * imputador por acción no puede cerrar: el ticket disparado Y cocinado
   * íntegramente sin sesión abierta (`assertCanMutateStationTicket`
   * caso 1 deja actuar, pero el imputador devuelve 0 sin sesión). Ese
   * consumo quedaba con `kds_session_id IS NULL` para siempre y el
   * detalle/resumen del turno no lo mostraba: "el primer ticket no
   * registra consumo".
   */
  async open(dto: OpenKdsSessionDto) {
    const { storeId, userId } = this.requireContext();

    const station = await this.prisma.kds.findFirst({
      where: { id: dto.kds_id, is_active: true },
      select: { id: true },
    });
    if (!station) throw new VendixHttpException(ErrorCodes.KDS_NOT_FOUND);

    const already = await this.findOpenByKds(dto.kds_id);
    if (already) {
      throw new VendixHttpException(ErrorCodes.KDS_SESSION_ALREADY_OPEN);
    }

    let session;
    try {
      const now = new Date();
      session = await this.prisma.kds_sessions.create({
        data: {
          kds_id: dto.kds_id,
          store_id: storeId,
          opened_by: userId,
          status: 'open',
          opened_at: now,
          // `last_seen_at` se inicializa al mismo instante que `opened_at`
          // para que el primer heartbeat llegue desde el frontend (1 min
          // después) sin que el helper de inactividad lo considere vencido.
          last_seen_at: now,
          updated_at: now,
        },
        include: {
          // Mismo `include` que `findOpenByKds` para que la UI del status
          // bar pueda pintar nombre de estación y operador desde el
          // snapshot del POST, sin un GET extra.
          kds: { select: { id: true, name: true, code: true } },
          opened_by_user: { select: { id: true, first_name: true, last_name: true } },
        },
      });
    } catch (e: any) {
      if (e?.code === 'P2002') {
        throw new VendixHttpException(ErrorCodes.KDS_SESSION_ALREADY_OPEN);
      }
      throw e;
    }

    // Backfill best-effort DESPUÉS del create (no en la misma tx): la
    // imputación es un efecto contable y no puede vetar la apertura del
    // turno — mismo principio que los handlers de `kitchen-fire`, que
    // imputan post-commit dentro de try/catch. Si el backfill falla, la
    // sesión ya existe y la primera acción sobre cada ticket pendiente lo
    // imputa vía `attributeOpenSessionToTicketConsumption`.
    try {
      const claimed = await this.backfillOrphanConsumption(
        dto.kds_id,
        session.id,
        storeId,
      );
      if (claimed > 0) {
        this.logger.log(
          `KDS session ${session.id} (kds ${dto.kds_id}) backfilled ${claimed} orphan consumption movement(s)`,
        );
      }
    } catch (err) {
      this.logger.error(
        `KDS session ${session.id} (kds ${dto.kds_id}): orphan backfill failed`,
        err as Error,
      );
    }

    // El shape de retorno NO cambia (la sesión): el conteo del backfill va
    // a logs, no al contrato del `POST open` que consume el status bar.
    return session;
  }

  /**
   * Backfill de consumo huérfano al abrir turno: estampa `kds_session_id`
   * de la sesión recién creada en las `inventory_transactions` con
   * `kds_session_id IS NULL` cuyos `order_items` pertenecen a tickets de
   * ESTA estación (`kitchen_ticket_items → kitchen_tickets.kds_id =
   * dto.kds_id`).
   *
   * Filtros (cada uno con su razón):
   *  - `kds_session_id IS NULL`: la razón de existir del backfill y su
   *    idempotencia — reabrir el turno solo reclama huérfanos nuevos.
   *  - `order_item_id IS NOT NULL` + `inventory_consumed_at_fire = true`:
   *    solo consumo disparado al fire; ventas, ajustes y transferencias
   *    nunca son elegibles (mismo criterio que
   *    `getUnattributedConsumption`).
   *  - `kitchen_tickets.kds_id + store_id`: el routing NO se rederiva por
   *    producto — el fire ya lo resolvió al crear el ticket, igual que
   *    asume {@link attributeOpenSessionToTicketConsumption}. El filtro
   *    estricto por kds_id del ticket es lo que impide robar consumo de
   *    otra estación; `store_id` es defensa explícita en profundidad
   *    (el relational scope de `StorePrismaService` ya cubre por
   *    `products.store_id`).
   *  - Sin filtro por `type`: ver invariante documentada en
   *    `attributeOpenSessionToTicketConsumption` (líneas ~259-270) — todo
   *    `order_item` de un ticket de cocina tiene el flag flipeado y el
   *    pago los salta, así que no hay `sale`/`return` que excluir.
   *  - Sin filtro por estado del ticket: el caso que cierra este hueco es
   *    justamente el ticket disparado y cocinado sin sesión (a menudo ya
   *    `delivered` al abrir el turno). Los `recipeLess` no generan filas
   *    y son no-op por construcción.
   *
   * Devuelve el conteo de filas estampadas (para logs del caller).
   */
  private async backfillOrphanConsumption(
    kdsId: number,
    sessionId: number,
    storeId: number,
  ): Promise<number> {
    const result = await this.prisma.inventory_transactions.updateMany({
      where: {
        kds_session_id: null,
        order_item_id: { not: null },
        order_items: {
          inventory_consumed_at_fire: true,
          kitchen_ticket_items: {
            some: {
              kitchen_ticket: { kds_id: kdsId, store_id: storeId },
            },
          },
        },
      },
      data: { kds_session_id: sessionId },
    });
    return result.count;
  }

  /**
   * QUI-760 — IMPUTA con la sesión abierta de la KDS del ticket las
   * `inventory_transactions` de ese ticket que sigan con `kds_session_id
   * IS NULL`.
   *
   * Se invoca desde los handlers de `startPreparation`, `markReady` y
   * `markDelivered` en `kitchen-fire.service.ts` — la primera acción de
   * gestión sobre un ticket es la que firma el consumo. La guarda
   * `kds_session_id IS NULL` hace que solo esa primera acción tenga
   * efecto: llamar el helper desde los tres handlers sale gratis (no
   * rompe idempotencia) y deja cubierto un cuarto si mañana aparece.
   *
   * El routing de KDS NO se rederiva acá. El `kitchen_tickets.kds_id` ya
   * fue resuelto al disparar el fire (mismo patrón `kdsByProduct.get(...)
   * ?? defaultKds.id` que `kitchen-fire.service.ts:668-680`), así que el
   * ticket y todas las `inventory_transactions` que pertenecen a sus
   * `order_items` van a la misma KDS — basta con estampar a la sesión
   * abierta de ESE kds_id.
   *
   * Comportamiento:
   *  - Si no hay sesión abierta para la KDS del ticket: 0 filas
   *    estampadas, sin error. La guardia del tablero ya prohíbe actuar
   *    sin sesión; este helper es defensivo para ese caso y para
   *    tickets de un kds_id sin estación activa.
   *  - Si el ticket no existe en esta tienda: 0 filas estampadas. El
   *    helper NO rompe el flujo del handler — la búsqueda del ticket
   *    en el handler previo ya fallaría con su propio error.
   *
   * Caso especial `table-sessions` (reverso de un ítem disparado): el
   * caller en `tables/table-sessions.service.ts:891` (dentro de
   * `removeItem`) llama `cancelTicketInTx` y, en la MISMA tx, en orden:
   *  - líneas 893-942: por cada `consumptionTxn` (los originales con
   *    `order_item_id` y `quantity_change < 0`), crea la reversa de
   *    stock vía `stockLevelManager.updateStock({ ..., movement_type:
   *    'return' })` SIN `order_item_id` (la FK `Restrict` sobre el
   *    `order_items.delete` posterior lo prohíbe).
   *  - línea 946: `tx.inventory_transactions.deleteMany({ where:
   *    { order_item_id: orderItemId } })` borra las consumption
   *    originales. Las reversals (sin `order_item_id`) sobreviven en
   *    la tabla.
   *  - línea 974: post-commit, llama `emitTicketCancelledEvent(ticketId)`
   *    que invoca este imputador.
   *
   * Cuando el imputador corre post-commit, su `where: { order_item_id:
   * { not: null } }` no matchea ninguna fila: las consumption
   * originales ya NO EXISTEN (el caller las borró), y las reversals
   * NO TIENEN `order_item_id` por construcción. Resultado: 0
   * estampadas, sin error. La doble-no-imputación es una INVARIANTE
   * DEL CALLER, no una garantía del helper — documentado para que el
   * próximo que lea entienda que si alguien refactoriza
   * `removeItem` y deja las consumption con `order_item_id`
   * persistidas, este imputador pasa a estampar la reversión al
   * turno que la cocinó, lo que YA sería doble conteo de stock
   * positivo. La invariante la sostiene el caller, no este helper.
   *
   * Devuelve el conteo de filas estampadas (útil para logs y para
   * verificar que la primera acción tuvo efecto).
   */
  async attributeOpenSessionToTicketConsumption(
    ticketId: number,
    /** Estación del ticket, si el llamador ya lo leyó en su tienda. */
    ticketKdsId?: number,
  ): Promise<number> {
    const { storeId } = this.requireContext();

    // Traer el ticket para conocer su kds_id. Filtro por store_id
    // explícito: defensa en profundidad contra un ticket creado en otra
    // tienda por una fuga del scope del backend.
    const kdsId =
      ticketKdsId ??
      (
        await this.prisma.kitchen_tickets.findFirst({
          where: { id: ticketId, store_id: storeId },
          select: { id: true, kds_id: true },
        })
      )?.kds_id;
    if (kdsId == null) return 0;

    // Sesión abierta de esta KDS. Si no hay, no imputamos nada: el
    // helper es idempotente y el tablero debería bloquear esta acción.
    const openSession = await this.prisma.kds_sessions.findFirst({
      where: { kds_id: kdsId, status: 'open' },
      select: { id: true },
    });
    if (!openSession) return 0;

    // Imputación: transactions cuyo order_item está en este ticket y
    // siguen null. La guarda `kds_session_id IS NULL` es la idempotencia
    // — la segunda llamada al helper no tiene efecto. El relational scope
    // de `StorePrismaService` filtra por `products.store_id`, así que
    // cross-tenant está cubierto por construcción.
    //
    // Invariante sobre `type`: este helper NO filtra por `type` y eso
    // es correcto por construcción. Todo `kitchen_ticket_items.order_item_id`
    // tiene `inventory_consumed_at_fire = true` — el fire lo flipea
    // siempre, incluidos los `recipeLessItems` (Fase K Gap 3, líneas
    // 810-819 de `kitchen-fire.service.ts`). Y el path de pago
    // (`payments.service.ts:2554`) tiene el guard `if (item.
    // inventory_consumed_at_fire === true) continue;` antes de generar
    // un `sale` o `return` para el mismo order_item. Verificado en DB
    // local: TODOS los movimientos de order_items de kitchen_ticket_items
    // son `stock_in`/`initial`, cero `sale`/`return`. Filtrar por
    // `type` agregaría ruido sin cambiar el resultado.
    const result = await this.prisma.inventory_transactions.updateMany({
      where: {
        kds_session_id: null,
        order_item_id: { not: null },
        order_items: {
          kitchen_ticket_items: {
            some: { kitchen_ticket_id: ticketId },
          },
        },
      },
      data: { kds_session_id: openSession.id },
    });

    return result.count;
  }



  /**
   * Cierra la sesión y persiste el RESUMEN DEL TURNO como snapshot inmutable,
   * igual que caja: mientras está abierta el resumen se calcula en vivo, al
   * cerrar se congela en `summary` y no vuelve a cambiar.
   */
  async close(sessionId: number, dto: CloseKdsSessionDto) {
    const { storeId, userId } = this.requireContext();

    const session = await this.prisma.kds_sessions.findFirst({
      where: { id: sessionId },
    });
    if (!session) throw new VendixHttpException(ErrorCodes.KDS_SESSION_NOT_FOUND);
    if (session.status === 'closed') {
      throw new VendixHttpException(ErrorCodes.KDS_SESSION_ALREADY_CLOSED);
    }

    const summary = await this.buildConsumptionSummary(sessionId);

    await this.prisma.kds_sessions.updateMany({
      where: { id: sessionId, store_id: storeId },
      data: {
        status: 'closed',
        closed_at: new Date(),
        closed_by: userId,
        closing_notes: dto.closing_notes ?? null,
        summary: summary as any,
        updated_at: new Date(),
      },
    });

    return this.prisma.kds_sessions.findFirst({ where: { id: sessionId } });
  }

  /**
   * (a) HISTORIAL de consumos — una fila por insumo POR PEDIDO.
   *
   * Es una consulta sobre `inventory_transactions` filtrada por
   * `kds_session_id`. ADR-10: el KDS nunca muestra dinero. El historial expone
   * SOLO cantidades por insumo; `unit_cost`/`total_cost` no se proyectan (vivían
   * en las columnas que QUI-651 agregó, pero esa información pertenece a la capa
   * de contabilidad/reportes, nunca a la superficie de cocina).
   */
  async getConsumptionHistory(sessionId: number) {
    const rows = await this.prisma.inventory_transactions.findMany({
      where: { kds_session_id: sessionId },
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        created_at: true,
        quantity_change: true,
        products: { select: { id: true, name: true, sku: true } },
        order_items: {
          select: {
            id: true,
            product_name: true,
            order_id: true,
            orders: { select: { id: true, order_number: true } },
          },
        },
      },
    });

    return rows.map((r) => ({
      transaction_id: r.id,
      consumed_at: r.created_at,
      // El fire registra el consumo como cantidad NEGATIVA. Se expone en
      // positivo porque la vista es "cuánto se consumió", no "cuánto varió".
      quantity: Math.abs(r.quantity_change),
      ingredient: r.products,
      // El plato que originó el consumo, vía el order_item del fire.
      dish_name: r.order_items?.product_name ?? null,
      order_id: r.order_items?.order_id ?? null,
      order_number: r.order_items?.orders?.order_number ?? null,
    }));
  }

  /**
   * REPORTE de consumo de insumos por estación, agregable por KDS y por rango de
   * fechas. QUI-651.
   *
   * Se apoya en la misma fuente que las dos vistas por sesión — no hay una
   * segunda verdad. Filtra por `kds_session_id IN (sesiones que cumplen el
   * criterio)` en vez de por fecha del movimiento, y esa distinción es
   * deliberada: el turno es la unidad de responsabilidad. Un movimiento
   * disparado a las 00:30 pertenece al turno que estaba abierto, no al día
   * calendario en que cayó su timestamp — el mismo razonamiento que la fecha de
   * negocio del ticket con su hora de corte.
   *
   * Los movimientos con `kds_session_id = NULL` quedan FUERA por construcción, y
   * eso es correcto: son consumo sin dueño de turno. Se reportan aparte con
   * `getUnattributedConsumption`, porque esconderlos haría que el reporte
   * pareciera cuadrar cuando no cuadra.
   */
  async getConsumptionReport(params: {
    kds_id?: number;
    from?: Date;
    to?: Date;
  }) {
    const sessions = await this.prisma.kds_sessions.findMany({
      where: {
        ...(params.kds_id != null && { kds_id: params.kds_id }),
        ...((params.from || params.to) && {
          opened_at: {
            ...(params.from && { gte: params.from }),
            ...(params.to && { lte: params.to }),
          },
        }),
      },
      select: {
        id: true,
        kds_id: true,
        opened_at: true,
        closed_at: true,
        status: true,
        kds: { select: { id: true, name: true, code: true } },
      },
      orderBy: { opened_at: 'asc' },
    });

    if (sessions.length === 0) {
      return { sessions: [], by_station: [] };
    }

    // Un solo barrido de movimientos para todo el rango: consultar por sesión
    // haría N consultas donde una alcanza, y un mes de turnos son decenas.
    const rows = await this.prisma.inventory_transactions.findMany({
      where: { kds_session_id: { in: sessions.map((s) => s.id) } },
      select: {
        kds_session_id: true,
        quantity_change: true,
        products: { select: { id: true, name: true, sku: true } },
      },
    });

    // Tipo explícito: con el `??` de fallback, TS ensancha el valor del Map a
    // `{}` y todos los accesos a `.id`/`.name` fallan.
    type StationRef = { id: number; name: string; code: string };
    const stationBySession = new Map<number, StationRef>(
      sessions.map((s) => [
        s.id,
        (s.kds ?? { id: s.kds_id, name: '—', code: '—' }) as StationRef,
      ]),
    );

    const byStation = new Map<
      number,
      {
        kds_id: number;
        name: string;
        code: string;
        session_count: number;
        movement_count: number;
        ingredients: Map<number, { product_id: number; name: string; sku: string | null; quantity: number }>;
      }
    >();

    for (const s of sessions) {
      const station = stationBySession.get(s.id)!;
      const acc = byStation.get(station.id) ?? {
        kds_id: station.id,
        name: station.name,
        code: station.code,
        session_count: 0,
        movement_count: 0,
        ingredients: new Map(),
      };
      acc.session_count += 1;
      byStation.set(station.id, acc);
    }

    for (const r of rows) {
      const station = stationBySession.get(r.kds_session_id!);
      if (!station) continue;
      const acc = byStation.get(station.id);
      if (!acc || !r.products) continue;

      acc.movement_count += 1;

      const ing = acc.ingredients.get(r.products.id) ?? {
        product_id: r.products.id,
        name: r.products.name,
        sku: r.products.sku ?? null,
        quantity: 0,
      };
      // El consumo se registra negativo; se expone en positivo porque la vista es
      // "cuánto se consumió", no "cuánto varió el stock".
      ing.quantity += Math.abs(r.quantity_change);
      acc.ingredients.set(r.products.id, ing);
    }

    // ADR-10: el reporte de consumo de cocina es SOLO cantidades. Sin totales
    // monetarios — el costo pertenece a la capa de contabilidad/reportes, nunca
    // a una superficie que el rol `cocina` puede leer.
    const by_station = [...byStation.values()]
      .map((s) => ({
        ...s,
        ingredients: [...s.ingredients.values()].sort(
          (a, b) => b.quantity - a.quantity,
        ),
      }))
      .sort((a, b) => b.movement_count - a.movement_count);

    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        kds: s.kds,
        opened_at: s.opened_at,
        closed_at: s.closed_at,
        status: s.status,
      })),
      by_station,
    };
  }

  /**
   * Consumo SIN sesión atribuida: movimientos del fire cuya estación no tenía
   * turno abierto al disparar. Es un caso válido y decidido (el fire nunca se
   * bloquea), pero tiene que ser visible: si se omitiera, el reporte por
   * estación parecería cuadrar contra el COGS total cuando no cuadra.
   */
  async getUnattributedConsumption(params: { from?: Date; to?: Date }) {
    const rows = await this.prisma.inventory_transactions.findMany({
      where: {
        kds_session_id: null,
        // Solo consumo de cocina: el resto de los movimientos sin sesión son
        // ventas, ajustes y transferencias, que nunca tuvieron estación.
        order_item_id: { not: null },
        order_items: { inventory_consumed_at_fire: true },
        ...((params.from || params.to) && {
          created_at: {
            ...(params.from && { gte: params.from }),
            ...(params.to && { lte: params.to }),
          },
        }),
      },
      select: {
        id: true,
        created_at: true,
        quantity_change: true,
        products: { select: { id: true, name: true } },
      },
      orderBy: { created_at: 'desc' },
      take: 500,
    });

    // ADR-10: sin dinero en el payload de cocina.
    return {
      movement_count: rows.length,
      movements: rows.map((r) => ({
        transaction_id: r.id,
        consumed_at: r.created_at,
        quantity: Math.abs(r.quantity_change),
        ingredient: r.products,
      })),
    };
  }

  /**
   * (b) RESUMEN de consumos — una fila por insumo, colapsando todos los pedidos.
   *
   * Se agrega en memoria y no con `groupBy` de Prisma porque hace falta el
   * nombre del insumo junto al agregado, y `groupBy` no admite include: pedirlo
   * obligaría a una segunda consulta y a re-unir a mano lo mismo.
   */
  async buildConsumptionSummary(sessionId: number) {
    const history = await this.getConsumptionHistory(sessionId);

    const byIngredient = new Map<
      number,
      { product_id: number; name: string; sku: string | null; quantity: number }
    >();

    for (const row of history) {
      const id = row.ingredient?.id;
      if (id == null) continue;
      const acc = byIngredient.get(id) ?? {
        product_id: id,
        name: row.ingredient!.name,
        sku: row.ingredient!.sku ?? null,
        quantity: 0,
      };
      acc.quantity += row.quantity;
      byIngredient.set(id, acc);
    }

    // ADR-10: el resumen del turno es SOLO cantidades por insumo. Sin totales
    // monetarios — el costo no viaja a la superficie de cocina.
    const ingredients = [...byIngredient.values()];

    return {
      movement_count: history.length,
      distinct_ingredients: ingredients.length,
      ingredients,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // QUI-XXX — LOCK DE ESTACIÓN + HEARTBEAT + TOMA FORZADA
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Heartbeat: refresca `last_seen_at` sobre la sesión indicada. El frontend lo
   * llama una vez por minuto mientras el operador tiene la sesión abierta, y
   * los handlers de `kitchen-fire` lo actualizan de manera lazy (sólo si han
   * pasado más de `KDS_HEARTBEAT_MIN_INTERVAL_MS` desde el último valor), para
   * no escribir en una fila caliente en cada mutación de hora pico.
   *
   * El chequeo de propiedad es deliberado: un tercero NO puede inflar el
   * contador de otro (con eso podría evitar que la sesión expire). Owner /
   * admin / super_admin SÍ pueden refrescar aunque no sean dueños — los chefs
   * reciben override cuando un admin está mirando el tablero.
   */
  async heartbeat(sessionId: number): Promise<void> {
    const { userId } = this.requireContext();

    const session = await this.prisma.kds_sessions.findFirst({
      where: { id: sessionId, status: 'open' },
      select: { id: true, opened_by: true, last_seen_at: true, kds_id: true },
    });
    if (!session) {
      // La sesión puede haberse cerrado por la ventana de inactividad entre
      // el heartbeat anterior y este. No es un error de cliente — el frontend
      // deja de mandarlos en cuanto el snapshot le devuelva `null`.
      return;
    }

    const isOwner = session.opened_by === userId;
    if (!isOwner && !this.isCallerPrivileged()) {
      throw new VendixHttpException(ErrorCodes.KDS_STATION_LOCKED, undefined, {
        kds_id: session.kds_id,
        opened_by: session.opened_by,
        hint: 'Sólo el dueño del turno o un administrador pueden refrescar este heartbeat.',
      });
    }

    await this.refreshLastSeen(session, /* minIntervalMs */ 0);
  }

  /**
   * Toma forzada de la estación: cierra el turno abierto por otro operador y
   * abre uno nuevo para el caller, en la MISMA transacción. Cierra primero
   * y abre después para que el índice parcial `kds_sessions_one_open_per_kds`
   * jamás vea dos filas abiertas en la misma KDS, ni siquiera bajo
   * concurrencia entre los dos PATCH.
   *
   * El `force_taken_by_user_id` se estampa sobre la SESIÓN CERRADA (la del
   * dueño anterior) para que el rastro sobreviva al cierre. La sesión nueva
   * NO lleva marca: el tomador es legítimo del turno que abrió, no lo
   * "tomó".
   *
   * Sólo roles `KDS_FORCE_TAKE_ROLES` pueden invocar; un chef normal que
   * intenta tomar la estación de un compañero recibe 403.
   */
  async forceTake(kdsId: number) {
    const { storeId, userId } = this.requireContext();

    if (!this.isCallerPrivileged()) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, undefined, {
        hint: 'Sólo owner/admin/super_admin pueden tomar el control de una estación manualmente.',
      });
    }

    const station = await this.prisma.kds.findFirst({
      where: { id: kdsId, is_active: true },
      select: { id: true },
    });
    if (!station) throw new VendixHttpException(ErrorCodes.KDS_NOT_FOUND);

    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.kds_sessions.findFirst({
        where: { kds_id: kdsId, status: 'open' },
        select: { id: true, opened_by: true },
      });

      if (existing) {
        // Cierra primero — con la fila cerrada el índice parcial libera la
        // KDS antes del INSERT.
        await tx.kds_sessions.updateMany({
          where: { id: existing.id, status: 'open' },
          data: {
            status: 'closed',
            closed_at: now,
            closed_by: userId,
            closing_notes: 'tomada por el control manual',
            // Rastro: el tomador queda en la sesión cerrada. Si el tomador
            // se borra después, la FK con ON DELETE SET NULL lo deja NULL,
            // que el reporte lee como "toma registrada pero tomador
            // removido".
            force_taken_by_user_id: userId,
            updated_at: now,
          },
        });
      }

      try {
        return await tx.kds_sessions.create({
          data: {
            kds_id: kdsId,
            store_id: storeId,
            opened_by: userId,
            status: 'open',
            opened_at: now,
            last_seen_at: now,
            updated_at: now,
          },
          // El `include` debe coincidir con `findOpenByKds` para que el
          // frontend no pierda el nombre de la estación ni el del operador
          // cuando la toma forzada abre la nueva sesión.
          include: {
            kds: { select: { id: true, name: true, code: true } },
            opened_by_user: { select: { id: true, first_name: true, last_name: true } },
          },
        });
      } catch (e: any) {
        if (e?.code === 'P2002') {
          throw new VendixHttpException(ErrorCodes.KDS_SESSION_ALREADY_OPEN);
        }
        throw e;
      }
    });

    return result;
  }

  /**
   * Guard para `kitchen-fire.service.ts` — sólo se consume desde las
   * mutaciones `start`/`ready`/`delivered`/`cancel`/`revert`. Decisión
   * basada en la regla de Nancy:
   *
   *  1. Si no hay sesión abierta → la mutación pasa (mismo comportamiento
   *     de hoy: el fire nunca se bloquea por falta de sesión).
   *  2. Si hay sesión abierta y la posée el caller → mutación pasa.
   *  3. Si hay sesión ABIERTA poseída por otro y el caller NO es
   *     privilegiado:
   *     - `last_seen_at` reciente (<5min) → 403 KDS_STATION_LOCKED. El caller
   *       no es el dueño ni tiene override de rol; el turno está activo.
   *     - `last_seen_at` viejo (>=5min) → cierra la sesión en silencio (lazy
   *       inactividad) y deja pasar la mutación. NO abre una nueva: el
   *       operador actual no la pidió.
   *  4. Si hay sesión ABIERTA poseída por otro y el caller ES privilegiado →
   *     mutación pasa (registra `force_taken_by_user_id` si quiere, pero
   *     eso es acción explícita del botón "Tomar control" — la mutación no
   *     fuerza el rastro por sí sola para no contaminar la sesión del
   *     dueño actual sin su voluntad).
   *
   * Refresca `last_seen_at` lazy: sólo si han pasado más de 60s desde la
   * última marca. Cocina en hora pico dispara decenas de mutaciones por
   * minuto — un UPDATE por cada una contendía la fila y no aportaba
   * precisión útil.
   */
  async assertCanMutateStationTicket(ticketKdsId: number): Promise<void> {
    const { userId } = this.requireContext();

    // Solo lo que decide el guard: corre en cada toque de cocina (QUI-1396).
    const session = await this.prisma.kds_sessions.findFirst({
      where: { kds_id: ticketKdsId, status: 'open' },
      select: { id: true, opened_by: true, opened_at: true, last_seen_at: true },
    });
    if (!session) return; // caso 1

    // caso 2: dueño. Refresca lazy.
    if (session.opened_by === userId) {
      await this.refreshLastSeen(session, 60_000);
      return;
    }

    const lastSeen = (session.last_seen_at ?? session.opened_at).getTime();
    const ageMs = Date.now() - lastSeen;
    const isStale = ageMs >= KDS_IDLE_TIMEOUT_MS;
    const privileged = this.isCallerPrivileged();

    // caso 3: sesión fresca, caller no-dueño y no-privilegiado → bloquea.
    if (!isStale && !privileged) {
      throw new VendixHttpException(ErrorCodes.KDS_STATION_LOCKED, undefined, {
        kds_id: ticketKdsId,
        opened_by: session.opened_by,
        hint: 'La estación está siendo gestionada por otro operador. Pídele que cierre el turno o espera a que expire por inactividad.',
      });
    }

    // caso 3.stale / caso 4: libera la estación silenciosamente y pasa.
    // El privileged que quiera un rastro explícito usa el botón
    // "Tomar control", que llama `forceTake()` y deja la huella en la fila
    // cerrada con `closing_notes: tomada por el control manual`.
    if (isStale) {
      await this.prisma.kds_sessions.updateMany({
        where: { id: session.id, status: 'open' },
        data: {
          status: 'closed',
          closed_at: new Date(),
          closed_by: userId,
          closing_notes: 'liberada por inactividad',
          updated_at: new Date(),
        },
      });
      return;
    }

    // Privilegiado contra sesión fresca ajena: pasa y refresca lazy.
    await this.refreshLastSeen(session, 60_000);
  }

  /**
   * Refresh de `last_seen_at` con throttle. Si el último valor tiene menos
   * de `minIntervalMs` milisegundos, omite el UPDATE. Usado por heartbeat
   * explícito (minIntervalMs=0) y por el guard de mutación (60s) para no
   * escribir en una fila caliente en cada cambio de estado de ticket.
   */
  private async refreshLastSeen(
    session: { id: number; last_seen_at: Date | null },
    minIntervalMs: number,
  ): Promise<void> {
    const now = new Date();
    if (minIntervalMs > 0 && session.last_seen_at) {
      const age = now.getTime() - session.last_seen_at.getTime();
      if (age < minIntervalMs) return;
    }
    await this.prisma.kds_sessions.updateMany({
      where: { id: session.id, status: 'open' },
      data: { last_seen_at: now, updated_at: now },
    });
  }
}
