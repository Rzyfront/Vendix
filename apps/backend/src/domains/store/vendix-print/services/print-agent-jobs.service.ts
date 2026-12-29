import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  CLAIM_LEASE_MS,
  CLAIM_MAX_JOBS,
  PRINT_JOB_REASONS,
  PRINTING_LEASE_MS,
  SHEET_PRINTING_LEASE_MS,
} from '../vendix-print.constants';
import { PrintJobResultDto } from '../dto/print-agent.dto';
import { isSheetPaper } from '../utils/print-paper.util';
import { PrintJobsService } from './print-jobs.service';

/**
 * Entrega de trabajos a la app, en tres pasos: reclamar → empezar → resultado.
 *
 * «Empezar» es lo que permite no repetir ni perder: antes de ese aviso el
 * trabajo no pudo salir y puede volver a la cola solo; después, si se corta,
 * nadie sabe si salió y decide una persona.
 *
 * Todas las consultas llevan `agent_id`: además de la tienda (que la pone
 * `StorePrismaService`), un equipo solo toca los trabajos de sus impresoras.
 */
@Injectable()
export class PrintAgentJobsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly jobs: PrintJobsService,
  ) {}

  /** `where`: un equipo con navegador solo recibe lo que esa persona puede imprimir. */
  async claim(agentId: number, limit = 5, where: Prisma.print_jobsWhereInput = {}) {
    await this.jobs.settleOverdue();
    const now = new Date();
    const candidates = await this.prisma.print_jobs.findMany({
      where: { AND: [where], agent_id: agentId, status: 'pending', expires_at: { gt: now } },
      orderBy: { id: 'asc' },
      take: Math.min(limit, CLAIM_MAX_JOBS),
      select: {
        id: true,
        title: true,
        format_type: true,
        copies: true,
        printer_id: true,
        content_html: true,
        content_meta: true,
        created_at: true,
        printer: { select: { printer_key: true, paper_width_mm: true, dpi: true } },
      },
    });

    const claimed: unknown[] = [];
    for (const { content_html, content_meta, printer, ...job } of candidates) {
      const claim_id = randomUUID();
      const lease_expires_at = new Date(Date.now() + CLAIM_LEASE_MS);
      const { count } = await this.prisma.print_jobs.updateMany({
        // `printer_id`: alguien pudo pasarlo a otra impresora entre medias.
        where: { id: job.id, agent_id: agentId, printer_id: job.printer_id, status: 'pending' },
        data: { status: 'sent', claim_id, lease_expires_at, attempts: { increment: 1 } },
      });
      if (count === 0) continue;
      const {
        items_key: _,
        notices: __,
        local: ___,
        page,
        ...layout
      } = (content_meta ?? {}) as Record<string, unknown>;
      claimed.push({
        ...job,
        claim_id,
        lease_expires_at,
        printer_key: printer.printer_key,
        paper_width_mm: printer.paper_width_mm,
        dpi: printer.dpi,
        html: content_html,
        layout,
        // Hojas: tamaño y márgenes de la plantilla. En un rollo no hay página.
        page: page ?? null,
      });
    }
    return claimed;
  }

  /**
   * La app avisa justo antes de mandar el papel. Solo imprime si `can_print`:
   * con la reserva vencida o el trabajo movido a otra impresora, no.
   */
  async start(agentId: number, id: number, claimId: string): Promise<{ can_print: boolean }> {
    const job = await this.prisma.print_jobs.findFirst({
      where: { id, agent_id: agentId },
      select: { printer: { select: { paper_width_mm: true } } },
    });
    const lease =
      job && isSheetPaper(job.printer.paper_width_mm) ? SHEET_PRINTING_LEASE_MS : PRINTING_LEASE_MS;
    const now = new Date();
    const { count } = await this.prisma.print_jobs.updateMany({
      where: {
        id,
        agent_id: agentId,
        claim_id: claimId,
        status: 'sent',
        lease_expires_at: { gt: now },
      },
      data: {
        printing_started_at: now,
        lease_expires_at: new Date(now.getTime() + lease),
      },
    });
    return { can_print: count === 1 };
  }

  /**
   * Resultado de una entrega. Se acepta aunque llegue tarde (sin internet, la
   * reserva venció y quedó «por verificar»): la app sabe lo que hizo. Si una
   * persona ya decidió otra cosa, `accepted: false` y la app lo olvida.
   */
  async result(agentId: number, id: number, dto: PrintJobResultDto) {
    const mine = { id, agent_id: agentId, claim_id: dto.claim_id };
    const { count } = await this.prisma.print_jobs.updateMany({
      where: { ...mine, status: { in: ['sent', 'needs_review'] } },
      data:
        dto.result === 'printed'
          ? {
              status: 'printed',
              printed_at: new Date(),
              content_html: null,
              error_code: null,
              error_message: null,
            }
          : dto.result === 'failed'
            ? {
                status: 'failed',
                error_code: dto.error_code ?? PRINT_JOB_REASONS.PRINTER_ERROR,
                error_message: dto.error_message ?? 'La impresora no pudo imprimir.',
              }
            : {
                status: 'needs_review',
                error_code: PRINT_JOB_REASONS.UNCONFIRMED,
                error_message:
                  dto.error_message ??
                  'No sabemos si alcanzó a salir. Mira la impresora antes de reintentar.',
              },
    });
    if (count === 1) {
      // Seguro que no salió: si hay respaldo, la toma antes de avisar que falló.
      if (dto.result === 'failed') await this.jobs.settleOverdue();
      await this.jobs.publish(id);
      return { accepted: true, status: dto.result === 'unknown' ? 'needs_review' : dto.result };
    }
    const job = await this.prisma.print_jobs.findFirst({
      where: { id, agent_id: agentId },
      select: { status: true, claim_id: true },
    });
    if (!job) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_JOB_NOT_FOUND_001);
    // Reenvío de un resultado que ya entró.
    const accepted = job.claim_id === dto.claim_id && job.status === dto.result;
    return { accepted, status: job.status };
  }
}
