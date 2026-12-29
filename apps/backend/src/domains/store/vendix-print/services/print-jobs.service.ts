import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PrintGatewayService } from '../../print-formats/services/print-gateway.service';
import {
  AGENT_OFFLINE_AFTER_MS,
  AGENT_OFFLINE_AFTER_MS,
  BROWSER_AGENT,
  DirectPrintFormat,
  JOB_IMAGES_FRESH_MS,
  JOB_TTL_MS,
  LOCAL_DOCUMENT_FORMAT,
  PRINT_JOB_REASONS,
  PrintNotice,
  ROUTE_FORMATS,
  RouteFormat,
  SHEET_ROUTE_FORMATS,
  TEMPLATE_PAPER_FORMATS,
  isCertificate,
} from '../vendix-print.constants';
import {
  CreateLocalPrintJobDto,
  CreatePrintJobDto,
  ListPrintJobsQueryDto,
} from '../dto/vendix-print.dto';
import { PrintAgentHubService } from './print-agent-hub.service';
import {
  PrintDestination,
  PrintDestinationsService,
  PrintResolveOptions,
  copyKey,
  sheetKey,
} from './print-destinations.service';
import { assertCanPrint, visibleJobs } from '../utils/print-access.util';
import {
  PaperKind,
  SheetPage,
  isSheetPaper,
  paperKindOf,
  sheetPageOf,
} from '../utils/print-paper.util';
import { backupPlace, isPlaceReady } from '../utils/print-routing.util';
import {
  finishSheet,
  isSafeLocalSheet,
  keepRowsWhole,
  noticesFor,
} from '../utils/print-sheet.util';
import { PLACE_VIEW, PrintRoutesService, USABLE_PRINTER } from './print-routes.service';

/** Nunca incluye el documento ni la reserva: el panel no los necesita. */
export const JOB_VIEW = {
  id: true,
  format_type: true,
  document_id: true,
  title: true,
  copies: true,
  status: true,
  attempts: true,
  error_code: true,
  error_message: true,
  created_at: true,
  printed_at: true,
  printer: { select: { id: true, name: true, agent_id: true, paper_width_mm: true } },
} as const satisfies Prisma.print_jobsSelect;

export type PrintJobView = Prisma.print_jobsGetPayload<{ select: typeof JOB_VIEW }>;

const OWN_JOB = {
  id: true,
  format_type: true,
  document_id: true,
  printer_id: true,
  copies: true,
  status: true,
  claim_id: true,
  content_html: true,
  content_meta: true,
  created_at: true,
} as const satisfies Prisma.print_jobsSelect;

/** Estados en los que una persona puede decidir qué hacer con el trabajo. */
const OPEN_FOR_DECISION = ['pending', 'failed', 'needs_review'] as const;

/** Cola de impresión de la tienda: enviar, consultar y resolver fallas. */
@Injectable()
export class PrintJobsService {
  private readonly logger = new Logger(PrintJobsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly gateway: PrintGatewayService,
    private readonly destinations: PrintDestinationsService,
    private readonly hub: PrintAgentHubService,
    private readonly routes: PrintRoutesService,
  ) {}

  /**
   * Manda un documento a la impresora que le toca según las reglas.
   *
   * `browser_documents` son las hojas SIN destino: quien llama las imprime como
   * siempre, con el cuadro del navegador. Una tienda sin equipos o sin reglas
   * recibe ahí el mismo documento que pidió y nada se guarda.
   */
  async enqueue(
    dto: CreatePrintJobDto,
    options: PrintResolveOptions = {},
  ): Promise<{
    jobs: PrintJobView[];
    browser_documents: string[];
  }> {
    const storeId = this.requireStoreId();
    assertCanPrint(dto.format_type);
    const sheets = await this.destinations.resolve(dto, options);
    if (sheets.every((s) => s.targets.length === 0)) {
      return { jobs: [], browser_documents: [dto.document_id] };
    }

    const keyOf = (sheet: PrintDestination) =>
      [dto.trigger, dto.format_type, sheet.document_id, dto.request_id].filter(Boolean).join('|');
    // La primera impresora lleva la clave de siempre: si entre dos envíos del mismo
    // pedido cambió el destino, la hoja no entra dos veces.
    const routed = sheets.flatMap((sheet) =>
      sheet.targets.map((target, i) => ({
        sheet,
        target,
        dedupe_key: i === 0 ? keyOf(sheet) : copyKey(keyOf(sheet), target.printer_id),
      })),
    );
    const keys = routed.map((r) => r.dedupe_key);
    const existing = await this.prisma.print_jobs.findMany({
      where: { dedupe_key: { in: keys } },
      select: { dedupe_key: true },
    });
    const known = new Set(existing.map((job) => job.dedupe_key));

    // Se arma todo antes de guardar: si una hoja falla no queda media comanda.
    const byTemplate = (TEMPLATE_PAPER_FORMATS as readonly string[]).includes(dto.format_type);
    const rows: Prisma.print_jobsCreateManyInput[] = [];
    for (const { sheet, target, dedupe_key } of routed) {
      if (known.has(dedupe_key)) continue;
      const { paper_width_mm, copies, ...printer } = target;
      const { template_copies, ...content } = await this.build(
        dto.format_type,
        sheet.document_id,
        paper_width_mm,
        dto.notices,
      );
      const sheetPrinter = isSheetPaper(paper_width_mm);
      if (
        sheetPrinter ? !content.content_meta.page : byTemplate && !content.content_meta.is_roll
      ) {
        // La copia no cabe en esa impresora: sale solo la hoja principal.
        if (target !== sheet.targets[0]) continue;
        // La plantilla cambió de papel y su impresora no lo tiene: como hoy.
        return { jobs: [], browser_documents: [dto.document_id] };
      }
      rows.push({
        store_id: storeId,
        ...printer,
        copies: copies ?? template_copies,
        format_type: dto.format_type,
        document_id: sheet.document_id,
        source_id: sheet.source_id,
        kds_id: sheet.kds_id,
        cash_register_id: sheet.cash_register_id,
        title: sheet.title,
        dedupe_key,
        ...content,
        expires_at: new Date(Date.now() + JOB_TTL_MS),
        created_by: RequestContextService.getUserId() ?? null,
      });
    }
    await this.insert(rows);

    return {
      jobs: await this.prisma.print_jobs.findMany({
        where: { dedupe_key: { in: keys } },
        orderBy: { id: 'asc' },
        select: JOB_VIEW,
      }),
      browser_documents: sheets.filter((s) => s.targets.length === 0).map((s) => s.document_id),
    };
  }

  /**
   * Manda un documento que armó la pantalla (la pre-cuenta de un carrito no existe
   * en el servidor). `job: null` = sin impresora: la imprime el navegador.
   */
  async enqueueLocal(dto: CreateLocalPrintJobDto): Promise<{ job: PrintJobView | null }> {
    const storeId = this.requireStoreId();
    const certificate = isCertificate(dto.document) ? dto.document : null;
    const format_type = certificate ?? LOCAL_DOCUMENT_FORMAT;
    assertCanPrint(format_type);
    const { targets, cash_register_id } = await this.destinations.resolveLocal(
      dto.document,
      dto.order_id ?? null,
    );
    const [main, ...others] = targets;
    const fits = (width: number) => isSheetPaper(width) === !!certificate;
    if (!main || !fits(main.paper_width_mm)) return { job: null };
    const page = certificate && sheetPageOf(dto.html);
    if (!isSafeLocalSheet(dto.html) || (certificate && !page)) {
      throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_SHEET_INVALID_001);
    }
    const dedupe_key = `manual|${dto.document}|${dto.document_id}|${dto.request_id}`;
    await this.insert(
      [main, ...others.filter((target) => fits(target.paper_width_mm))].map(
        ({ paper_width_mm: _, copies, ...printer }, i) => ({
          store_id: storeId,
          ...printer,
          copies: copies ?? dto.copies,
          format_type,
          document_id: `${dto.document}:${dto.document_id}`,
          cash_register_id,
          title: dto.title,
          dedupe_key: i === 0 ? dedupe_key : copyKey(dedupe_key, printer.printer_id),
          content_html: page ? keepRowsWhole(dto.html) : dto.html,
          // `local`: no hay de dónde volver a armarla, un reintento imprime lo guardado.
          content_meta: page
            ? { ...sheetMeta(page), local: true }
            : {
                width_mm: dto.width_mm,
                printable_width_mm: dto.printable_width_mm,
                content_width_mm: dto.content_width_mm,
                is_roll: true,
                local: true,
              },
          expires_at: new Date(Date.now() + JOB_TTL_MS),
          created_by: RequestContextService.getUserId() ?? null,
        }),
      ),
    );
    return {
      job: await this.prisma.print_jobs.findFirst({ where: { dedupe_key }, select: JOB_VIEW }),
    };
  }

  /** Arma la hoja con la plantilla de la tienda, al ancho de la impresora. */
  private async build(
    format: DirectPrintFormat,
    documentId: string,
    paperWidthMm: number,
    requested: readonly PrintNotice[] = [],
  ) {
    const notices = noticesFor(format, requested);
    const { html, copies, width_mm, printable_width_mm, content_width_mm, is_roll, items_key } =
      await this.gateway.renderDocument(
        this.requireStoreId(),
        format,
        documentId,
        'html',
        false,
        paperWidthMm,
      );
    // Una hoja vacía nunca entra en la cola: sin documento, imprime el navegador.
    if (!html) throw new VendixHttpException(ErrorCodes.PRINT_GATEWAY_RENDER_FAILED_001);
    const page = isSheetPaper(paperWidthMm) && !is_roll ? sheetPageOf(html) : null;
    return {
      template_copies: copies,
      content_html: finishSheet(page ? keepRowsWhole(html) : html, notices),
      content_meta: {
        width_mm,
        printable_width_mm,
        content_width_mm,
        is_roll,
        items_key,
        // Para que un reintento que rearma la hoja conserve sus rótulos.
        ...(notices.length > 0 && { notices }),
        ...(page && { page: { ...page } }),
      },
    };
  }

  /** «Imprimir prueba»: hoja con tildes, el ancho configurado y qué se está probando. */
  async printTest(printerId: number, requestId: string, label?: string): Promise<PrintJobView> {
    const storeId = this.requireStoreId();
    const printer = await this.usablePrinter(printerId);
    const dedupe_key = `test|${printer.id}|${requestId}`;
    await this.insert([
      {
        store_id: storeId,
        printer_id: printer.id,
        agent_id: printer.agent_id,
        document_id: 'test',
        title: label ? `Prueba: ${label}` : 'Hoja de prueba',
        dedupe_key,
        ...testSheet(printer.paper_width_mm, label),
        expires_at: new Date(Date.now() + JOB_TTL_MS),
        created_by: RequestContextService.getUserId() ?? null,
      },
    ]);
    return (await this.prisma.print_jobs.findFirst({
      where: { dedupe_key },
      select: JOB_VIEW,
    }))!;
  }

  /** Dos pedidos simultáneos con la misma clave dejan una sola fila. */
  private async insert(rows: Prisma.print_jobsCreateManyInput[]): Promise<void> {
    if (rows.length === 0) return;
    await this.prisma.print_jobs.createMany({ data: rows, skipDuplicates: true });
    await this.wake([...new Set(rows.map((r) => r.agent_id))]);
  }

  /**
   * Avisa que hay trabajo. La app tiene su conexión; un equipo con navegador se
   * entera por el aviso de las pantallas y pregunta qué le toca.
   */
  private async wake(agentIds: number[]): Promise<void> {
    for (const id of agentIds) this.hub.notify(id, 'jobs');
    const browsers: Array<{ id: number }> = await this.prisma.print_agents.findMany({
      where: { id: { in: agentIds }, kind: BROWSER_AGENT },
      select: { id: true },
    });
    for (const { id } of browsers) {
      this.hub.notifyPanel(this.requireStoreId(), { type: 'print_agent.updated', data: { id } });
    }
  }

  // ------------------------------------------------------------------ consulta

  async list(query: ListPrintJobsQueryDto) {
    await this.settleOverdue();
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.print_jobsWhereInput = {
      ...visibleJobs(),
      ...(query.status?.length && { status: { in: query.status } }),
    };
    const [data, total] = await Promise.all([
      this.prisma.print_jobs.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: { ...JOB_VIEW, content_meta: true },
      }),
      this.prisma.print_jobs.count({ where }),
    ]);
    return {
      // El papel de la hoja, no el de su impresora: a esa le pudieron cambiar el papel.
      data: data.map(({ content_meta, ...job }) => ({ ...job, paper: paperOf(content_meta) })),
      total,
      page,
      limit,
    };
  }

  /**
   * Lo que cualquier pantalla que imprime necesita saber: qué documentos salen
   * directo, a qué impresoras se puede mandar, cuántas fallas hay sin resolver y
   * cuántas hojas esperan a un equipo desconectado.
   */
  async summary(deviceKey?: string) {
    await this.settleOverdue();
    const onlineSince = new Date(Date.now() - AGENT_OFFLINE_AFTER_MS);
    const [general, routes, thisAgent, printers, needsAttention, waitingOffline] = await Promise.all([
      this.routes.generalAgents(),
      this.routes.activeRoutesByFormat(),
      deviceKey
        ? this.prisma.print_agents.findFirst({
            where: { installation_id: deviceKey, kind: BROWSER_AGENT, revoked_at: null },
            select: { id: true, name: true },
          })
        : null,
      this.prisma.print_printers.findMany({
        where: USABLE_PRINTER,
        orderBy: { id: 'asc' },
        select: {
          id: true,
          name: true,
          paper_width_mm: true,
          is_available: true,
          agent: { select: { name: true, last_seen_at: true } },
        },
      }),
      this.prisma.print_jobs.count({
        where: { ...visibleJobs(), status: { in: ['failed', 'needs_review'] } },
      }),
      this.prisma.print_jobs.count({
        where: {
          AND: [
            visibleJobs(),
            { status: 'pending' },
            { printer: { agent: { OR: [{ last_seen_at: null }, { last_seen_at: { lte: onlineSince } }] } } },
          ],
        },
      }),
    ]);
    return {
      direct_formats: directFormats([...routes.keys()], general),
      /** Este navegador, si es un equipo que imprime. */
      this_agent: thisAgent,
      needs_attention: needsAttention,
      waiting_offline: waitingOffline,
      printers: printers.map((p) => ({
        id: p.id,
        name: p.name,
        paper_width_mm: p.paper_width_mm,
        agent_name: p.agent.name,
        is_available: p.is_available,
        is_online: p.agent.last_seen_at !== null && p.agent.last_seen_at > onlineSince,
      })),
    };
  }

  // ---------------------------------------------------------------- decisiones

  /** «Reintentar» o «Usar otra impresora». Vuelve a la cola con otros 30 min. */
  async retry(id: number, printerId?: number): Promise<PrintJobView> {
    await this.settleOverdue();
    const job = await this.ownJob(id);
    if (job.content_html === null) {
      throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_JOB_STATE_001);
    }
    const printer = await this.usablePrinter(printerId ?? job.printer_id);
    const rebuilt = await this.rebuildIfNeeded(job, printer.paper_width_mm);
    await this.decide(id, {
      ...rebuilt,
      status: 'pending',
      printer_id: printer.id,
      agent_id: printer.agent_id,
      claim_id: null,
      lease_expires_at: null,
      printing_started_at: null,
      error_code: null,
      error_message: null,
      expires_at: new Date(Date.now() + JOB_TTL_MS),
    });
    // QUI-1484 — si esta comanda vuelve a fallar, la campana avisa otra vez.
    await this.prisma.kitchen_print_tasks.updateMany({
      where: { status: 'queued', print_job_ids: { has: id } },
      data: { alerted_at: null, queued_at: new Date() },
    });
    await this.wake([printer.agent_id]);
    return this.publish(id);
  }

  /**
   * Un reintento imprime lo mismo que se guardó, salvo que la impresora elegida
   * sea más angosta (se cortaría) o que los enlaces de las imágenes ya vencieran
   * (saldría sin logo). Si no se puede volver a armar, o la hoja nueva ya no
   * trae las mismas líneas (platos entregados o cancelados entre medias), sale lo
   * guardado: la persona pidió imprimir eso. Si es más ancho, la app lo reduce.
   */
  private async rebuildIfNeeded(
    job: Awaited<ReturnType<PrintJobsService['ownJob']>>,
    paperWidthMm: number,
  ) {
    const saved = job.content_meta as {
      width_mm?: number;
      items_key?: string;
      notices?: PrintNotice[];
      local?: boolean;
      page?: SheetPage;
    } | null;
    const sheetPrinter = isSheetPaper(paperWidthMm);
    if (sheetPrinter !== (paperOf(job.content_meta) === 'sheet')) {
      // La hoja de prueba sirve en cualquiera; lo demás, solo en su papel.
      if (job.format_type === null && !saved?.local) return testSheet(paperWidthMm);
      throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_PAPER_MISMATCH_001);
    }
    if (saved?.local) return {};
    const builtFor = saved?.width_mm ?? 0;
    const isStale = Date.now() - job.created_at.getTime() > JOB_IMAGES_FRESH_MS;
    // Una hoja no se arma al ancho de la impresora: la app la acomoda en su papel.
    if ((sheetPrinter || builtFor <= paperWidthMm) && !isStale) return {};
    if (job.format_type === null) return testSheet(paperWidthMm);
    try {
      const { content_html, content_meta } = await this.build(
        job.format_type as DirectPrintFormat,
        job.document_id,
        paperWidthMm,
        saved?.notices,
      );
      const same =
        content_meta.items_key === saved?.items_key && !!content_meta.page === !!saved?.page;
      return same ? { content_html, content_meta } : {};
    } catch (error) {
      this.logger.warn(
        `Trabajo ${job.id}: no se pudo volver a armar, sale el guardado: ${error instanceof Error ? error.message : error}`,
      );
      return {};
    }
  }

  /** «Descartar»: no se imprime. */
  async cancel(id: number): Promise<PrintJobView> {
    await this.ownJob(id);
    await this.decide(id, { status: 'cancelled', claim_id: null, content_html: null });
    return this.publish(id);
  }

  /**
   * «Imprimir desde el navegador»: primero se saca de la cola y después se entrega
   * la hoja. Si la app ya la reclamó, no: saldría dos veces. La hoja se conserva un
   * día por si la respuesta se pierde: solo se repite a quien la pidió (`requestId`).
   */
  async takeForBrowser(id: number, requestId: string): Promise<{ html: string; copies: number }> {
    const { content_html, copies, status, claim_id } = await this.ownJob(id);
    if (content_html === null) {
      throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_JOB_STATE_001);
    }
    if (status !== 'cancelled' || claim_id !== requestId) {
      await this.decide(id, { status: 'cancelled', claim_id: requestId });
      await this.publish(id);
    }
    return { html: content_html, copies };
  }

  /** «Sí salió»: respuesta a un trabajo por verificar. */
  async confirmPrinted(id: number): Promise<PrintJobView> {
    await this.ownJob(id);
    await this.decide(
      id,
      {
        status: 'printed',
        printed_at: new Date(),
        content_html: null,
        error_code: null,
        error_message: null,
      },
      ['needs_review'],
    );
    return this.publish(id);
  }

  /** El trabajo, si es de esta tienda y la persona puede manejar ese documento. */
  private async ownJob(id: number) {
    const job = await this.prisma.print_jobs.findFirst({
      where: { id },
      select: OWN_JOB,
    });
    if (!job) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_JOB_NOT_FOUND_001);
    assertCanPrint(job.format_type);
    return job;
  }

  /** Cambia el trabajo solo si nadie lo movió antes (la app o otra pantalla). */
  private async decide(
    id: number,
    data: Prisma.print_jobsUncheckedUpdateManyInput,
    from: readonly (typeof OPEN_FOR_DECISION)[number][] = OPEN_FOR_DECISION,
  ): Promise<void> {
    const { count } = await this.prisma.print_jobs.updateMany({
      where: { id, status: { in: [...from] } },
      data,
    });
    if (count === 0) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_JOB_STATE_001);
  }

  private async usablePrinter(id: number) {
    const printer = await this.prisma.print_printers.findFirst({
      where: { id },
      select: {
        id: true,
        agent_id: true,
        paper_width_mm: true,
        is_active: true,
        agent: { select: { revoked_at: true } },
      },
    });
    if (!printer) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_PRINTER_NOT_FOUND_001);
    if (!printer.is_active || printer.agent.revoked_at !== null) {
      throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_PRINTER_UNUSABLE_001);
    }
    return printer;
  }

  // -------------------------------------------------------------- vencimientos

  /**
   * Pone al día los trabajos de la tienda cuya hora pasó:
   *  - reservado y nunca empezó: la app no lo recibió, vuelve a la cola;
   *  - empezó y no confirmó: pudo salir o no, así que pregunta. Nunca reimprime;
   *  - pendiente de hace más de 30 min: pregunta antes de salir por sorpresa.
   */
  async settleOverdue(now = new Date()): Promise<void> {
    const overdue = await this.prisma.print_jobs.findMany({
      where: {
        OR: [
          { status: 'sent', lease_expires_at: { lte: now } },
          { status: 'pending', expires_at: { lte: now } },
        ],
      },
      orderBy: { id: 'asc' },
      take: 200,
      select: { id: true, status: true, agent_id: true, claim_id: true, printing_started_at: true },
    });
    for (const job of overdue) {
      const unconfirmed = job.status === 'sent' && job.printing_started_at !== null;
      const requeue = job.status === 'sent' && !unconfirmed;
      const { count } = await this.prisma.print_jobs.updateMany({
        // Repite la condición: la app pudo empezar o confirmar entre medias.
        where: {
          id: job.id,
          status: job.status,
          claim_id: job.claim_id,
          printing_started_at: job.printing_started_at,
          ...(job.status === 'sent'
            ? { lease_expires_at: { lte: now } }
            : { expires_at: { lte: now } }),
        },
        data: requeue
          ? { status: 'pending', claim_id: null, lease_expires_at: null }
          : {
              status: 'needs_review',
              error_code: unconfirmed ? PRINT_JOB_REASONS.UNCONFIRMED : PRINT_JOB_REASONS.STALE,
              error_message: unconfirmed
                ? 'No sabemos si alcanzó a salir. Mira la impresora antes de reintentar.'
                : 'Pasaron más de 30 minutos sin poder imprimir.',
            },
      });
      if (count === 0) continue;
      if (requeue) await this.wake([job.agent_id]);
      else await this.publish(job.id);
    }
    await this.moveToBackup(now);
  }

  /**
   * Respaldo: pasa a ese equipo lo que el principal no pudo sacar. Solo lo que es
   * seguro que no salió: lo que nadie empezó a imprimir (`pending`: el equipo está
   * apagado o sin impresora) y lo que su equipo contestó que falló. Lo que quedó «por
   * verificar» no se toca: pudo salir. Un navegador abierto que no la pide tampoco la va
   * a sacar: quien tiene la sesión no puede verla. Una hoja se mueve una sola vez, y nunca al
   * equipo que ya saca su copia.
   */
  private async moveToBackup(now: Date): Promise<void> {
    const general = await this.routes.generalAgents();
    const backup = general.find((agent) => agent.is_backup);
    if (!backup) return;
    const stuck = await this.prisma.print_jobs.findMany({
      where: {
        status: { in: ['pending', 'failed'] },
        agent_id: { not: backup.id },
        format_type: { not: null },
        expires_at: { gt: now },
      },
      orderBy: { id: 'asc' },
      take: 50,
      select: { ...OWN_JOB, agent_id: true, dedupe_key: true, updated_at: true, printer: { select: PLACE_VIEW } },
    });
    for (const job of stuck) {
      if (job.content_html === null) continue;
      const ignored =
        job.printer.agent.kind === BROWSER_AGENT &&
        now.getTime() - job.updated_at.getTime() > AGENT_OFFLINE_AFTER_MS;
      if (job.status === 'pending' && isPlaceReady(job.printer, now.getTime()) && !ignored) continue;
      const place = backupPlace(general, paperOf(job.content_meta));
      if (!place || !isPlaceReady(place, now.getTime())) continue;
      const key = sheetKey(job.dedupe_key);
      const there: Array<{ dedupe_key: string }> = await this.prisma.print_jobs.findMany({
        where: {
          agent_id: backup.id,
          dedupe_key: { startsWith: key },
          status: { not: 'cancelled' },
        },
        select: { dedupe_key: true },
      });
      if (there.some((other) => sheetKey(other.dedupe_key) === key)) continue;
      const rebuilt = await this.rebuildIfNeeded(job, place.paper_width_mm);
      const { count } = await this.prisma.print_jobs.updateMany({
        // Repite lo leído: su equipo pudo volver y tomarla, o alguien ya decidió.
        where: { id: job.id, status: job.status, agent_id: job.agent_id, printer_id: job.printer_id },
        data: {
          ...rebuilt,
          status: 'pending',
          printer_id: place.id,
          agent_id: backup.id,
          claim_id: null,
          lease_expires_at: null,
          printing_started_at: null,
          error_code: null,
          error_message: null,
        },
      });
      if (count === 0) continue;
      await this.wake([backup.id]);
      await this.publish(job.id);
    }
  }

  /** Su equipo o impresora dejó de servir: lo que esperaba queda como falla visible. */
  async failWaiting(
    where: { agent_id: number } | { printer_id: number },
    error_code: string,
    error_message: string,
  ): Promise<void> {
    const waiting = await this.prisma.print_jobs.findMany({
      where: {
        ...where,
        OR: [{ status: 'pending' }, { status: 'sent', printing_started_at: null }],
      },
      select: { id: true },
    });
    for (const { id } of waiting) {
      const { count } = await this.prisma.print_jobs.updateMany({
        where: { id, status: { in: ['pending', 'sent'] }, printing_started_at: null },
        data: { status: 'failed', claim_id: null, error_code, error_message },
      });
      if (count === 1) await this.publish(id);
    }
  }

  // -------------------------------------------------------------------- avisos

  /** Lee el trabajo y avisa el cambio a las pantallas abiertas de la tienda. */
  async publish(id: number): Promise<PrintJobView> {
    const job = await this.prisma.print_jobs.findFirst({ where: { id }, select: JOB_VIEW });
    if (!job) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_JOB_NOT_FOUND_001);
    this.hub.notifyPanel(this.requireStoreId(), { type: 'print_job.updated', data: job });
    return job;
  }

  private requireStoreId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }
}

/** Papel con el que se armó un trabajo: solo una hoja guarda su página. */
const paperOf = (contentMeta: Prisma.JsonValue): PaperKind =>
  (contentMeta as { page?: SheetPage } | null)?.page ? 'sheet' : 'roll';

/** Documentos que pueden salir directo. De más no estorba: el servidor decide al enviar. */
function directFormats(
  ruled: RouteFormat[],
  general: Awaited<ReturnType<PrintRoutesService['generalAgents']>>,
): RouteFormat[] {
  const papers = new Set(
    general.flatMap((agent) => agent.printers.map((p) => paperKindOf(p.paper_width_mm))),
  );
  const covered = ROUTE_FORMATS.filter((format) => {
    if (isCertificate(format)) return papers.has('sheet');
    const eitherPaper = (TEMPLATE_PAPER_FORMATS as readonly string[]).includes(format);
    return papers.has('roll') || (eitherPaper && papers.has('sheet'));
  });
  const formats = new Set<RouteFormat>([...ruled, ...covered]);
  if (formats.has(LOCAL_DOCUMENT_FORMAT)) SHEET_ROUTE_FORMATS.forEach((f) => formats.add(f));
  return [...formats];
}

const sheetMeta = (page: SheetPage) => ({
  width_mm: page.width_mm,
  is_roll: false,
  page: { ...page },
});

const TEST_PAGE: SheetPage = {
  width_mm: 215.9,
  height_mm: 279.4,
  margins: { top: 15, right: 15, bottom: 15, left: 15 },
};

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function testSheet(widthMm: number, label?: string) {
  const what = label ? `<p><b>${escapeHtml(label)}</b></p>` : '';
  if (isSheetPaper(widthMm)) {
    const content_html = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Hoja de prueba</title><style>
@page{size:${TEST_PAGE.width_mm}mm ${TEST_PAGE.height_mm}mm;margin:${TEST_PAGE.margins.top}mm}
body{margin:0;font:14px Arial,sans-serif;color:#000}
h1{font-size:24px;margin:0 0 4mm}p{margin:0 0 3mm}.marco{border:1px solid #000;padding:8mm}
</style></head><body><div class="marco"><h1>Vendix Print</h1>${what}<p>La impresora de hojas funciona.</p><p>áéíóú ÁÉÍÓÚ ñ Ñ ü ¿? ¡! $ 12.500</p><p>El recuadro debe verse completo por los cuatro lados.</p></div></body></html>`;
    return { content_html, content_meta: sheetMeta(TEST_PAGE) };
  }
  const content_html = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Hoja de prueba</title><style>
@page{size:${widthMm}mm auto;margin:0}
body{margin:0 auto;padding:2mm 4mm;width:${widthMm - 8}mm;box-sizing:border-box;font:12px Arial,sans-serif;color:#000;text-align:center}
h1{font-size:16px;margin:0 0 2mm}p{margin:0 0 2mm}
</style></head><body><h1>Vendix Print</h1>${what}<p>La impresora funciona.</p><p>áéíóú ÁÉÍÓÚ ñ Ñ ü ¿? ¡! $ 12.500</p><p>Papel de ${widthMm} mm</p></body></html>`;
  return { content_html, content_meta: { width_mm: widthMm, is_roll: true } };
}
