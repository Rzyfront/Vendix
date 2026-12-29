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
import {
  AI_CONFIG_KEY_INCLUDE,
  resolveConfigApiKey,
} from '../ai-config-security';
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
  /** Provider, plus its configurations when it is used with several keys. */
  label: string;
  /** Those configurations, or `null` when one key serves them all. */
  config_names: string | null;
  config_ids: number[];
  /** The key of the default configuration: without it no AI works. */
  main: boolean;
  /** The key the smart search uses: without it indexing waits. */
  search: boolean;
  /** Fingerprint of the key in use: a new key starts with a clean slate. */
  key: string;
  probe: ProviderProbe;
  probe_at: number;
  unreachable_streak: number;
  /** Last balance the provider reported, kept while it does not answer. */
  last_balance: number | null;
  link: LinkProblem | null;
  balance: BalanceProblem | null;
}

/** One key of one provider: a bad key says nothing about the others. */
interface Connection {
  /** The host; with several keys, the others add one of their configurations. */
  id: string;
  host: string;
  label: string;
  configNames: string | null;
  configIds: number[];
  main: boolean;
  search: boolean;
  apiKey: string;
  key: string;
}

/**
 * QUI-1478: watches the connection with each AI provider, key by key.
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
    const states = await this.readStates();
    const connections = await this.loadConnections(
      new Set([...states.values()].flatMap((s) => s.config_ids ?? [])),
    );
    await this.forgetReplacedKeys(connections, states);
    for (const connection of connections) {
      const { id } = connection;
      const previous = states.get(id) ?? null;
      const state = await this.evaluate(connection, previous, now);
      states.set(id, state);
      try {
        await this.announce(id, state, previous);
        await this.redis.hset(STATE_KEY, id, JSON.stringify(state));
      } catch (error) {
        // State not saved on purpose: the next check announces it again.
        this.logger.error(
          `Alert of ${state.label} not sent: ${(error as Error)?.message}`,
        );
      }
    }
    const inUse = new Set(connections.map((c) => c.id));
    for (const [id, state] of states) {
      if (inUse.has(id)) continue;
      // Nobody uses this key any more: its problems end with it.
      await this.announce(id, { ...state, link: null, balance: null }, state);
      await this.redis.hdel(STATE_KEY, id);
      states.delete(id);
    }
    await this.markOutage(states);
    await this.controlQueue(states, now);
  }

  /** What a configuration did with its old key says nothing about the new one. */
  private async forgetReplacedKeys(
    connections: Connection[],
    states: Map<string, ProviderHealthState>,
  ): Promise<void> {
    const keyBefore = new Map<number, string>();
    for (const { config_ids, key } of states.values())
      for (const id of config_ids ?? []) keyBefore.set(id, key);
    await this.signals.forget(
      connections.flatMap(({ configIds, key }) =>
        configIds.filter((id) => (keyBefore.get(id) ?? key) !== key),
      ),
    );
  }

  /**
   * While the main provider is down, other AI failures join its alert. Only if
   * it is still open: someone may close it, or its ticket, before the provider
   * is back, and then the other failures have to speak alone.
   */
  private async markOutage(
    states: Map<string, ProviderHealthState>,
  ): Promise<void> {
    // Without alerts there is nothing to join: the other failures speak alone.
    if (!this.alerts.settings.enabled) return;
    for (const [id, state] of states) {
      if (!state.main) continue;
      for (const problem of [state.link, state.balance]) {
        if (problem !== 'rejected' && problem !== 'no_balance') continue;
        const groupKey = groupKeyOf(id, problem);
        if (!(await this.alerts.isGroupOpen(groupKey))) continue;
        await this.redis.set(
          PROVIDER_OUTAGE_KEY,
          groupKey,
          'EX',
          PROVIDER_OUTAGE_TTL_SECONDS,
        );
        return;
      }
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
        // It answered and did not say the balance: there is no early warning.
        balance_unknown:
          state.probe.kind === 'ok' && state.probe.balance === null,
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
    const newKey = previous !== null && previous.key !== connection.key;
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
      if (!connection.apiKey) probe = { kind: 'missing_key' };
      else if (connection.host === OPENROUTER_HOST)
        probe = await probeOpenRouterKey(connection.apiKey);
      else probe = { kind: 'unsupported' };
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
      config_names: connection.configNames,
      config_ids: connection.configIds,
      main: connection.main,
      search: connection.search,
      key: connection.key,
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
   * the key: once any configuration with it works again, the refusals of the
   * others are over too, even if nobody uses those again. They are forgotten so
   * that a later stray refusal does not continue an old streak.
   */
  private async readSignals(
    connection: Connection,
    now: number,
  ): Promise<ProviderSignals[]> {
    const own = await Promise.all(
      connection.configIds.map((id) => this.signals.read(id)),
    );
    const provenAt = Math.max(0, ...own.map((s) => s.success_at ?? 0)) || null;
    const shared = own.map((signal) => ({ ...signal, success_at: provenAt }));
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

  /** Opens and closes alerts. A failure here leaves the state for the next check. */
  private async announce(
    id: string,
    state: ProviderHealthState,
    previous: ProviderHealthState | null,
  ): Promise<void> {
    if (!this.alerts.settings.enabled) return;
    await this.transition(id, state, LINK_PROBLEMS, state.link, previous?.link);
    await this.transition(
      id,
      state,
      BALANCE_PROBLEMS,
      state.balance,
      previous?.balance,
    );
  }

  private async transition(
    id: string,
    state: ProviderHealthState,
    family: readonly ProviderProblem[],
    next: ProviderProblem | null,
    /** `undefined`: nothing remembered, so every alert of the family is checked. */
    previous: ProviderProblem | null | undefined,
  ): Promise<void> {
    if (previous === next) return;
    if (next) await this.alerts.recordNow(this.alertOf(id, state, next));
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
        groupKeyOf(id, problem),
        replaced ? 'superseded' : 'recovered',
      );
    }
  }

  private alertOf(
    id: string,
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
      details: {
        Proveedor: state.label,
        ...(state.config_names && { Configuraciones: state.config_names }),
      },
      context: {
        module: 'Motor de IA',
        action: 'usar la inteligencia artificial',
        origin: 'cron:ai-provider-health',
      },
      groupKey: groupKeyOf(id, problem),
      alreadyCounted: true,
    };
  }

  /**
   * Holds the indexing queue while the key it uses is refused. When only traffic
   * says so (the check cannot confirm it), one job is let through every 5
   * minutes: if it is refused again, the queue goes back on hold.
   */
  private async controlQueue(
    states: Map<string, ProviderHealthState>,
    now: number,
  ): Promise<void> {
    const state = [...states.values()].find(({ search }) => search);
    const refuses =
      state?.link === 'rejected'
        ? 'credentials_rejected'
        : state?.balance === 'no_balance'
          ? 'credits_exhausted'
          : null;
    if (!refuses || !state) return this.hold.release();

    const confirmed =
      state.probe.kind === 'rejected' ||
      state.probe.kind === 'missing_key' ||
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

  /** `watched`: configurations that already had a key in an earlier check. */
  private async loadConnections(
    watched: ReadonlySet<number>,
  ): Promise<Connection[]> {
    const [configs, searchConfigId] = await Promise.all([
      this.prisma.ai_engine_configs.findMany({
        where: { is_active: true },
        include: AI_CONFIG_KEY_INCLUDE,
        orderBy: { id: 'asc' },
      }),
      this.embeddingConfigId(),
    ]);
    const hosts = new Map<string, Map<string, typeof configs>>();
    for (const row of configs) {
      const apiKey = resolveConfigApiKey(
        row,
        (name) => process.env[name] || this.config.get<string>(name),
      );
      // Without a usable key it does not work, and that is a problem when the
      // platform counts on it. Others were never set up (the voice models are
      // created without a key on purpose): nothing broke there.
      const expected =
        row.is_default ||
        row.id === searchConfigId ||
        watched.has(row.id) ||
        Boolean(row.saved_key?.value_encrypted);
      if (!apiKey && !expected) continue;
      const host = hostOf(row);
      const byKey = hosts.get(host) ?? new Map<string, typeof configs>();
      byKey.set(apiKey, [...(byKey.get(apiKey) ?? []), row]);
      hosts.set(host, byKey);
    }
    const connections = [...hosts].flatMap(([host, byKey]) => {
      const groups = [...byKey];
      // The one that keeps the plain host as its id: the default one, if here.
      const first =
        groups.find(([, rows]) => rows.some((row) => row.is_default)) ??
        groups[0];
      return groups.map((group): Connection => {
        const [apiKey, rows] = group;
        const provider =
          host === OPENROUTER_HOST ? 'OpenRouter' : rows[0].provider;
        const names =
          groups.length > 1 ? rows.map((row) => `«${row.label}»`) : null;
        return {
          id: group === first ? host : `${host}#${rows[0].id}`,
          host,
          label: names ? `${provider} (${shortList(names)})` : provider,
          configNames: names?.join(', ') ?? null,
          configIds: rows.map((row) => row.id),
          main: rows.some((row) => row.is_default),
          search: rows.some((row) => row.id === searchConfigId),
          apiKey,
          key: createHash('sha256').update(apiKey).digest('hex'),
        };
      });
    });
    if (connections.length === 1) connections[0].main = true;
    return connections;
  }

  private async readStates(): Promise<Map<string, ProviderHealthState>> {
    const raw = await this.redis.hgetall(STATE_KEY);
    return new Map(
      Object.entries(raw ?? {}).map(([id, state]) => [
        id,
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

/** Short on purpose: it goes in the title of the alert. */
function shortList(names: string[]): string {
  const shown = names.slice(0, 2).join(', ');
  return names.length > 2 ? `${shown} y ${names.length - 2} más` : shown;
}

function groupKeyOf(id: string, problem: ProviderProblem): string {
  return ['ai_provider', id, problem].join('|');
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
  const where = state.config_names
    ? `, en la configuración ${state.config_names}`
    : '';
  const renew = `Crea una clave nueva y cámbiala en Superadmin → Motor de IA${where}. No hay que reiniciar nada.`;
  const down = state.main
    ? 'La IA de Vendix está caída'
    : `La conexión de IA con ${label} está caída`;
  const affects = state.main
    ? `Afecta a todas las tiendas: Vex, textos${state.search ? ', lectura de documentos y búsqueda inteligente' : ' y lectura de documentos'}.`
    : `Afecta a ${state.search ? 'la búsqueda inteligente y a ' : ''}las funciones de IA que usan ${label}.`;
  const waits = state.search
    ? ' Lo pendiente de la búsqueda inteligente espera y se completa solo.'
    : '';
  switch (problem) {
    case 'rejected': {
      const expired =
        probe.kind === 'rejected'
          ? probe.expired
          : probe.kind === 'ok' &&
            probe.expires_at !== null &&
            probe.expires_at <= Date.now();
      const cause =
        probe.kind === 'missing_key'
          ? 'falta la clave del proveedor o no se puede leer'
          : expired
            ? 'la clave del proveedor venció'
            : 'el proveedor rechaza la clave';
      return {
        title: `${down}: ${cause}`,
        message: `${affects} Qué hacer: ${renew}${waits}`,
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
        message: `Vence el ${expires ?? 'día de hoy'}. Ese día ${state.main ? 'toda la IA deja' : 'las funciones que la usan dejan'} de funcionar. ${renew}`,
      };
    case 'expires_7d':
      return {
        title: `La clave de ${label} vence en menos de 7 días`,
        message: `Vence el ${expires ?? 'fin de esta semana'}. ${renew}`,
      };
    case 'no_balance':
      return {
        title: `${down}: el proveedor no tiene saldo`,
        message: `${affects} Qué hacer: recarga la cuenta de ${label} o sube el tope de la clave.${waits}`,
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
