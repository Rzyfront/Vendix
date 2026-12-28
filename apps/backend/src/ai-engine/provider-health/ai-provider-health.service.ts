import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { createHash } from 'crypto';
import type Redis from 'ioredis';
import {
  PlatformAlertService,
  type PlatformAlertEvent,
} from '../../common/platform-alerts';
import {
  PROVIDER_OUTAGE_KEY,
  PROVIDER_OUTAGE_TTL_SECONDS,
} from '../../common/queue/provider-hold';
import { REDIS_CLIENT } from '../../common/redis/redis.module';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { resolveConfigApiKey } from '../ai-config-security';
import { AIEngineService } from '../ai-engine.service';
import { EmbeddingQueueHoldService } from '../queue/embedding-queue-hold.service';
import {
  BALANCE_PROBLEMS,
  LINK_PROBLEMS,
  evaluateBalance,
  evaluateLink,
  type BalanceProblem,
  type LinkProblem,
  type ProviderProblem,
} from './ai-provider-health.policy';
import {
  OPENROUTER_HOST,
  probeOpenRouterKey,
  type ProviderProbe,
} from './ai-provider-probe';
import {
  AiProviderSignalsService,
  isRefusalOver,
  type ProviderSignals,
} from './ai-provider-signals.service';

const STATE_KEY = 'ai:provider-health:state';
const LOCK_KEY = 'ai:provider-health:lock';
const CONFIG_REFRESH_MS = 60_000;
/** One free check of the key every 5 minutes, or right after a refusal. */
export const PROBE_EVERY_MS = 5 * 60_000;

export interface ProviderHealthState {
  label: string;
  /** The default connection: without it no AI works. */
  main: boolean;
  /** Fingerprint of the keys in use: a new key starts with a clean slate. */
  keys: string;
  probe: ProviderProbe;
  probe_at: number;
  unreachable_streak: number;
  /** Last balance the provider reported, kept while it does not answer. */
  last_balance: number | null;
  link: LinkProblem | null;
  balance: BalanceProblem | null;
}

interface Connection {
  host: string;
  label: string;
  main: boolean;
  keys: string[];
  configIds: number[];
  /** Key of each configuration, to share what one proves with the others. */
  keyOf: Map<number, string>;
}

/**
 * QUI-1478: watches the connection with each AI provider.
 *
 * Every minute (worker only, like every `@Cron`) it reads what real traffic
 * reported and, every 5 minutes, asks OpenRouter about the key without running
 * a model. It opens ONE platform alert per problem, closes it when the problem
 * ends, and holds or resumes the indexing queue.
 */
@Injectable()
export class AiProviderHealthService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(AiProviderHealthService.name);
  private refreshTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly engine: AIEngineService,
    private readonly signals: AiProviderSignalsService,
    private readonly hold: EmbeddingQueueHoldService,
    private readonly alerts: PlatformAlertService,
  ) {}

  onApplicationBootstrap(): void {
    // Own timer, NOT `@Interval`: the API process unmounts scheduled jobs and
    // must also notice a key changed from another instance.
    this.refreshTimer = setInterval(
      () => void this.refreshEngine(),
      CONFIG_REFRESH_MS,
    );
    this.refreshTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'ai-provider-health' })
  async tick(): Promise<void> {
    try {
      const won = await this.redis.set(LOCK_KEY, '1', 'EX', 50, 'NX');
      if (won !== 'OK') return;
      await this.refreshEngine();
      await this.check(Date.now());
    } catch (error) {
      this.logger.error(
        `AI provider check failed: ${(error as Error)?.message}`,
      );
    }
  }

  async check(now: number): Promise<void> {
    const connections = await this.loadConnections();
    const states = await this.readStates();
    for (const connection of connections) {
      const previous = states.get(connection.host) ?? null;
      const state = await this.evaluate(connection, previous, now);
      states.set(connection.host, state);
      try {
        await this.announce(connection.host, state, previous);
        await this.redis.hset(
          STATE_KEY,
          connection.host,
          JSON.stringify(state),
        );
      } catch (error) {
        // State not saved on purpose: the next check announces it again.
        this.logger.error(
          `Alert of ${state.label} not sent: ${(error as Error)?.message}`,
        );
      }
    }
    const inUse = new Set(connections.map((c) => c.host));
    for (const [host, state] of states) {
      if (inUse.has(host)) continue;
      // Nobody uses this provider any more: its problems end with it.
      await this.announce(host, { ...state, link: null, balance: null }, state);
      await this.redis.hdel(STATE_KEY, host);
      states.delete(host);
    }
    await this.markOutage(states);
    await this.controlQueue(connections, states, now);
  }

  /** While the main provider is down, other AI failures join its alert. */
  private async markOutage(
    states: Map<string, ProviderHealthState>,
  ): Promise<void> {
    // Without alerts there is nothing to join: the other failures speak alone.
    if (!this.alerts.settings.enabled) return;
    for (const [host, state] of states) {
      const problem = state.link === 'rejected' ? state.link : state.balance;
      if (!state.main || (problem !== 'rejected' && problem !== 'no_balance'))
        continue;
      await this.redis.set(
        PROVIDER_OUTAGE_KEY,
        groupKeyOf(host, problem),
        'EX',
        PROVIDER_OUTAGE_TTL_SECONDS,
      );
      return;
    }
    await this.redis.del(PROVIDER_OUTAGE_KEY);
  }

  /** What Super Admin shows. No keys, no fingerprints. */
  async snapshot() {
    const [states, held, waiting] = await Promise.all([
      this.readStates(),
      this.hold.current(),
      this.hold.waiting(),
    ]);
    return {
      connections: [...states.values()].map((state) => ({
        label: state.label,
        checked_at: new Date(state.probe_at).toISOString(),
        ok: state.link === null && state.balance === null,
        can_check: state.probe.kind !== 'unsupported',
        expires_at:
          state.probe.kind === 'ok' && state.probe.expires_at !== null
            ? new Date(state.probe.expires_at).toISOString()
            : null,
        balance_usd: state.probe.kind === 'ok' ? state.probe.balance : null,
        days_left: state.probe.kind === 'ok' ? state.probe.days_left : null,
        problems: [state.link, state.balance]
          .filter((problem): problem is ProviderProblem => problem !== null)
          .map((problem) => problemText(problem, state).title),
      })),
      queue: {
        on_hold: held !== null,
        since: held ? new Date(held.since).toISOString() : null,
        waiting,
      },
    };
  }

  private async refreshEngine(): Promise<void> {
    try {
      if (await this.engine.refreshConfigurationsIfChanged())
        this.logger.log('AI configurations reloaded: they changed');
    } catch (error) {
      this.logger.warn(
        `AI configurations not refreshed: ${(error as Error)?.message}`,
      );
    }
  }

  private async evaluate(
    connection: Connection,
    previous: ProviderHealthState | null,
    now: number,
  ): Promise<ProviderHealthState> {
    const keys = createHash('sha256')
      .update(JSON.stringify([...connection.keys].sort()))
      .digest('hex');
    // Refusals of the old key say nothing about the new one.
    const newKey = previous !== null && previous.keys !== keys;
    if (newKey) await this.signals.forgetRefusals(connection.configIds);

    let signals = await this.readSignals(connection, now);
    const lastRefusal = Math.max(0, ...signals.map((s) => s.refusal?.at ?? 0));
    let probe = previous?.probe;
    let probeAt = previous?.probe_at ?? 0;
    let streak = previous?.unreachable_streak ?? 0;
    if (
      !probe ||
      newKey ||
      now - probeAt >= PROBE_EVERY_MS ||
      lastRefusal > probeAt
    ) {
      probe = await this.probe(connection);
      probeAt = now;
      streak = probe.kind === 'unreachable' ? streak + 1 : 0;
      // Refused by the check before and accepted now, with the same key.
      if (previous?.probe.kind === 'rejected' && probe.kind === 'ok') {
        await this.signals.forgetRefusals(connection.configIds);
        signals = signals.map((s) => ({ ...s, refusal: null }));
      }
    }
    // A balance only goes up when someone tops it up or the cap renews: what
    // was refused for lack of it no longer counts.
    const lastBalance = previous?.last_balance ?? null;
    const balance = probe.kind === 'ok' ? probe.balance : null;
    if (
      !newKey &&
      balance !== null &&
      balance > 0 &&
      lastBalance !== null &&
      balance > lastBalance
    )
      signals = await this.forgetWhere(
        connection,
        signals,
        ({ refusal }) => refusal?.code === 'credits_exhausted',
      );
    const evidence = {
      now,
      probe,
      unreachable_streak: streak,
      signals,
      previous_link: previous?.link ?? null,
      previous_balance: previous?.balance ?? null,
    };
    return {
      label: connection.label,
      main: connection.main,
      keys,
      probe,
      probe_at: probeAt,
      unreachable_streak: streak,
      last_balance: balance ?? (newKey ? null : lastBalance),
      link: evaluateLink(evidence),
      balance: evaluateBalance(evidence),
    };
  }

  /**
   * What traffic says of each configuration. The key and the balance belong to
   * the key: once any configuration with the same key works again, the refusals
   * of the others are over too, even if nobody uses those again. They are
   * forgotten so that a later stray refusal does not continue an old streak.
   */
  private async readSignals(
    connection: Connection,
    now: number,
  ): Promise<ProviderSignals[]> {
    const { configIds, keyOf } = connection;
    const own = await Promise.all(configIds.map((id) => this.signals.read(id)));
    const provenAt = new Map<string, number>();
    own.forEach(({ success_at }, i) => {
      const key = keyOf.get(configIds[i])!;
      if (success_at !== null)
        provenAt.set(key, Math.max(success_at, provenAt.get(key) ?? 0));
    });
    const shared = own.map((signal, i) => ({
      ...signal,
      success_at: provenAt.get(keyOf.get(configIds[i])!) ?? null,
    }));
    return this.forgetWhere(
      connection,
      shared,
      ({ refusal, success_at }) =>
        refusal !== null && isRefusalOver(refusal, success_at, now),
    );
  }

  private async forgetWhere(
    connection: Connection,
    signals: ProviderSignals[],
    isOver: (signal: ProviderSignals) => boolean,
  ): Promise<ProviderSignals[]> {
    await this.signals.forgetRefusals(
      connection.configIds.filter((_, i) => isOver(signals[i])),
    );
    return signals.map((s) => (isOver(s) ? { ...s, refusal: null } : s));
  }

  /** The worst answer when one provider is configured with several keys. */
  private async probe(connection: Connection): Promise<ProviderProbe> {
    if (connection.host !== OPENROUTER_HOST) return { kind: 'unsupported' };
    const probes: ProviderProbe[] = [];
    for (const key of connection.keys)
      probes.push(await probeOpenRouterKey(key));
    return mergeProbes(probes);
  }

  /** Opens and closes alerts. A failure here leaves the state for the next check. */
  private async announce(
    host: string,
    state: ProviderHealthState,
    previous: ProviderHealthState | null,
  ): Promise<void> {
    if (!this.alerts.settings.enabled) return;
    await this.transition(
      host,
      state,
      LINK_PROBLEMS,
      state.link,
      previous?.link,
    );
    await this.transition(
      host,
      state,
      BALANCE_PROBLEMS,
      state.balance,
      previous?.balance,
    );
  }

  private async transition(
    host: string,
    state: ProviderHealthState,
    family: readonly ProviderProblem[],
    next: ProviderProblem | null,
    /** `undefined`: nothing remembered, so every alert of the family is checked. */
    previous: ProviderProblem | null | undefined,
  ): Promise<void> {
    if (previous === next) return;
    if (next) await this.alerts.recordNow(this.alertOf(host, state, next));
    const toClose =
      previous === undefined
        ? family.filter((problem) => problem !== next)
        : previous
          ? [previous]
          : [];
    for (const problem of toClose) {
      const replaced =
        next !== null && family.indexOf(next) < family.indexOf(problem);
      await this.alerts.resolveGroup(
        groupKeyOf(host, problem),
        replaced ? 'superseded' : 'recovered',
      );
    }
  }

  private alertOf(
    host: string,
    state: ProviderHealthState,
    problem: ProviderProblem,
  ): PlatformAlertEvent {
    const { title, message } = problemText(problem, state);
    return {
      source: 'ai_provider',
      process: `Conexión de IA con ${state.label}`,
      errorType: `ai_provider_${problem}`,
      severity: problem.endsWith('_7d') ? 'warning' : 'critical',
      title,
      message,
      details: { Proveedor: state.label },
      context: {
        module: 'Motor de IA',
        action: 'usar la inteligencia artificial',
        origin: 'cron:ai-provider-health',
      },
      groupKey: groupKeyOf(host, problem),
      alreadyCounted: true,
    };
  }

  /**
   * Holds the indexing queue while its provider refuses. When only traffic
   * says so (the check cannot confirm it), one job is let through every 5
   * minutes: if it is refused again, the queue goes back on hold.
   */
  private async controlQueue(
    connections: Connection[],
    states: Map<string, ProviderHealthState>,
    now: number,
  ): Promise<void> {
    const configId = await this.embeddingConfigId();
    const host = connections.find(
      (c) => configId !== null && c.configIds.includes(configId),
    )?.host;
    const state = host ? states.get(host) : undefined;
    const refuses =
      state?.link === 'rejected'
        ? 'credentials_rejected'
        : state?.balance === 'no_balance'
          ? 'credits_exhausted'
          : null;
    if (!refuses || !state) return this.hold.release();

    const confirmed =
      state.probe.kind === 'rejected' ||
      (state.probe.kind === 'ok' &&
        ((state.probe.expires_at !== null && state.probe.expires_at <= now) ||
          (state.probe.balance !== null && state.probe.balance <= 0)));
    if (confirmed) return this.hold.hold(refuses, now);
    const held = await this.hold.current();
    if (held && now - held.at >= PROBE_EVERY_MS) await this.hold.release();
  }

  private async embeddingConfigId(): Promise<number | null> {
    const key =
      this.config.get<string>('EMBEDDING_APP_KEY')?.trim() ||
      'product_embeddings';
    const app = await this.prisma.ai_engine_applications.findUnique({
      where: { key },
      select: { config_id: true },
    });
    if (app?.config_id) return app.config_id;
    const fallback = await this.prisma.ai_engine_configs.findFirst({
      where: { is_active: true, is_default: true },
      select: { id: true },
    });
    return fallback?.id ?? null;
  }

  private async loadConnections(): Promise<Connection[]> {
    const configs = await this.prisma.ai_engine_configs.findMany({
      where: { is_active: true },
      orderBy: { id: 'asc' },
    });
    const byHost = new Map<string, Connection>();
    for (const row of configs) {
      const key = resolveConfigApiKey(
        row,
        (name) => process.env[name] || this.config.get<string>(name),
      );
      if (!key) continue;
      const host = hostOf(row);
      const connection = byHost.get(host) ?? {
        host,
        label: host === OPENROUTER_HOST ? 'OpenRouter' : row.provider,
        main: false,
        keys: [],
        configIds: [],
        keyOf: new Map<number, string>(),
      };
      if (!connection.keys.includes(key)) connection.keys.push(key);
      connection.configIds.push(row.id);
      connection.keyOf.set(row.id, key);
      connection.main ||= row.is_default;
      byHost.set(host, connection);
    }
    const connections = [...byHost.values()];
    if (connections.length === 1) connections[0].main = true;
    return connections;
  }

  private async readStates(): Promise<Map<string, ProviderHealthState>> {
    const raw = await this.redis.hgetall(STATE_KEY);
    return new Map(
      Object.entries(raw ?? {}).map(([host, state]) => [
        host,
        JSON.parse(state) as ProviderHealthState,
      ]),
    );
  }
}

function hostOf(row: { provider: string; base_url: string | null }): string {
  try {
    if (row.base_url) return new URL(row.base_url).hostname.toLowerCase();
  } catch {
    // An invalid URL is still a connection: it is grouped by its name.
  }
  return row.provider.toLowerCase().includes('openrouter')
    ? OPENROUTER_HOST
    : row.provider.trim().toLowerCase();
}

export function mergeProbes(probes: ProviderProbe[]): ProviderProbe {
  const bad =
    probes.find((p) => p.kind === 'rejected') ??
    probes.find((p) => p.kind === 'unreachable');
  if (bad) return bad;
  const ok = probes.filter(
    (p): p is Extract<ProviderProbe, { kind: 'ok' }> => p.kind === 'ok',
  );
  if (ok.length === 0) return { kind: 'unsupported' };
  const lowest = (values: Array<number | null>): number | null => {
    const known = values.filter((v): v is number => v !== null);
    return known.length ? Math.min(...known) : null;
  };
  return {
    kind: 'ok',
    expires_at: lowest(ok.map((p) => p.expires_at)),
    balance: lowest(ok.map((p) => p.balance)),
    days_left: lowest(ok.map((p) => p.days_left)),
  };
}

function groupKeyOf(host: string, problem: ProviderProblem): string {
  return ['ai_provider', host, problem].join('|');
}

function problemText(
  problem: ProviderProblem,
  state: ProviderHealthState,
): { title: string; message: string } {
  const { label, probe } = state;
  const expires =
    probe.kind === 'ok' && probe.expires_at !== null
      ? new Date(probe.expires_at).toLocaleString('es-CO', {
          timeZone: 'America/Bogota',
          dateStyle: 'long',
          timeStyle: 'short',
        })
      : null;
  const renew =
    'Crea una clave nueva y cámbiala en Superadmin → Motor de IA. No hay que reiniciar nada.';
  const down = state.main
    ? 'La IA de Vendix está caída'
    : `La conexión de IA con ${label} está caída`;
  const affects = state.main
    ? 'Afecta a todas las tiendas: Vex, textos, lectura de documentos y búsqueda inteligente.'
    : `Afecta a las funciones de IA que usan ${label}.`;
  const waits =
    'Lo pendiente de la búsqueda inteligente espera y se completa solo.';
  switch (problem) {
    case 'rejected': {
      const expired =
        probe.kind === 'rejected'
          ? probe.expired
          : probe.kind === 'ok' && probe.expires_at !== null;
      return {
        title: `${down}: ${expired ? 'la clave del proveedor venció' : 'el proveedor rechaza la clave'}`,
        message: `${affects} Qué hacer: ${renew} ${waits}`,
      };
    }
    case 'unreachable':
      return {
        title: `${label} no responde`,
        message:
          'Tres revisiones seguidas sin respuesta. La IA puede fallar hasta que vuelva; no hay que hacer nada en Vendix.',
      };
    case 'expires_1d':
      return {
        title: `La clave de ${label} vence en menos de 1 día`,
        message: `Vence el ${expires ?? 'día de hoy'}. Ese día toda la IA deja de funcionar. ${renew}`,
      };
    case 'expires_7d':
      return {
        title: `La clave de ${label} vence en menos de 7 días`,
        message: `Vence el ${expires ?? 'fin de esta semana'}. ${renew}`,
      };
    case 'no_balance':
      return {
        title: `${down}: el proveedor no tiene saldo`,
        message: `${affects} Qué hacer: recarga la cuenta de ${label} o sube el tope de la clave. ${waits}`,
      };
    case 'low_balance_1d':
      return {
        title: `El saldo de ${label} alcanza para 1 día o menos`,
        message:
          'Al ritmo actual se acaba en un día. Recarga la cuenta del proveedor o sube el tope de la clave.',
      };
    case 'low_balance_7d':
      return {
        title: `El saldo de ${label} alcanza para 7 días o menos`,
        message:
          'Al ritmo actual se acaba esta semana. Recarga la cuenta del proveedor o sube el tope de la clave.',
      };
  }
}
