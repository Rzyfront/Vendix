import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { RequestContextService } from '@common/context/request-context.service';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  AGENT_HEARTBEAT_SECONDS,
  AGENT_OFFLINE_AFTER_MS,
  PAIRING_CODE_TTL_SECONDS,
  PRINT_JOB_REASONS,
} from '../vendix-print.constants';
import {
  formatPairingCode,
  generateAgentToken,
  generatePairingCode,
  hashPairingCode,
  normalizePairingCode,
} from '../utils/print-credentials.util';
import {
  PairPrintAgentDto,
  PrintAgentHeartbeatDto,
  SyncPrintersDto,
} from '../dto/print-agent.dto';
import { UpdatePrintPrinterDto } from '../dto/vendix-print.dto';
import { PrintAgentHubService } from './print-agent-hub.service';
import { PrintJobsService } from './print-jobs.service';
import { PrintRoutesService } from './print-routes.service';
import { paperKindOf, supportsSheets } from '../utils/print-paper.util';

const pairingKey = (code: string) => `vendix-print:pair:${hashPairingCode(code)}`;

const isAgentOnline = (agent: { last_seen_at: Date | null }): boolean =>
  agent.last_seen_at !== null &&
  Date.now() - agent.last_seen_at.getTime() < AGENT_OFFLINE_AFTER_MS;

const PRINTER_VIEW = {
  id: true,
  agent_id: true,
  name: true,
  printer_key: true,
  connection: true,
  paper_width_mm: true,
  dpi: true,
  is_active: true,
  is_available: true,
  status_message: true,
} as const;

/** Equipos vinculados y sus impresoras. */
@Injectable()
export class PrintAgentsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly storeRunner: StoreContextRunner,
    private readonly hub: PrintAgentHubService,
    private readonly jobs: PrintJobsService,
    private readonly routes: PrintRoutesService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /** «Vincular equipo»: código de un solo uso que se escribe en la app. */
  async createPairingCode() {
    const context = RequestContextService.getContext();
    if (!context?.store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const value = JSON.stringify({
      store_id: context.store_id,
      user_id: context.user_id ?? null,
    });
    let code = generatePairingCode();
    // NX: un choque con un código vivo (de cualquier tienda) nunca lo pisa.
    while (
      (await this.redis.set(pairingKey(code), value, 'EX', PAIRING_CODE_TTL_SECONDS, 'NX')) !==
      'OK'
    ) {
      code = generatePairingCode();
    }
    return {
      code: formatPairingCode(code),
      // Duración, no hora: el reloj de quien mira la pantalla puede estar corrido.
      expires_in_seconds: PAIRING_CODE_TTL_SECONDS,
    };
  }

  /**
   * La app canjea el código por su token. La tienda sale SIEMPRE del código,
   * nunca de lo que mande la app. Volver a vincular el mismo PC cambia el token
   * (el anterior deja de servir) y conserva sus impresoras y reglas.
   */
  async pair(dto: PairPrintAgentDto) {
    const code = normalizePairingCode(dto.code);
    const link = code ? await this.consumeCode(code) : null;
    if (!link) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_CODE_INVALID_001);

    return this.storeRunner.runInStoreContext(link.store_id, async () => {
      const { token, token_hash } = generateAgentToken();
      const data = {
        name: dto.name.trim(),
        token_hash,
        app_version: dto.app_version ?? null,
        os_version: dto.os_version ?? null,
        last_seen_at: new Date(),
        revoked_at: null,
        linked_by: link.user_id,
      };
      const where = { store_id: link.store_id, installation_id: dto.installation_id };
      await this.prisma.print_agents.createMany({
        data: [{ ...where, name: data.name }],
        skipDuplicates: true,
      });
      await this.prisma.print_agents.updateMany({ where, data });
      const agent = await this.prisma.print_agents.findFirst({
        where,
        select: { id: true, name: true, store: { select: { name: true } } },
      });
      this.hub.notifyPanel(link.store_id, {
        type: 'print_agent.updated',
        data: { id: agent!.id, linked: true },
      });
      return {
        token,
        agent_id: agent!.id,
        name: agent!.name,
        store_name: agent!.store.name,
        heartbeat_seconds: AGENT_HEARTBEAT_SECONDS,
      };
    });
  }

  private async consumeCode(
    code: string,
  ): Promise<{ store_id: number; user_id: number | null } | null> {
    const key = pairingKey(code);
    // GET + DEL en una transacción: dos canjes simultáneos, un solo ganador.
    const replies = await this.redis.multi().get(key).del(key).exec();
    const raw = replies?.[0]?.[1];
    return typeof raw === 'string' ? JSON.parse(raw) : null;
  }

  async listAgents() {
    const agents = await this.prisma.print_agents.findMany({
      where: { revoked_at: null },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        name: true,
        app_version: true,
        os_version: true,
        last_seen_at: true,
        created_at: true,
        printers: { select: PRINTER_VIEW, orderBy: { id: 'asc' } },
      },
    });
    return agents.map((agent) => ({ ...agent, is_online: isAgentOnline(agent) }));
  }

  async renameAgent(id: number, name: string) {
    const { count } = await this.prisma.print_agents.updateMany({
      where: { id, revoked_at: null },
      data: { name: name.trim() },
    });
    if (count === 0) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_AGENT_NOT_FOUND_001);
    return { id, name: name.trim() };
  }

  /**
   * Desvincula el equipo: su token deja de servir al instante, sus reglas dejan
   * de aplicar (esos documentos vuelven al cuadro del navegador) y lo que tenía
   * en cola queda como falla para que alguien elija otra impresora.
   */
  async revokeAgent(id: number) {
    const { count } = await this.prisma.print_agents.updateMany({
      where: { id, revoked_at: null },
      data: { token_hash: null, revoked_at: new Date() },
    });
    if (count === 0) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_AGENT_NOT_FOUND_001);
    this.hub.notify(id, 'revoked');
    await this.jobs.failWaiting(
      { agent_id: id },
      PRINT_JOB_REASONS.AGENT_REVOKED,
      'El equipo de esta impresora se desvinculó.',
    );
    return { id };
  }

  async updatePrinter(id: number, dto: UpdatePrintPrinterDto) {
    const printer = await this.prisma.print_printers.findFirst({
      where: { id, agent: { revoked_at: null } },
      select: {
        id: true,
        agent_id: true,
        connection: true,
        paper_width_mm: true,
        agent: { select: { app_version: true } },
      },
    });
    if (!printer) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_PRINTER_NOT_FOUND_001);
    const kind = paperKindOf(dto.paper_width_mm ?? printer.paper_width_mm);
    const changesKind = kind !== paperKindOf(printer.paper_width_mm);
    if (changesKind) {
      if (
        kind === 'sheet' &&
        (printer.connection !== 'windows' || !supportsSheets(printer.agent.app_version))
      ) {
        throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_SHEETS_UNSUPPORTED_001);
      }
      if (await this.routes.hasOtherPaper(id, kind)) {
        throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_PAPER_IN_USE_001);
      }
    }
    await this.prisma.print_printers.updateMany({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        ...(dto.paper_width_mm !== undefined && { paper_width_mm: dto.paper_width_mm }),
        ...(dto.dpi !== undefined && { dpi: dto.dpi }),
        ...(dto.is_active !== undefined && { is_active: dto.is_active }),
      },
    });
    if (dto.is_active === false) {
      await this.jobs.failWaiting(
        { printer_id: id },
        PRINT_JOB_REASONS.PRINTER_DISABLED,
        'La impresora se desactivó en Vendix.',
      );
    } else if (changesKind) {
      await this.jobs.failWaiting(
        { printer_id: id },
        PRINT_JOB_REASONS.PAPER_CHANGED,
        'La impresora cambió de papel en Vendix.',
      );
    }
    this.hub.notify(printer.agent_id, 'config');
    return this.prisma.print_printers.findFirst({ where: { id }, select: PRINTER_VIEW });
  }

  // ------------------------------------------------------------ lado de la app

  async heartbeat(agentId: number, dto: PrintAgentHeartbeatDto) {
    await this.prisma.print_agents.updateMany({
      where: { id: agentId },
      data: {
        last_seen_at: new Date(),
        ...(dto.app_version !== undefined && { app_version: dto.app_version }),
        ...(dto.os_version !== undefined && { os_version: dto.os_version }),
      },
    });
    return { heartbeat_seconds: AGENT_HEARTBEAT_SECONDS };
  }

  /** Impresoras del PC, como están en Vendix (nombre y papel los manda la tienda). */
  async agentPrinters(agentId: number) {
    return this.prisma.print_printers.findMany({
      where: { agent_id: agentId },
      select: PRINTER_VIEW,
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Lista completa de impresoras que ve el PC. Las nuevas se agregan; las que
   * ya no aparecen quedan «no disponibles», nunca se borran (tienen reglas).
   */
  async syncPrinters(agentId: number, dto: SyncPrintersDto) {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const reported = [...new Map(dto.printers.map((p) => [p.key, p])).values()];

    await this.prisma.print_printers.createMany({
      data: reported.map((p) => ({
        store_id: storeId,
        agent_id: agentId,
        printer_key: p.key,
        name: p.name.trim(),
        connection: p.connection,
        paper_width_mm: p.paper_width_mm ?? 80,
      })),
      skipDuplicates: true,
    });
    for (const p of reported) {
      await this.prisma.print_printers.updateMany({
        where: { agent_id: agentId, printer_key: p.key },
        data: {
          connection: p.connection,
          is_available: p.is_available ?? true,
          status_message: p.status_message ?? null,
        },
      });
    }
    await this.prisma.print_printers.updateMany({
      where: { agent_id: agentId, printer_key: { notIn: reported.map((p) => p.key) } },
      data: { is_available: false, status_message: 'El equipo ya no ve esta impresora.' },
    });
    this.hub.notifyPanel(storeId, { type: 'print_agent.updated', data: { id: agentId } });
    return this.agentPrinters(agentId);
  }
}
