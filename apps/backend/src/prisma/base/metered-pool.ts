import { performance } from 'perf_hooks';
import { Pool, PoolClient, PoolConfig } from 'pg';
import {
  currentRequestTiming,
  RequestTiming,
} from '../../common/observability/request-timing';

type AnyFn = (...args: unknown[]) => unknown;
type ConnectCallback = (
  err: Error | undefined,
  client: PoolClient | undefined,
  done: (release?: unknown) => void,
) => void;

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const value = parseInt(raw ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/**
 * QUI-1396: `pg` cierra una conexión a los 10 s sin uso, así que tras cualquier
 * pausa la siguiente pantalla volvía a abrir hasta 20 a la vez (red, cifrado y
 * clave de cada una) y frenaba a todas las demás. Quien atiende personas las
 * conserva 5 minutos y no cierra por inactividad las últimas 5 ya abiertas
 * (`min` no abre ninguna: tras un arranque hay que abrirlas). El tope (`max`) no
 * cambia, y el proceso de fondo sigue soltándolas a los 10 s: nadie espera por él.
 */
export function resolvePoolConfig(
  env: NodeJS.ProcessEnv = process.env,
): PoolConfig {
  const max = positiveInt(env.DATABASE_POOL_MAX, 20);
  const base: PoolConfig = { connectionString: env.DATABASE_URL, max };
  if (env.VENDIX_PROCESS_ROLE?.trim().toLowerCase() === 'worker') return base;
  return {
    ...base,
    min: Math.min(5, max),
    idleTimeoutMillis: positiveInt(env.DATABASE_POOL_IDLE_MS, 300_000),
    // Una conexión ociosa no debe impedir que termine un script o una prueba.
    allowExitOnIdle: true,
    // Detecta las que el otro lado cortó sin avisar.
    keepAlive: true,
    keepAliveInitialDelayMillis: 30_000,
  };
}

/** Texto de la consulta: `pg` la recibe suelta o en un objeto con sus valores. */
const sqlOf = (query: unknown): string =>
  typeof query === 'string'
    ? query
    : String((query as { text?: unknown } | undefined)?.text ?? '');

const pools = new Map<string, MeteredPool>();

export interface PoolStatus {
  name: string;
  total: number;
  idle: number;
  waiting: number;
  max: number;
}

export const getPoolStatus = (): PoolStatus[] =>
  [...pools].map(([name, pool]) => ({
    name,
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
    max: pool.options.max,
  }));

/**
 * `Pool` que anota en la petición actual cuánto esperó por conexión y cuánto
 * tardó la base. No cambia qué se ejecuta, en qué orden ni en qué conexión.
 *
 * La petición se toma al LLAMAR: la respuesta de una conexión que estaba en la
 * fila llega en el contexto de quien la soltó, no de quien la pidió.
 */
export class MeteredPool extends Pool {
  private opening?: { timing: RequestTiming; sentAt?: number };
  /** Dueña de cada conexión tomada para una transacción. */
  private readonly owners = new WeakMap<object, RequestTiming>();

  constructor(name: string, config: PoolConfig) {
    super(config);
    pools.set(name, this);
    this.on('connect', (client) => this.meterClient(client));

    const query = this.query.bind(this) as unknown as AnyFn;
    const connect = this.connect.bind(this) as unknown as AnyFn;
    this.query = ((...args: unknown[]) =>
      this.meteredQuery(query, args)) as unknown as typeof this.query;
    this.connect = ((callback?: ConnectCallback) =>
      this.meteredConnect(connect, callback)) as unknown as typeof this.connect;
  }

  private meteredQuery(query: AnyFn, args: unknown[]): unknown {
    const timing = currentRequestTiming();
    if (!timing || typeof args[args.length - 1] === 'function') {
      return query(...args);
    }
    const op: { timing: RequestTiming; sentAt?: number } = { timing };
    timing.queries++;
    this.opening = op;
    let result: Promise<unknown>;
    try {
      result = query(...args) as Promise<unknown>;
    } finally {
      this.opening = undefined;
    }
    const finish = () => {
      if (op.sentAt === undefined) return;
      timing.db.end();
      timing.noteQuery(sqlOf(args[0]), performance.now() - op.sentAt);
    };
    result.then(finish, finish);
    return result;
  }

  private meteredConnect(connect: AnyFn, callback?: ConnectCallback): unknown {
    const op = this.opening;
    this.opening = undefined;
    const timing = callback ? op?.timing : currentRequestTiming();
    if (timing) {
      timing.wait.begin();
      if (this.idleCount === 0 && this.totalCount < this.options.max) {
        timing.newConnections++;
      }
    }

    if (callback) {
      return connect(((err, client, done) => {
        timing?.wait.end();
        if (client) this.owners.delete(client);
        if (client && op) {
          op.sentAt = performance.now();
          op.timing.db.begin();
        }
        callback(err, client, done);
      }) as ConnectCallback);
    }

    return (connect() as Promise<PoolClient>).then(
      (client) => {
        timing?.wait.end();
        if (timing) this.owners.set(client, timing);
        else this.owners.delete(client);
        return client;
      },
      (error) => {
        timing?.wait.end();
        throw error;
      },
    );
  }

  private meterClient(client: PoolClient): void {
    // Se busca en cada llamada: la conexión dura minutos y quien observe o
    // reemplace el `query` de `pg` después de abrirla debe seguir viéndola.
    const query: AnyFn = (...args) =>
      (Object.getPrototypeOf(client) as { query: AnyFn }).query.apply(
        client,
        args,
      );
    client.query = ((...args: unknown[]) => {
      const timing = this.owners.get(client);
      if (!timing || typeof args[args.length - 1] === 'function') {
        return query(...args);
      }
      timing.queries++;
      timing.db.begin();
      const sentAt = performance.now();
      const finish = () => {
        timing.db.end();
        timing.noteQuery(sqlOf(args[0]), performance.now() - sentAt);
      };
      const result = query(...args) as Promise<unknown>;
      if (typeof result?.then === 'function') result.then(finish, finish);
      else finish();
      return result;
    }) as unknown as typeof client.query;
  }
}
