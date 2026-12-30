import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  comandaMayBeOnPaper,
  isKitchenAutoFireOn,
  kitchenCancelledDocumentId,
  loadRestaurantSettings,
  printsAnyComandaCentrally,
} from '../kitchen-fire/kitchen-auto-fire.util';
import { normalizeKitchenMode, resolveHybridPrintPolicyFrom } from '../kitchen-fire/kitchen-mode.util';
import { loadKitchenPaper, paperItemsOfTicket, type KitchenPaper } from '../kitchen-fire/kitchen-paper.util';
import { kitchenItemStationId } from '../kitchen-fire/kitchen-station-document.util';
import {
  AGENT_OFFLINE_AFTER_MS,
  BROWSER_AGENT,
  KITCHEN_FORMAT,
} from '../vendix-print/vendix-print.constants';
import { PrintAgentHubService } from '../vendix-print/services/print-agent-hub.service';
import { PrintAgentsService } from '../vendix-print/services/print-agents.service';
import { PrintDestinationsService } from '../vendix-print/services/print-destinations.service';
import { PrintJobsService } from '../vendix-print/services/print-jobs.service';
import { PrintRoutesService } from '../vendix-print/services/print-routes.service';
import { paperKindOf } from '../vendix-print/utils/print-paper.util';
import {
  ALERT_AFTER_MS,
  DEVICE_LEASE_MS,
  DISPATCH_GIVE_UP_MS,
  DISPATCH_RECHECK_MS,
  KitchenPrintTask,
  TASK_REASONS,
  TASK_TTL_MS,
  TASK_VIEW,
} from './kitchen-print.constants';

/** Una hoja entregada a un navegador para que la imprima. */
export interface KitchenPrintClaim {
  id: number;
  claim_id: string;
  document_id: string;
  order_id: number;
}

const ago = (ms: number, now = Date.now()) => new Date(now - ms);

/** QUI-1507 — ¿a esa hoja le queda algo por entregar que solo va en papel? */
const livesOnPaper = (paper: KitchenPaper | null, ticketId: number): boolean =>
  paperItemsOfTicket(paper, ticketId).some((item) => item.status !== 'cancelled');

const stateError = () => new VendixHttpException(ErrorCodes.VENDIX_PRINT_JOB_STATE_001);

/**
 * QUI-1484 — cola de las comandas que salen solas donde está la impresora. Nace
 * en la transacción del envío a cocina (`queueComandasInTx`) y aquí se saca: por
 * el equipo que la tienda eligió para las comandas (QUI-1494). Cada cambio de estado repite
 * su condición en el `UPDATE`: dos equipos, el servidor y el repaso pueden
 * intentarlo a la vez y solo uno la lleva.
 */
@Injectable()
export class KitchenPrintService {
  private readonly logger = new Logger(KitchenPrintService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly jobs: PrintJobsService,
    private readonly destinations: PrintDestinationsService,
    private readonly hub: PrintAgentHubService,
    private readonly notifications: NotificationsService,
    private readonly agents: PrintAgentsService,
    private readonly routes: PrintRoutesService,
  ) {}

  // ------------------------------------------------------------------ despacho

  /** Saca lo pendiente de ese pedido, o de toda la tienda. Nunca lanza. */
  async dispatchPending(orderId?: number, before?: Date): Promise<void> {
    const tasks = await this.prisma.kitchen_print_tasks.findMany({
      where: {
        status: 'pending',
        ...(orderId && { order_id: orderId }),
        ...(before && { updated_at: { lte: before } }),
      },
      orderBy: { id: 'asc' },
      take: 50,
      select: TASK_VIEW,
    });
    for (const task of tasks) {
      try {
        await this.dispatch(task);
      } catch (error) {
        this.logger.error(`Comanda ${task.document_id}: ${(error as Error)?.message}`);
      }
    }
    this.announce(tasks.map((task) => task.order_id));
  }

  private async dispatch(task: KitchenPrintTask): Promise<void> {
    // Marca que ya va en camino: lo que se cancele desde aquí necesita su hoja.
    const claim_id = randomUUID();
    if (!(await this.move(task.id, { status: 'pending' }, { claim_id }))) return;
    const mine = { status: 'pending', claim_id };

    if (task.kind === 'comanda') {
      const ticket = await this.prisma.kitchen_tickets.findFirst({
        where: { id: task.kitchen_ticket_id },
        select: { status: true, items: { take: 1, select: { id: true } } },
      });
      // QUI-1507 — con solo bebidas por entregar la hoja todavía hace falta; una
      // hoja sin platos a la que le cancelaron todo, no.
      const dishes = ticket?.items?.length !== 0 && ticket?.status !== 'cancelled';
      const needed =
        ticket &&
        (dishes ||
          livesOnPaper(
            await loadKitchenPaper(this.prisma, this.storeId(), task.order_id),
            task.kitchen_ticket_id,
          ));
      if (!needed) {
        await this.move(task.id, mine, {
          status: 'cancelled',
          claim_id: null,
          error_code: TASK_REASONS.NOT_NEEDED,
        });
        return;
      }
    }

    let sent: Awaited<ReturnType<PrintJobsService['enqueue']>>;
    try {
      sent = await this.jobs.enqueue(
        {
          format_type: KITCHEN_FORMAT,
          document_id: task.document_id,
          trigger: 'auto',
          // La misma salida nunca entra dos veces; un reintento pedido, sí.
          ...(task.attempts > 0 && { request_id: `r${task.attempts}` }),
        },
        // Quien pidió: el despacho puede correr en el servidor, sin sesión.
        { kitchen_to_register: true, requested_by: task.requested_by },
      );
    } catch (error) {
      this.logger.warn(`Comanda ${task.document_id} sin despachar: ${(error as Error)?.message}`);
      const givenUp = task.queued_at < ago(DISPATCH_GIVE_UP_MS);
      await this.move(task.id, mine, {
        claim_id: null,
        ...(givenUp && {
          status: 'failed',
          error_code: TASK_REASONS.DISPATCH,
          error_message: 'No se pudo preparar la comanda para imprimir.',
        }),
      });
      return;
    }

    if (sent.jobs.length === 0) {
      await this.move(task.id, mine, { status: 'waiting', claim_id: null });
      return;
    }
    const store_id = this.storeId();
    // Juntos: si se corta aquí, el repaso la vuelve a despachar completa.
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const { count } = await tx.kitchen_print_tasks.updateMany({
        where: { id: task.id, store_id, ...mine },
        data: {
          status: 'queued',
          claim_id: null,
          print_job_ids: sent.jobs.map((job) => job.id),
        },
      });
      // Un área sin impresora espera a que alguien la imprima.
      if (count === 0 || sent.browser_documents.length === 0) return;
      await tx.kitchen_print_tasks.createMany({
        data: sent.browser_documents.map((document_id) => ({
          store_id,
          order_id: task.order_id,
          kitchen_ticket_id: task.kitchen_ticket_id,
          kind: task.kind,
          document_id,
          status: 'waiting',
          requested_by: task.requested_by,
        })),
        skipDuplicates: true,
      });
    });
  }

  // --------------------------------------------------------------- cancelados

  /**
   * Deja en la cola la hoja «Cancelado» de lo que ya salió en papel. Una por
   * comanda y área con todo lo cancelado junto; lo que no alcanzó a salir se
   * anota y no gasta papel.
   */
  async reconcileCancelled(ticketId: number): Promise<void> {
    const store_id = this.storeId();
    // Esa comanda no la imprimió el servidor: nada que hacer.
    const central = await this.prisma.kitchen_print_tasks.findFirst({
      where: { kitchen_ticket_id: ticketId, kind: 'comanda' },
      select: { id: true },
    });
    if (!central) return;
    const separates = await this.destinations.separatesKitchenAreas();
    const order_id = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      // Dos avisos del mismo ticket no arman la hoja dos veces.
      await tx.$executeRaw`SELECT id FROM kitchen_tickets WHERE id = ${ticketId} AND store_id = ${store_id} FOR UPDATE`;
      const mine = { store_id, kitchen_ticket_id: ticketId };
      const ticket = await tx.kitchen_tickets.findFirst({
        where: { id: ticketId, store_id },
        select: {
          status: true,
          order_id: true,
          kds_id: true,
          items: {
            orderBy: { id: 'asc' },
            select: {
              id: true,
              order_item_id: true,
              status: true,
              is_delivery_only: true,
              product: { select: { kds_id: true } },
            },
          },
        },
      });
      if (!ticket) return null;
      const paper = await loadKitchenPaper(tx, store_id, ticket.order_id);
      const nothingLeft = ticket.status === 'cancelled' || ticket.items.length === 0;
      if (nothingLeft && !livesOnPaper(paper, ticketId)) {
        await tx.kitchen_print_tasks.updateMany({
          where: {
            ...mine,
            kind: 'comanda',
            claim_id: null,
            OR: [
              { status: { in: ['pending', 'waiting'] } },
              { status: 'failed', error_code: { not: TASK_REASONS.UNCONFIRMED } },
            ],
          },
          data: { status: 'cancelled', error_code: TASK_REASONS.NOT_NEEDED },
        });
      }
      const tasks = await tx.kitchen_print_tasks.findMany({
        where: mine,
        select: {
          kind: true,
          status: true,
          error_code: true,
          claim_id: true,
          item_ids: true,
          requested_by: true,
        },
      });
      const comandas = tasks.filter((task) => task.kind === 'comanda');
      if (comandas.length === 0) return null;

      const covered = new Set(tasks.flatMap((task) => task.item_ids));
      const isGone = (i: { id: number; status: string }) =>
        i.status === 'cancelled' && !covered.has(i.id);
      // QUI-1518 — lo «Por entregar» de la pantalla no sale en la comanda: si se
      // eligió para el papel, está en `goneOnPaper`.
      const gone = ticket.items.filter((i) => !i.is_delivery_only && isGone(i));
      const goneOnPaper = paperItemsOfTicket(paper, ticketId).filter(isGone);
      if (gone.length + goneOnPaper.length === 0) return ticket.order_id;
      // Reenviada a cocina: la línea vive en otra comanda, no está cancelada.
      const resent = new Set(
        gone.length === 0 ? [] : (
          await tx.kitchen_ticket_items.findMany({
            where: {
              order_item_id: { in: gone.map((i) => i.order_item_id) },
              id: { gt: gone[0].id },
              kitchen_ticket_id: { not: ticketId },
            },
            select: { order_item_id: true },
          })
        ).map((i) => i.order_item_id),
      );
      const items = [...gone.filter((i) => !resent.has(i.order_item_id)), ...goneOnPaper];
      if (items.length === 0) return ticket.order_id;

      const onPaper = comandas.some(comandaMayBeOnPaper);
      const physical =
        normalizeKitchenMode(
          ((await loadRestaurantSettings(tx, store_id)) as { kitchen_mode?: unknown } | null)
            ?.kitchen_mode,
        ) === 'physical';
      const sheets = new Map<number, number[]>();
      for (const item of items) {
        const area = physical && separates ? kitchenItemStationId(item, ticket.kds_id) : ticket.kds_id;
        sheets.set(area, [...(sheets.get(area) ?? []), item.id]);
      }
      await tx.kitchen_print_tasks.createMany({
        data: [...sheets.values()].map((item_ids) => ({
          ...mine,
          order_id: ticket.order_id,
          kind: 'cancelled',
          document_id: kitchenCancelledDocumentId(ticketId, item_ids[0]),
          item_ids,
          requested_by: RequestContextService.getUserId() ?? comandas[0].requested_by,
          ...(!onPaper && { status: 'cancelled', error_code: TASK_REASONS.NOT_NEEDED }),
        })),
        skipDuplicates: true,
      });
      return ticket.order_id;
    });
    if (order_id) await this.dispatchPending(order_id);
  }

  /**
   * QUI-1507 — se quitó algo de la orden. Una línea que solo va en papel no tiene
   * fila de cocina que avise: se revisan las hojas donde salió.
   */
  async reconcilePaper(orderId: number): Promise<void> {
    const paper = await loadKitchenPaper(this.prisma, this.storeId(), orderId);
    const tickets = new Set(
      paper?.sends.filter((send) => send.line.cancelled_at).map((send) => send.ticket_id),
    );
    for (const ticketId of tickets) await this.reconcileCancelled(ticketId);
  }

  // ------------------------------------------------------ este equipo, comandas

  /**
   * «Este equipo imprime las comandas»: atajo de Configuración → Impresoras. El
   * navegador queda como un equipo más, con las comandas elegidas.
   */
  async markDevice(device_key: string, name: string) {
    const agent = await this.agents.registerBrowser(device_key, name);
    const roll = agent.printers.find((p) => paperKindOf(p.paper_width_mm) === 'roll');
    if (roll) await this.routes.save({ format_type: KITCHEN_FORMAT, printer_id: roll.id });
    await this.dispatchWaiting();
    this.announce([0]);
    return this.status(device_key);
  }

  /** Cambió quién imprime: lo que esperaba impresora vuelve a buscarla. */
  async dispatchWaiting(): Promise<void> {
    await this.prisma.kitchen_print_tasks.updateMany({
      where: { status: 'waiting', claim_id: null },
      data: { status: 'pending' },
    });
    await this.dispatchPending();
  }

  /** Las comandas dejan de salir por el navegador que las tenía elegidas. */
  async unmarkDevice(device_key?: string) {
    const { device } = await this.destinations.comandaPrinters();
    const printers: Array<{ id: number }> = device
      ? await this.prisma.print_printers.findMany({
          where: { agent_id: device.id },
          select: { id: true },
        })
      : [];
    for (const { id } of printers) {
      await this.routes.release({ format_type: KITCHEN_FORMAT, printer_id: id });
    }
    this.announce([0]);
    return this.status(device_key);
  }

  /** «Imprimir en este equipo»: solo lo que ninguna impresora tiene ya en su cola. */
  async take(id: number): Promise<KitchenPrintClaim> {
    const task = await this.own(id);
    const claim_id = randomUUID();
    const won = await this.move(
      task.id,
      // Un pendiente con reserva se está mandando a la impresora ahora mismo.
      {
        status: { in: ['pending', 'waiting', 'failed'] },
        OR: [{ claim_id: null }, { status: 'failed' }],
      },
      {
        status: 'printing',
        claim_id,
        lease_expires_at: new Date(Date.now() + DEVICE_LEASE_MS),
        error_code: null,
        error_message: null,
      },
    );
    if (!won) throw stateError();
    return { id: task.id, claim_id, document_id: task.document_id, order_id: task.order_id };
  }

  /** Respuesta del navegador. Vale aunque llegue tarde, si nadie más la movió. */
  async finish(id: number, claim_id: string, ok: boolean, error?: string): Promise<void> {
    const task = await this.own(id);
    if (ok && task.status === 'printed') return;
    const done = await this.move(
      id,
      {
        claim_id,
        OR: [{ status: 'printing' }, { status: 'failed', error_code: TASK_REASONS.UNCONFIRMED }],
      },
      ok
        ? {
            status: 'printed',
            printed_at: new Date(),
            lease_expires_at: null,
            error_code: null,
            error_message: null,
          }
        : {
            status: 'failed',
            claim_id: null,
            lease_expires_at: null,
            error_code: TASK_REASONS.BROWSER,
            error_message: error?.trim() || 'El equipo no pudo imprimir la comanda.',
          },
    );
    if (!done) throw stateError();
    this.announce([task.order_id]);
  }

  // ---------------------------------------------------------------- decisiones

  /** «Reintentar»: vuelve a buscar quién la imprima. */
  async retry(id: number): Promise<void> {
    const task = await this.own(id);
    const back = await this.move(
      id,
      {
        attempts: task.attempts,
        OR: [{ status: { in: ['pending', 'waiting'] }, claim_id: null }, { status: 'failed' }],
      },
      {
        status: 'pending',
        attempts: task.attempts + 1,
        claim_id: null,
        lease_expires_at: null,
        error_code: null,
        error_message: null,
        queued_at: new Date(),
        alerted_at: null,
      },
    );
    if (!back) throw stateError();
    await this.dispatchPending(task.order_id);
  }

  /** «Sí salió». */
  async confirmPrinted(id: number): Promise<void> {
    await this.close(id, ['failed'], { status: 'printed', printed_at: new Date() });
  }

  /** «Descartar»: no se imprime. */
  async discard(id: number): Promise<void> {
    await this.close(id, ['pending', 'waiting', 'failed'], {
      status: 'cancelled',
      error_code: TASK_REASONS.DISCARDED,
    });
  }

  private async close(
    id: number,
    from: string[],
    data: Prisma.kitchen_print_tasksUncheckedUpdateManyInput,
  ): Promise<void> {
    const task = await this.own(id);
    if (!(await this.move(id, { status: { in: from } }, { claim_id: null, ...data }))) {
      throw stateError();
    }
    this.announce([task.order_id]);
  }

  // ------------------------------------------------------------------ consulta

  /** Quién imprime en la tienda y qué comandas siguen sin salir. */
  async status(device_key?: string) {
    const restaurant = await loadRestaurantSettings(this.prisma, this.storeId());
    // La lista de «solo pantalla» es del modo híbrido: en física imprimen todas.
    const policy = resolveHybridPrintPolicyFrom(restaurant);
    const [mine, printers, issues] = await Promise.all([
      device_key
        ? this.prisma.print_agents.findFirst({
            where: { installation_id: device_key, kind: BROWSER_AGENT },
            select: { id: true },
          })
        : null,
      this.destinations.comandaPrinters(policy.enabled ? policy.screenOnlyKdsIds : undefined),
      this.prisma.kitchen_print_tasks.findMany({
        // Las que tiene Vendix Print (`queued`) ya salen en su propia lista.
        where: {
          OR: [
            { status: 'failed' },
            { status: { in: ['pending', 'waiting'] }, queued_at: { lte: ago(ALERT_AFTER_MS) } },
          ],
        },
        orderBy: { id: 'desc' },
        take: 50,
        select: TASK_VIEW,
      }),
    ]);
    const { device } = printers;
    return {
      enabled: isKitchenAutoFireOn(restaurant),
      prints: printsAnyComandaCentrally(restaurant),
      printer_ready: printers.ready,
      areas_without_printer: printers.missing,
      device: device && {
        name: device.name,
        is_this: device.id === mine?.id,
        is_online:
          device.last_seen_at !== null && device.last_seen_at > ago(AGENT_OFFLINE_AFTER_MS),
      },
      issues: await this.withOrderNumbers(issues),
    };
  }

  /**
   * «Enviado a cocina»: si las comandas de este pedido ya salieron. Con
   * `ticketIds`, solo las de ese envío: una ronda anterior sin resolver no es la suya.
   */
  async orderStatus(orderId: number, ticketIds?: number[]) {
    const tasks = await this.prisma.kitchen_print_tasks.findMany({
      where: {
        order_id: orderId,
        NOT: { status: 'cancelled' },
        ...(ticketIds?.length && { kitchen_ticket_id: { in: ticketIds } }),
      },
      orderBy: { id: 'asc' },
      select: TASK_VIEW,
    });
    const outcomes = await this.jobOutcomes(tasks);
    const now = Date.now();
    const states = tasks.map((task) => {
      const outcome = task.status === 'queued' ? outcomes.get(task.id) : task.status;
      if (outcome === 'printed' || outcome === 'failed') return outcome;
      return task.status !== 'printing' && task.queued_at < ago(ALERT_AFTER_MS, now)
        ? 'failed'
        : 'pending';
    });
    return {
      order_id: orderId,
      /** `null`: las comandas de este pedido no las imprime el servidor. */
      state:
        states.length === 0
          ? null
          : (['failed', 'pending', 'printed'] as const).find((s) => states.includes(s)) ?? null,
    };
  }

  private async withOrderNumbers(tasks: KitchenPrintTask[]) {
    const orders = tasks.length
      ? await this.prisma.orders.findMany({
          where: { id: { in: [...new Set(tasks.map((task) => task.order_id))] } },
          select: { id: true, order_number: true },
        })
      : [];
    const numbers = new Map(orders.map((o): [number, string] => [o.id, o.order_number]));
    return tasks.map(({ claim_id: _claim, print_job_ids: _jobs, ...task }) => ({
      ...task,
      order_number: numbers.get(task.order_id) ?? null,
    }));
  }

  // ------------------------------------------------------------------ vigilancia

  /** Repaso de la tienda (worker): despacha lo atrasado, vence y avisa. */
  async settle(now = new Date()): Promise<void> {
    const at = now.getTime();
    // Un despacho que se cayó a mitad: la misma salida no entra dos veces.
    await this.prisma.kitchen_print_tasks.updateMany({
      where: { status: 'pending', claim_id: { not: null }, updated_at: { lte: ago(DISPATCH_GIVE_UP_MS, at) } },
      data: { claim_id: null },
    });
    await this.prisma.kitchen_print_tasks.updateMany({
      where: { status: 'printing', lease_expires_at: { lte: now } },
      data: {
        status: 'failed',
        lease_expires_at: null,
        error_code: TASK_REASONS.UNCONFIRMED,
        error_message: 'No sabemos si alcanzó a salir. Mira la impresora antes de reintentar.',
      },
    });
    await this.prisma.kitchen_print_tasks.updateMany({
      where: { status: { in: ['pending', 'waiting'] }, queued_at: { lte: ago(TASK_TTL_MS, at) } },
      data: {
        status: 'failed',
        claim_id: null,
        error_code: TASK_REASONS.STALE,
        error_message: 'Pasaron más de 30 minutos sin poder imprimir.',
      },
    });
    await this.dispatchPending(undefined, ago(DISPATCH_RECHECK_MS, at));
    const failedJobs = await this.syncQueued();
    await this.alert(now, failedJobs);
  }

  /** Cierra las que Vendix Print ya resolvió. Devuelve las que necesitan a alguien. */
  private async syncQueued(): Promise<number[]> {
    const queued = await this.prisma.kitchen_print_tasks.findMany({
      where: { status: 'queued' },
      orderBy: { id: 'asc' },
      take: 200,
      select: TASK_VIEW,
    });
    const outcomes = await this.jobOutcomes(queued);
    const failed: number[] = [];
    for (const task of queued) {
      const outcome = outcomes.get(task.id);
      if (outcome === 'failed') failed.push(task.id);
      if (outcome !== 'printed' && outcome !== 'cancelled') continue;
      await this.move(
        task.id,
        { status: 'queued' },
        { status: outcome, ...(outcome === 'printed' && { printed_at: new Date() }) },
      );
      this.announce([task.order_id]);
    }
    return failed;
  }

  /** Cómo van en Vendix Print las hojas de cada comanda. */
  private async jobOutcomes(
    tasks: KitchenPrintTask[],
  ): Promise<Map<number, 'printed' | 'cancelled' | 'failed' | 'pending'>> {
    const ids = tasks.filter((t) => t.status === 'queued').flatMap((t) => t.print_job_ids);
    type Job = { id: number; status: string; claim_id: string | null };
    const jobs: Job[] = ids.length
      ? await this.prisma.print_jobs.findMany({
          where: { id: { in: ids } },
          select: { id: true, status: true, claim_id: true },
        })
      : [];
    const byId = new Map(jobs.map((job): [number, Job] => [job.id, job]));
    return new Map(
      tasks.map((task) => {
        const own = task.print_job_ids.flatMap<Job>((id: number) => byId.get(id) ?? []);
        if (own.some((job) => job.status === 'failed' || job.status === 'needs_review')) {
          return [task.id, 'failed'];
        }
        if (own.some((job) => job.status === 'pending' || job.status === 'sent')) {
          return [task.id, 'pending'];
        }
        // Cancelada con reserva: alguien la sacó desde su navegador.
        const out = own.some((job) => job.status === 'printed' || job.claim_id !== null);
        return [task.id, out ? 'printed' : 'cancelled'];
      }),
    );
  }

  /** Un aviso por pedido, una sola vez hasta que alguien reintente. */
  private async alert(now: Date, failedJobs: number[]): Promise<void> {
    const due = await this.prisma.kitchen_print_tasks.findMany({
      where: {
        alerted_at: null,
        OR: [
          { status: 'failed' },
          { id: { in: failedJobs } },
          {
            status: { in: ['pending', 'waiting', 'queued'] },
            queued_at: { lte: ago(ALERT_AFTER_MS, now.getTime()) },
          },
        ],
      },
      orderBy: { id: 'asc' },
      take: 100,
      select: TASK_VIEW,
    });
    const orders = new Set<number>();
    for (const task of due) {
      if (await this.move(task.id, { alerted_at: null }, { alerted_at: now })) {
        orders.add(task.order_id);
      }
    }
    for (const order_id of orders) {
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id },
        select: { order_number: true },
      });
      const number = order?.order_number ?? order_id;
      await this.notifications.createAndBroadcast(
        this.storeId(),
        'kitchen_dispatch_failed',
        'La comanda no salió',
        `La comanda del pedido #${number} sigue sin imprimir. Reinténtala o imprímela en este equipo.`,
        { order_id, order_number: order?.order_number, kind: 'comanda' },
      );
    }
    this.announce(orders);
  }

  // ------------------------------------------------------------------- comunes

  private async own(id: number): Promise<KitchenPrintTask> {
    const task = await this.prisma.kitchen_print_tasks.findFirst({
      where: { id },
      select: TASK_VIEW,
    });
    if (!task) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_JOB_NOT_FOUND_001);
    return task;
  }

  /** Cambia la fila solo si sigue como se esperaba. */
  private async move(
    id: number,
    from: Prisma.kitchen_print_tasksWhereInput,
    data: Prisma.kitchen_print_tasksUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await this.prisma.kitchen_print_tasks.updateMany({
      where: { AND: [{ id }, from] },
      data,
    });
    return count === 1;
  }

  /** Refresca las pantallas abiertas. */
  private announce(orderIds: Iterable<number>): void {
    for (const order_id of new Set(orderIds)) {
      this.hub.notifyPanel(this.storeId(), { type: 'kitchen_print.updated', data: { order_id } });
    }
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }
}
