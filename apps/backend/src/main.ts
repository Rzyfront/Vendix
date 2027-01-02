import { NestFactory } from '@nestjs/core';
import {
  Logger,
  ValidationPipe,
  BadRequestException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
  INestApplication,
  Type,
} from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Worker } from 'bullmq';
import {
  AppModule,
  VendixProcessRole,
  isKnownVendixProcessRole,
  resolveVendixProcessRole,
} from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { setupApiV1FiscalDocs } from './domains/api-v1/openapi/api-v1-openapi';
import { AllExceptionsFilter } from '@common/filters/http-exception.filter';
import { PlatformAlertService } from './common/platform-alerts/platform-alert.service';
import { DomainConfigService } from '@common/config/domain.config';
import { GlobalPrismaService } from './prisma/services/global-prisma.service';
import { mountMcpOauth } from './domains/store/mcp/oauth/mcp-oauth.service';
import { PublicSeoService } from './domains/public/seo/public-seo.service';
import {
  PublicPwaService,
  PWA_ICON_SHORT_CACHE,
  isPwaIconVersion,
  pwaIconCacheControl,
} from './domains/public/pwa/public-pwa.service';
import { isPwaIconVariant } from '@common/config/image-presets';
import { resolveTenantHostname } from '@common/utils/tenant-hostname.util';
import { buildHealthPayload } from './common/health/health-payload.util';
import {
  extractClientIp,
  resolveTrustProxySetting,
  createTrustProxyPredicate,
} from '@common/utils/client-ip.util';
import { DynamicCorsService } from './common/cors/dynamic-cors.service';
import {
  flattenBulkValidationErrors,
  flattenValidationMessages,
  isBulkValidationError,
} from '@common/validators/bulk-validation.util';
import { json, urlencoded } from 'express';
import { requestTimingMiddleware } from '@common/observability/slow-requests';
import { runtimePauses } from '@common/observability/runtime-pauses';
import { requestIdMiddleware } from '@common/middleware/request-id.middleware';
import { createHttpCompression } from '@common/middleware/http-compression.middleware';
import { CORS_PREFLIGHT_MAX_AGE_SECONDS } from './common/cors/cors-preflight.constant';
import { Server } from 'http';

/**
 * Worker de BullMQ que se construye pero NO arranca su bucle de consumo.
 *
 * ## Por qué esto y no «no registrar el provider»
 *
 * Los 11 `@Processor` del repo viven repartidos en una docena de módulos de
 * dominio. Volverlos condicionales exigiría tocar los doce y dejaría el
 * interruptor duplicado en doce sitios, donde el próximo `@Processor` se
 * olvidaría de él en silencio.
 *
 * `@nestjs/bullmq` construye cada worker con `new BullExplorer._workerClass(...)`,
 * y expone `BullModule.workerClass` como API pública precisamente para sustituir
 * esa clase (su caso documentado es BullMQ Pro). Sustituirla por esta subclase
 * fuerza `autorun: false` en TODOS los workers, presentes y futuros, desde un
 * único punto: el worker se instancia, `instance.worker.on(...)` y `close()`
 * siguen funcionando como espera el explorer, pero nunca pide un job a Redis.
 *
 * Sigue siendo un objeto `Worker` real a propósito: un doble falso obligaría a
 * reimplementar EventEmitter y el ciclo de cierre del explorer, y cualquier
 * hueco ahí reventaría en el arranque de producción, no en un test.
 *
 * Coste: las conexiones ociosas a Redis del worker inerte (Redis es un
 * contenedor aparte en `vendix-net`, así que no compite por el event loop).
 */
class DormantWorker extends Worker {
  constructor(name: string, processor?: any, opts?: any) {
    super(name, processor, { ...(opts ?? {}), autorun: false });
  }
}

/**
 * Desmonta los `@Cron` ya montados por `ScheduleModule`.
 *
 * `SchedulerOrchestrator` los monta en `onApplicationBootstrap`, así que esto
 * SOLO puede correr después de `app.init()` — de ahí el `init()` explícito antes
 * de `listen()` en modo `api`. Se desmontan también intervalos y timeouts porque
 * el registro los gobierna igual y un `@Interval` futuro no debe colarse.
 *
 * `ScheduleModule.forRoot({ cronJobs: false })` sería más limpio, pero ese
 * `forRoot` vive dentro de `JobsModule` y ahí el interruptor no puede leerse por
 * proceso sin acoplar el módulo a la variable de entorno.
 */
function unmountScheduledJobs(app: INestApplication): number {
  const registry = app.get(SchedulerRegistry, { strict: false });
  let unmounted = 0;

  // Se copia la lista antes de borrar: se está mutando el mismo registro que se
  // recorre.
  for (const name of Array.from(registry.getCronJobs().keys())) {
    registry.deleteCronJob(name);
    unmounted++;
  }
  for (const name of [...registry.getIntervals()]) {
    registry.deleteInterval(name);
    unmounted++;
  }
  for (const name of [...registry.getTimeouts()]) {
    registry.deleteTimeout(name);
    unmounted++;
  }

  return unmounted;
}

/**
 * Proceso worker: mismo grafo de módulos, sin servidor HTTP.
 *
 * `createApplicationContext` instancia todos los providers —y con ellos los
 * `@Processor` y los `@Cron`— sin abrir un puerto ni montar el router. Es el
 * mismo `AppModule`, así que el trabajo de fondo ve exactamente los mismos
 * servicios que veía cuando compartía proceso con la API.
 *
 * `enableShutdownHooks()` sí se activa aquí (la API nunca lo tuvo): en el cierre
 * ordenado `BullExplorer.onApplicationShutdown` cierra los workers, lo que da a
 * un job en vuelo la oportunidad de terminar en vez de dejar su lock huérfano.
 */
async function bootstrapWorker(): Promise<void> {
  const logger = new Logger('BootstrapWorker');

  // El resolvedor de dominio es estático y lo consultan jobs que construyen URLs
  // (correos, aprovisionamiento de dominios), así que se inicializa igual que en
  // la API.
  DomainConfigService.initialize();

  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks();

  logger.log('⚙️  Vendix Backend arrancó como WORKER (sin servidor HTTP)');
  logger.log('   Consume las colas BullMQ y ejecuta los @Cron programados.');
  // PR 3 — ancla canónica que el gate del workflow (PR 2) busca con
  // `docker logs ... | grep -q "WORKER_READY pid="`. Se emite DESPUÉS de
  // `createApplicationContext` y `enableShutdownHooks`, lo que prueba que
  // `onModuleInit` de @nestjs/bullmq ya construyó los Workers y que
  // `onApplicationBootstrap` de ScheduleModule ya montó los @Cron. Mover
  // este log a un punto anterior haría que mienta.
  logger.log(`WORKER_READY pid=${process.pid} role=worker`);
}

async function bootstrap() {
  const role = resolveVendixProcessRole();

  if (!isKnownVendixProcessRole()) {
    new Logger('Bootstrap').warn(
      `VENDIX_PROCESS_ROLE="${process.env.VENDIX_PROCESS_ROLE}" no se reconoce. ` +
        'Se arranca como "all" (API + trabajo de fondo), que es el comportamiento ' +
        'histórico. Valores válidos: all | api | worker.',
    );
  }

  if (role === 'worker') {
    await bootstrapWorker();
    return;
  }

  await bootstrapApi(role);
}

async function bootstrapApi(role: VendixProcessRole) {
  if (role === 'api') {
    // DEBE quedar antes de `NestFactory.create`: el explorer lee esta clase en
    // `onModuleInit`, que corre dentro del `init()` de la app. (El otro efecto
    // del setter, `BullModule._workerClass`, solo lo consume la opción legacy
    // `registerQueue({ processors })`, que este repo no usa.)
    BullModule.workerClass = DormantWorker as unknown as Type;
  }

  const app = await NestFactory.create(AppModule);

  // Confía en los proxies propios para que `req.ip` sea la IP real del cliente.
  //
  // Sin esto Express ignora `X-Forwarded-For` por completo y `req.ip` es la IP
  // del socket TCP entrante — es decir, la de nginx / la gateway de Docker —
  // idéntica para todo el tráfico del planeta. Como los rate limits se
  // llavean por `req.ip`, TODOS los usuarios comparten una sola cubeta: diez
  // renovaciones de sesión legítimas en cinco minutos agotaban el límite de
  // `auth/refresh` y expulsaban a la plataforma entera.
  //
  // El número (ver `resolveTrustProxySetting`) es la cantidad de saltos
  // propios delante del backend, NUNCA `true`: `true` haría que Express tome
  // el primer elemento de `X-Forwarded-For`, que es el que escribe el cliente,
  // y cualquiera podría falsificar su IP para evadir todos los límites.
  //
  // Tampoco basta el número pelado: el contenedor publica `-p 3000:3000` y el
  // security group de EC2 abre ese puerto a `0.0.0.0/0`, así que se le puede
  // hablar al backend saltándose nginx. Con `trust proxy: N` esa conexión
  // directa cuenta igual como salto de confianza y el `X-Forwarded-For` que
  // traiga se acepta sin más. Por eso el valor de `set()` es el predicado
  // `createTrustProxyPredicate` (ver su docblock en `client-ip.util.ts` para
  // la lógica completa), no `trustProxyHops` directo.
  const trustProxyHops = resolveTrustProxySetting();
  // Vía `getInstance()` y no `app.set(...)`: `NestFactory.create` devuelve
  // `INestApplication`, que no expone `set`. Tiparlo como
  // `NestExpressApplication` obligaría a cambiar la firma del create y arrastra
  // el tipo por el resto del arranque; esto toca la instancia de Express, que
  // es justo lo que hay que configurar.
  app
    .getHttpAdapter()
    .getInstance()
    .set('trust proxy', createTrustProxyPredicate(trustProxyHops));
  new Logger('Bootstrap').log(
    `Trust proxy: ${trustProxyHops} salto(s) — req.ip se resuelve desde X-Forwarded-For`,
  );

  // Sin `X-Powered-By: Express` (SEO-TECH-22): revela el framework a quien
  // escanee la API y no aporta nada al cliente.
  app.getHttpAdapter().getInstance().disable('x-powered-by');

  // QUI-1396: el primero de todos, para contar también guards y parsers.
  runtimePauses.start();
  app.use(requestTimingMiddleware);

  // QUI-1049 P3 / QUI-1019: id de correlación por petición, ANTES de todo lo
  // demás (parsers, guards, pipes), para que cualquier error — incluso uno del
  // body-parser o de un guard — devuelva su propio `request_id` y la cabecera
  // `X-Request-Id` coincidente.
  app.use(requestIdMiddleware);

  // Respuestas comprimidas (la carta baja de ~143 kB a ~15 kB). Va antes de los
  // handlers para envolver su `res`; excluye SSE y se apaga con
  // `HTTP_COMPRESSION=off`.
  const httpCompression = createHttpCompression();
  if (httpCompression) app.use(httpCompression);

  // Increase payload limit for base64 images
  // Public reception webhooks authenticate the exact raw byte sequence before
  // JSON parsing/normalization. This narrow parser runs only for the canonical
  // POST path (no query string); every other request keeps the legacy global
  // 50 MiB parser and its `req.rawBody` contract below unchanged. The prefix
  // intentionally includes malformed tokens, nested paths, and query strings
  // so no webhook ingress attempt falls through to the larger parser.
  const receptionWebhookPath =
    /^\/api\/public\/received-documents\/webhook(?:\/.*)?$/;
  app.use((req: any, res: any, next: any) => {
    if (
      req.method !== 'POST' ||
      typeof req.path !== 'string' ||
      !receptionWebhookPath.test(req.path)
    ) {
      return next();
    }
    return json({
      limit: '5mb',
      inflate: false,
      verify: (request: any, _response, buf: Buffer) => {
        request.rawReceptionBody = Buffer.from(buf);
      },
    })(req, res, (error?: any) => {
      if (!error) return next();

      // body-parser errors do not extend HttpException, so the global Nest
      // filter otherwise treats common 413/400 parser failures as 500s.
      // Translate only this narrow webhook parser's errors and never include
      // parser messages, request headers, or payload bytes in the response.
      if (error?.type === 'entity.too.large' || error?.status === 413) {
        return next(new PayloadTooLargeException('Webhook payload exceeds the allowed limit.'));
      }
      if (
        error?.type === 'encoding.unsupported' ||
        error?.type === 'charset.unsupported' ||
        error?.status === 415
      ) {
        return next(new UnsupportedMediaTypeException('Unsupported webhook content encoding or charset.'));
      }
      return next(new BadRequestException('Invalid webhook request body.'));
    });
  });

  app.use(
    json({
      limit: '50mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    }),
  );
  app.use(urlencoded({ limit: '50mb', extended: true }));

  // Deshabilita la cache HTTP en endpoints privados de la API.
  // Bug fix: el backend emitía ETag (Express por defecto) pero NO Cache-Control,
  // lo que permitía al browser cachear GETs a /api/*. Al re-abrir un producto
  // recién editado, el browser servía la respuesta vieja y los cambios no se
  // veían aplicados, aunque el PATCH sí había persistido.
  // Las rutas explícitamente públicas (sitemap.xml, robots.txt, healthcheck,
  // imágenes S3 firmadas) ya tienen sus propios Cache-Control en sus handlers
  // y NO empiezan con /api/, así que este middleware no las afecta.
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) {
      res.setHeader(
        'Cache-Control',
        'no-store, no-cache, must-revalidate, proxy-revalidate',
      );
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  // Initialize domain configuration
  DomainConfigService.initialize();

  // Apply the global exception filter. QUI-1010: cada 5xx alimenta al bot de
  // monitoreo (Telegram, y en graves correo + ticket).
  app.useGlobalFilters(
    new AllExceptionsFilter(app.get(PlatformAlertService, { strict: false })),
  );

  // Enable validation pipes globally
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
      // QUI-606: el `exceptionFactory` del ValidationPipe global detecta si
      // el árbol de errores viene de una carga masiva (patrón
      // `customers.<rowIndex>.<field>`) y, en ese caso, aplana los errores
      // al shape canónico `BulkRowError` con `row`, `column`, `value`,
      // `code` y `suggestion`. Para el resto de endpoints mantiene el
      // formato estándar de NestJS.
      exceptionFactory: (errors) => {
        if (isBulkValidationError(errors)) {
          const flat = flattenBulkValidationErrors(errors);
          return new BadRequestException({
            statusCode: 400,
            message: `Se encontraron ${flat.length} error(es) de validación en la carga masiva`,
            error_code: 'CUST_BULK_VALIDATION',
            validationErrors: flat,
          });
        }
        // Formato estándar NestJS: array de strings legible para humanos. Se
        // recorre el árbol porque un error dentro de un array anidado
        // (`items.0.total_price`) no tiene `constraints` en la raíz y quedaba
        // como "Valor inválido", sin decir qué campo corregir.
        const messages = flattenValidationMessages(errors);
        return new BadRequestException({
          statusCode: 400,
          message: messages,
          error: 'Bad Request',
        });
      },
    }),
  );

  // Inicio de sesión de una IA externa (QUI-1385): rutas fijas en la raíz, con
  // su propio CORS. Va antes de `enableCors`; lo demás sigue de largo.
  mountMcpOauth(app);

  // Build dynamic CORS origins based on base domain configuration
  const baseDomain = DomainConfigService.getBaseDomain();

  // Parse additional origins from env
  const corsOriginEnv = process.env.CORS_ORIGIN?.split(',') || [];
  const additionalCorsOriginEnv =
    process.env.ADDITIONAL_CORS_ORIGINS?.split(',') || [];
  const allCustomOrigins = [...corsOriginEnv, ...additionalCorsOriginEnv];

  const additionalStaticOrigins: string[] = [];
  const additionalRegexOrigins: RegExp[] = [];

  allCustomOrigins.forEach((origin) => {
    const trimmed = origin.trim();
    if (!trimmed) return;

    if (trimmed.includes('*')) {
      // Convert wildcard string to regex (e.g. https://*.example.com -> ^https://.*\.example\.com$)
      try {
        const regexStr =
          '^' +
          trimmed.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') +
          '$';
        additionalRegexOrigins.push(new RegExp(regexStr));
      } catch (e) {
        console.error(`Invalid wildcard CORS origin: ${trimmed}`, e);
      }
    } else {
      additionalStaticOrigins.push(trimmed);
    }
  });

  const staticOrigins = [
    'http://localhost:4200',
    'http://localhost:8081', // Expo Go (mobile dev)
    'http://localhost:8082', // Metro web dev (reservado)
    'http://localhost:8083', // Metro web dev con Expo SDK 54+
    'http://localhost',
    'http://localhost:3000',
    // Production - Dynamically generated using BASE_DOMAIN env var
    `https://${baseDomain}`,
    `https://www.${baseDomain}`,
    `https://api.${baseDomain}`,
    // CloudFront distributions (infrastructure)
    'https://d10fsx06e3z6rc.cloudfront.net',
    'https://d1y0m1duatgngc.cloudfront.net',
    ...additionalStaticOrigins,
  ];
  

  // Allow any subdomain for multi-tenant (HTTP and HTTPS)
  // Modified to be more permissive with protocol and subdomains
  const subdomainRegex = new RegExp(
    `^https?://([a-zA-Z0-9-]+\\.)?${baseDomain.replace(/\./g, '\\.')}$`,
  );

  // Allow any CloudFront distribution
  const cloudfrontRegex = /^https:\/\/[a-z0-9]+\.cloudfront\.net$/;
  const corsService = app.get(DynamicCorsService);
  const corsLogger = new Logger('CORS');

  // CORS configuration
  app.enableCors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin) return callback(null, true);

      if (staticOrigins.includes(origin)) {
        return callback(null, true);
      }

      if (subdomainRegex.test(origin)) {
        return callback(null, true);
      }

      if (cloudfrontRegex.test(origin)) {
        return callback(null, true);
      }

      if (additionalRegexOrigins.some((r) => r.test(origin))) {
        return callback(null, true);
      }

      corsService
        .isAllowed(origin)
        .then((allowed) => {
          if (!allowed && process.env.NODE_ENV === 'development') {
            corsLogger.warn(`Blocked request from origin: ${origin}`);
          }
          callback(null, allowed);
        })
        .catch((error) => {
          corsLogger.error(
            `Failed to evaluate dynamic CORS origin: ${origin}`,
            error instanceof Error ? error.stack : undefined,
          );
          callback(null, false);
        });
    },
    credentials: true,
    maxAge: CORS_PREFLIGHT_MAX_AGE_SECONDS,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Accept',
      'Authorization',
      'Cache-Control',
      'Content-Type',
      'Origin',
      'Pragma',
      'X-Requested-With',
      'x-store-id',
      'Idempotency-Key',
      'idempotency-key',
      // QUI-1492: enlace de la tarjeta de fidelidad y teléfono que la activa.
      'X-Loyalty-Card',
      'X-Loyalty-Device',
    ],
    // `exposedHeaders` es lo único que permite al JS del navegador LEER una
    // cabecera de respuesta cross-origin: sin listarla aquí, fetch/XHR la
    // recibe pero `response.headers.get()` devuelve null.
    //
    // Ya no se exponen `X-Total-Count` / `X-Printed-Count` / `X-Skipped-*`:
    // las emitía `POST /store/orders/bulk/print` cuando su body era un PDF
    // binario y el reporte de órdenes omitidas no tenía dónde ir. Ese endpoint
    // devuelve JSON desde QUI-599, así que la partición viaja en el body,
    // completa y sin el truncado que imponía el límite de 8 KB por cabecera de
    // nginx.
    exposedHeaders: [
      'Authorization',
      'Cache-Control',
      'Pragma',
      'Content-Disposition',
    ],
  });

  // Swagger configuration (disabled in development to save memory and avoid SWC metadata issues)
  if (process.env.NODE_ENV !== 'development') {
    const config = new DocumentBuilder()
      .setTitle('Vendix API')
      .setDescription('Documentación de la API de Vendix')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api-docs', app, document);
    // Public reference of the invoicing API for partners' developers (P13):
    // separate document, only /v1 invoices and notes.
    setupApiV1FiscalDocs(app);
  }

  // SEO routes (must be registered before global prefix)
  const seoService = app.get(PublicSeoService);
  const httpAdapter = app.getHttpAdapter();

  httpAdapter.get('/sitemap.xml', async (req, res) => {
    try {
      const hostname = resolveTenantHostname(req);
      const xml = await seoService.generateSitemap(hostname);
      res.setHeader('Content-Type', 'application/xml');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.status(200).send(xml);
    } catch (error) {
      res
        .status(500)
        .send('<?xml version="1.0"?><error>Internal Server Error</error>');
    }
  });

  httpAdapter.get('/robots.txt', async (req, res) => {
    try {
      const hostname = resolveTenantHostname(req);
      const txt = await seoService.generateRobotsTxt(hostname);
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.status(200).send(txt);
    } catch (error) {
      res.status(500).send('User-agent: *\nAllow: /');
    }
  });

  // PWA routes (must be registered before the global prefix, and must stay
  // OUTSIDE /api/ so the no-store middleware above does not kill their cache).
  const pwaService = app.get(PublicPwaService);

  httpAdapter.get('/manifest.webmanifest', async (req, res) => {
    try {
      const hostname = resolveTenantHostname(req);
      const manifest = await pwaService.buildManifest(hostname);
      res.setHeader('Content-Type', 'application/manifest+json');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.status(200).json(manifest);
    } catch (error) {
      // Never 500: a failed manifest makes the app uninstallable. Degrade to a
      // minimal, valid Vendix-branded manifest instead.
      res.setHeader('Content-Type', 'application/manifest+json');
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.status(200).json({
        id: '/',
        name: 'Vendix',
        short_name: 'Vendix',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        theme_color: '#092D20',
        background_color: '#092D20',
        icons: [
          {
            src: '/pwa/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/pwa/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/pwa/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
          {
            src: '/pwa/apple-touch-icon-180.png',
            sizes: '180x180',
            type: 'image/png',
            purpose: 'any',
          },
        ],
      });
    }
  });

  // Literal allow-list. The route param is NEVER concatenated into an S3 key —
  // this is what blocks both path traversal and bucket enumeration.
  const PWA_ASSETS = new Set([
    'icon-192.png',
    'icon-512.png',
    'icon-maskable-512.png',
    'apple-touch-icon-180.png',
  ]);

  // `/pwa/v/:version/:asset` is what the manifest links (versioned by the
  // tenant logo, cacheable for a week); `/pwa/:asset` stays for the static
  // apple-touch-icon of index.html and for apps installed before versioning.
  const servePwaIcon = async (req: any, res: any) => {
    const asset = String(req.params?.asset ?? '');
    if (!PWA_ASSETS.has(asset)) {
      res.status(404).send('Not Found');
      return;
    }

    const variant = asset.replace(/\.png$/, '');
    if (!isPwaIconVariant(variant)) {
      res.status(404).send('Not Found');
      return;
    }

    const rawVersion = req.params?.version;
    const requestedVersion =
      rawVersion === undefined ? null : String(rawVersion);
    if (requestedVersion !== null && !isPwaIconVersion(requestedVersion)) {
      res.status(404).send('Not Found');
      return;
    }

    try {
      const hostname = resolveTenantHostname(req);
      const icon = await pwaService.resolveIconBuffer(hostname, variant);
      res.setHeader('Content-Type', 'image/png');
      // Never `immutable` for the Vendix fallback or a stale version: that is
      // what kept the Vendix icon on Chromium installs for a week.
      res.setHeader(
        'Cache-Control',
        pwaIconCacheControl(icon, requestedVersion),
      );
      res.status(200).send(icon.buffer);
    } catch (error) {
      // An installed app must never show a broken icon: serve the Vendix brand.
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', PWA_ICON_SHORT_CACHE);
      res.status(200).send(pwaService.getBrandIconBuffer(variant));
    }
  };

  httpAdapter.get('/pwa/v/:version/:asset', servePwaIcon);
  httpAdapter.get('/pwa/:asset', servePwaIcon);

  httpAdapter.get('/google002d194fa98388f5.html', (_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res
      .status(200)
      .send('google-site-verification: google002d194fa98388f5.html');
  });

  // API prefix
  app.setGlobalPrefix(process.env.API_PREFIX || 'api');

  // Root endpoint (`GET /`) — status JSON estático. Se registra por adapter
  // Express (no por controlador NestJS) para que corra ANTES del router de
  // NestJS, evitando el 404 filtrado por AllExceptionsFilter que filtraba
  // stack con paths internos cuando NODE_ENV estaba unset. Mismo patrón que
  // `/api/health` justo debajo.
  app.getHttpAdapter().get('/', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'Vendix API',
      version: process.env.npm_package_version || '1.0.0',
      // Sin `node` ni `uptime` (SEO-TECH-22): la versión exacta de Node y el
      // tiempo desde el último reinicio son datos útiles para un atacante. Los
      // health checks de despliegue leen `/api/health`, no esta raíz.
      timestamp: new Date().toISOString(),
    });
  });

  // Health check endpoint (QUI-1050).
  //
  // Público: solo `status`. Antes devolvía memoria, uptime, versión e IP del
  // cliente sin autenticación, así que cualquiera podía sondear la carga del
  // servidor. Los health checks de despliegue solo miran el 200, de modo que
  // este cuerpo mínimo no los afecta.
  //
  // Detalle: mismo endpoint con `?detail=1` y la cabecera `x-health-token`
  // igual a `HEALTH_DETAILS_TOKEN` (variable de entorno). Sin la variable o con
  // un token distinto se responde el cuerpo mínimo, nunca un 401 que revele que
  // existe un modo detallado.
  app.getHttpAdapter().get('/api/health', (req, res) => {
    res.status(200).json(
      buildHealthPayload(req as any, {
        token: process.env.HEALTH_DETAILS_TOKEN,
        clientIp: extractClientIp(req as any),
        trustProxyHops,
      }),
    );
  });

  const prismaService = app.get(GlobalPrismaService);
  await prismaService.enableShutdownHooks(app);

  // `init()` explícito: `listen()` lo llamaría igual, pero desmontar los `@Cron`
  // exige un punto ENTRE el arranque de los hooks (que los monta) y la apertura
  // del puerto. Todo el cableado HTTP de arriba ya ocurrió, así que el orden
  // efectivo es idéntico al de siempre.
  await app.init();

  if (role === 'api') {
    const unmounted = unmountScheduledJobs(app);
    new Logger('Bootstrap').log(
      `🧵 Modo API: ${unmounted} tarea(s) programada(s) desmontada(s) y ` +
        'workers BullMQ inertes. El trabajo de fondo lo ejecuta el proceso worker.',
    );
  }

  const port = process.env.PORT ?? 3000;
  await app.listen(port);

  // TCP keep-alive reaper: detect and clean up dead sockets (e.g. abandoned SSE
  // connections) without cutting long-lived streams. We only tune keep-alive /
  // header timeouts here — we intentionally DO NOT set requestTimeout, which
  // would kill legitimate long-running SSE requests by design.
  const httpServer: Server = app.getHttpServer();
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.on('connection', (socket) => socket.setKeepAlive(true, 60_000));

  const logger = new Logger('Bootstrap');
  logger.log(`🚀 Vendix Backend is running on: http://localhost:${port}/api`);
  logger.log(`❤️  Health Check: http://localhost:${port}/api/health`);
  logger.log(`📄  API Docs: http://localhost:${port}/api-docs`);
  // Se registra el rol efectivo para que «¿este despliegue quedó con workers?»
  // se responda leyendo los logs, no deduciéndolo de la ausencia de jobs.
  logger.log(
    role === 'api'
      ? '🧵 Rol del proceso: api (sin workers ni tareas programadas)'
      : '🧵 Rol del proceso: all (API + workers + tareas programadas, comportamiento histórico)',
  );
  // PR 3 — ancla canónica equivalente al `WORKER_READY` del proceso worker.
  // Permite a monitorización / smoke tests confirmar que la API está viva y
  // bajo qué rol.
  logger.log(`API_READY pid=${process.pid} role=${role}`);
}
bootstrap();
