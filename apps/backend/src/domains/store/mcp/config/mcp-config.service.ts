import { HttpException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import type {
  RegisteredTool,
  ToolPreview,
} from '../../../../ai-engine/tools/interfaces/tool.interface';
import { HOME_PANEL_EDITOR_ROLES } from '../../../../common/access/home-panels';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { flattenValidationMessages } from '../../../../common/validators/bulk-validation.util';
import { UpdateSettingsDto } from '../../settings/dto/update-settings.dto';
import { VexiConfirmationService } from '../../vexi/vexi-confirmation.service';
import { isPersonalKey } from '../catalog/mcp-output';
import { MCP_CONNECT_PERMISSION, MCP_INNER_BREAK, MCP_LONG_LINE } from '../mcp.constants';
import {
  defaultedFields,
  describeField,
  missingFields,
  requiredFields,
  SI_NO,
  type DatoDescrito,
} from './mcp-config.fields';
import { fuente, type Lista } from './mcp-config.refs';
import {
  comoNumero,
  escribir,
  esObjeto,
  iguales,
  leerRuta,
  ponerRuta,
} from './mcp-config.text';
import {
  Rechazo,
  type Ajuste,
  type Campo,
  type Campos,
  type Mirar,
  type Operacion,
  type Seccion,
} from './mcp-config.types';
import { McpPanelService, type PanelCall } from './mcp-panel.service';
import { SECCIONES } from './sections';

type Datos = Record<string, unknown>;
/** Las listas de nombres que ya se leyeron para esta propuesta. */
type Leidas = Map<string, Promise<{ data: unknown; total?: number }>>;

interface Pedido {
  ajuste: string;
  operacion: string;
  id?: string | number;
  datos: Datos;
}

interface Plan {
  ajuste: Ajuste;
  operacion: Operacion;
  llamada: PanelCall;
  titulo: string;
  cambios: ToolPreview['changes'];
  aviso?: string;
}

/** Cuántos registros se piden por página al leer o al buscar un nombre. */
const POR_PAGINA = 50;
const MAX_PAGINAS = 20;

const LEER = 'read_settings_';
const CAMBIAR = 'change_settings_';

/**
 * QUI-1550 — la Configuración de la tienda para una IA externa: una lectura y un
 * cambio por cada sección del panel. Las fichas (`sections/`) dicen qué se lee y
 * qué se cambia; todo corre por las rutas del panel a nombre de la persona
 * (`McpPanelService`), así que vale lo mismo que en pantalla.
 *
 * Las herramientas viven en su propio registro: Vex y Vexi no las ven.
 */
@Injectable()
export class McpConfigService {
  private readonly logger = new Logger(McpConfigService.name);
  readonly registry: AIToolRegistry;

  constructor(
    private readonly panel: McpPanelService,
    confirmations: VexiConfirmationService,
    events: EventEmitter2,
    private readonly fiscalScope: FiscalScopeService,
  ) {
    this.registry = new AIToolRegistry(confirmations, events);
    this.registry.registerMany(
      SECCIONES.flatMap((seccion) => [
        this.reader(seccion),
        ...(hasChanges(seccion) ? [this.writer(seccion)] : []),
      ]),
    );
  }

  static isRead(action: string): boolean {
    return action.startsWith(LEER) && !!sectionOf(action);
  }

  static isChange(action: string): boolean {
    const section = action.startsWith(CAMBIAR) ? sectionOf(action) : undefined;
    return !!section && hasChanges(section);
  }

  /** El «antes» de ese cambio trae datos de personas. */
  static isPersonal(action: string, args: unknown): boolean {
    const name = esObjeto(args) ? String(args.ajuste ?? '') : '';
    const ajuste = own(sectionOf(action)?.ajustes, name);
    return (
      !ajuste ||
      ajuste.personal === true ||
      namedByPersonalData(ajuste) ||
      (esObjeto(args) && hasPersonalData(args.datos))
    );
  }

  /** El título sin el nombre del registro, si ese nombre es un dato personal. */
  static titleWithoutName(action: string, args: unknown): string | undefined {
    if (!esObjeto(args)) return undefined;
    const ajuste = own(sectionOf(action)?.ajustes, String(args.ajuste ?? ''));
    return ajuste && namedByPersonalData(ajuste)
      ? own(ajuste.cambios, String(args.operacion ?? ''))?.label
      : undefined;
  }

  /** Lo que la persona aprueba: todos los datos, uno por línea. */
  summary({ target, changes, message, fiscalResponsibility }: ToolPreview): string {
    return [
      target,
      ...changes.flatMap(({ label, from, to }) => {
        const [before, after] = [from ? String(from) : '', String(to) || 'vacío'];
        // Dos textos largos en un renglón no dejan ver dónde termina el primero.
        return before && before.length + after.length > MCP_LONG_LINE
          ? [`• ${label} (antes): ${before}`, `• ${label} (después): ${after}`]
          : [`• ${label}: ${before ? `${before} → ` : ''}${after}`];
      }),
      ...(message ? [message] : []),
      ...(fiscalResponsibility
        ? ['Es un cambio fiscal o contable: quien lo aprueba responde por él.']
        : []),
    ]
      // Un salto de línea escrito por la IA no puede parecer otro dato.
      .map((line) =>
        line.length > MCP_LONG_LINE
          ? line
              .trim()
              .replace(/[^\S\n\u2028]+/g, ' ')
              .replace(/ ?[\n\u2028] ?/g, MCP_INNER_BREAK)
              .replace(/\u2028{3,}/g, MCP_INNER_BREAK.repeat(2))
          : line.replace(/\s+/g, ' ').trim(),
      )
      .join('\n');
  }

  // ── Herramientas ──────────────────────────────────────────────────────────

  private reader(seccion: Seccion): RegisteredTool {
    return {
      name: `${LEER}${seccion.id}`,
      domain: 'mcp_settings',
      description: `Configuración › ${seccion.label}: leer ajustes de ${labels(seccion)}. Sin \`ajuste\` dice todo lo que se puede leer y cambiar en la sección, y lo que solo se hace en el panel. Con \`ajuste\` devuelve cómo está ahora y qué datos recibe cada cambio.`,
      parameters: {
        type: 'object',
        properties: {
          ajuste: {
            type: 'string',
            enum: Object.keys(seccion.ajustes),
            description: describeAll(seccion),
          },
          id: {
            type: ['string', 'number'],
            description: 'Un solo registro, con todo su detalle.',
          },
          buscar: { type: 'string', description: 'Texto para buscar en la lista.' },
          pagina: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
      readOnly: true,
      requiredPermissions: [MCP_CONNECT_PERMISSION],
      permissionCheck: (held) =>
        held.includes(MCP_CONNECT_PERMISSION) &&
        Object.values(seccion.ajustes).some(({ lee }) => this.holds(lee, held)),
      handler: async (args) => JSON.stringify(await this.answer(seccion, args)),
    };
  }

  private writer(seccion: Seccion): RegisteredTool {
    const changeable = Object.entries(seccion.ajustes).filter(
      ([, { cambios }]) => cambios,
    );
    return {
      name: `${CAMBIAR}${seccion.id}`,
      domain: 'mcp_settings',
      description: `Configuración › ${seccion.label}: cambiar ajustes de ${labels(seccion)}. Lee primero el \`ajuste\` con ${LEER}${seccion.id}: dice las operaciones y los datos que recibe cada una. En \`datos\` va solo lo que cambia. La persona ve el antes y el después y lo aprueba en Vendix.`,
      parameters: {
        type: 'object',
        properties: {
          ajuste: {
            type: 'string',
            enum: changeable.map(([id]) => id),
          },
          operacion: {
            type: 'string',
            enum: [
              ...new Set(
                changeable.flatMap(([, { cambios }]) => Object.keys(cambios!)),
              ),
            ],
          },
          id: {
            type: ['string', 'number'],
            description: 'El registro que se cambia, como viene en la lectura.',
          },
          datos: {
            type: 'object',
            description: 'Solo lo que cambia, con los nombres de la lectura.',
          },
        },
        required: ['ajuste', 'operacion'],
        additionalProperties: false,
      },
      requiresConfirmation: true,
      requiredPermissions: [MCP_CONNECT_PERMISSION],
      permissionCheck: (held) =>
        held.includes(MCP_CONNECT_PERMISSION) &&
        changeable.some(([, { cambios }]) =>
          Object.values(cambios!).some(({ ruta }) => this.holds(ruta, held)),
        ),
      ...(seccion.fiscal ? { fiscalResponsibility: 'strict' as const } : {}),
      preview: (args) => this.preview(seccion, args),
      handler: async (args) => JSON.stringify(await this.apply(seccion, args)),
    };
  }

  private holds(route: Ajuste['lee'], held: readonly string[]): boolean {
    const wanted = this.panel.permissions(route);
    return !wanted.length || wanted.some((name) => held.includes(name));
  }

  // ── Leer ──────────────────────────────────────────────────────────────────

  private async answer(seccion: Seccion, args: Datos): Promise<Datos> {
    try {
      const name = typeof args.ajuste === 'string' ? args.ajuste : '';
      if (!name) return this.overview(seccion);
      return await this.read(seccion, name, args);
    } catch (error) {
      return { error: reason(error) };
    }
  }

  private overview(seccion: Seccion): Datos {
    return {
      seccion: seccion.label,
      ajustes: Object.entries(seccion.ajustes).map(([id, ajuste]) => ({
        ajuste: id,
        nombre: ajuste.label,
        se_puede: Object.keys(ajuste.cambios ?? {}),
        ...(ajuste.nota ? { nota: ajuste.nota } : {}),
        ...whoApproves(ajuste),
      })),
      solo_en_el_panel: Object.entries(seccion.en_el_panel).map(
        ([tema, motivo]) => ({ tema, motivo }),
      ),
    };
  }

  private async read(
    seccion: Seccion,
    name: string,
    { id, buscar, pagina }: Datos,
  ): Promise<Datos> {
    const ajuste = this.ajuste(seccion, name);
    const fields = this.visible(ajuste);
    let actual: unknown;
    let total: number | undefined;
    let sin_buscar: string | undefined;
    if (id !== undefined && id !== '') {
      actual = project(await this.item(ajuste, id as string | number), ajuste, fields);
    } else {
      if (paramsOf(ajuste.lee).length) {
        throw new Rechazo(`Falta \`id\`. ${ajuste.nota ?? ''}`.trim());
      }
      const accepted = this.panel.queryFields(ajuste.lee);
      const query: Datos = {
        ...(accepted.includes('limit') ? { limit: POR_PAGINA, page: pagina ?? 1 } : {}),
        ...(buscar && accepted.includes('search') ? { search: buscar } : {}),
        ...ajuste.consulta,
      };
      const answer = await this.fetch(ajuste, query);
      const list = rowsOf(answer.data);
      total = answer.total;
      actual = list
        ? list.map((row) => project(row, ajuste, fields))
        : project(answer.data, ajuste, fields);
      // La ruta no busca: se filtra aquí, y se dice si faltó algo por mirar.
      if (buscar && !accepted.includes('search')) {
        if (!Array.isArray(actual)) sin_buscar = 'Este ajuste no es una lista: `buscar` no aplica.';
        else {
          if (total !== undefined && total > actual.length) {
            sin_buscar = `\`buscar\` solo miró esta página: en total hay ${total} sin filtrar. Sigue con \`pagina\`.`;
          }
          const wanted = plain(buscar);
          actual = actual.filter((row) => plain(Object.values(row as Datos)).includes(wanted));
          total = undefined;
        }
      }
    }
    return {
      ajuste: name,
      nombre: ajuste.label,
      actual,
      ...(total !== undefined && Array.isArray(actual) && total > actual.length
        ? { total, siguiente: 'Pide la siguiente con `pagina`.' }
        : {}),
      ...(sin_buscar ? { busqueda: sin_buscar } : {}),
      cambios: Object.fromEntries(
        Object.entries(ajuste.cambios ?? {}).map(([key, operacion]) => [
          key,
          {
            que_hace: operacion.label,
            ...(typeof operacion.aviso === 'string'
              ? { aviso: operacion.aviso }
              : {}),
            ...(operacion.con_id || this.idParam(operacion)
              ? { necesita_id: true }
              : {}),
            datos: this.describe(operacion),
          },
        ]),
      ),
      ...(ajuste.nota ? { nota: ajuste.nota } : {}),
      ...whoApproves(ajuste),
    };
  }

  private describe(operacion: Operacion): Datos[] {
    const dto = this.dtoOf(operacion);
    return [
      ...Object.entries(operacion.datos ?? {}).map(([dato, campo]) => {
        const rules =
          dto &&
          !operacion.en_ruta?.includes(dato) &&
          describeField(dto, operacion.seccion ? `${operacion.seccion}.${dato}` : dato);
        return {
          dato,
          nombre: labelOf(campo),
          ...(rules || {}),
          ...(isPercent(campo) ? { unidad: 'porcentaje, de 0 a 100: 1 es 1 %' } : {}),
          ...(operacion.exige?.includes(dato) || operacion.en_ruta?.includes(dato)
            ? { obligatorio: true }
            : operacion.seccion || operacion.completo
              ? { obligatorio: false }
              : {}),
        };
      }),
      ...(operacion.palabra
        ? [
            {
              dato: 'confirmacion',
              nombre: `La persona escribe ${operacion.palabra}. Pídesela: no la pongas por tu cuenta.`,
              obligatorio: true,
            },
          ]
        : []),
    ];
  }

  // ── Proponer y aplicar ────────────────────────────────────────────────────

  private async preview(seccion: Seccion, args: Datos): Promise<ToolPreview> {
    try {
      const plan = await this.plan(seccion, args);
      return {
        status: 'ok',
        target: plan.titulo,
        changes: plan.cambios,
        ...(plan.aviso ? { message: plan.aviso } : {}),
      };
    } catch (error) {
      return {
        status: 'error',
        target: seccion.label,
        changes: [],
        message: reason(error),
      };
    }
  }

  /**
   * La aprobación ya se consumió. Se arma otra vez con los datos de este
   * momento: lo que no se mencionó se envía como está ahora, no como estaba.
   */
  private async apply(seccion: Seccion, args: Datos): Promise<Datos> {
    const { ajuste, operacion, llamada, titulo } = await this.plan(seccion, args);
    const before = await this.photo(ajuste, args.id);
    let answer: unknown;
    try {
      const secret = operacion.secreto?.();
      answer = await this.panel.call(operacion.ruta, {
        ...llamada,
        ...(secret ? { body: { ...llamada.body, ...secret } } : {}),
      });
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
      // Solo se dice «no se aplicó» si de verdad quedó igual.
      const after = await this.photo(ajuste, args.id);
      if (before === null || before !== after) throw error;
      return { error: reason(error), error_code: 'NOT_APPLIED' };
    }
    if (operacion.resultado) {
      try {
        return { resumen: operacion.resultado(answer) };
      } catch (error) {
        if (!(error instanceof Rechazo)) throw error;
        return { error: error.message, error_code: 'NOT_APPLIED' };
      }
    }
    const created = esObjeto(answer) && !args.id ? answer.id : undefined;
    const number =
      typeof created === 'number' || typeof created === 'string'
        ? ` Quedó con el número ${created}.`
        : '';
    return { resumen: `${titulo}: listo.${number}` };
  }

  private async photo(ajuste: Ajuste, id: unknown): Promise<string | null> {
    try {
      const data = id
        ? await this.item(ajuste, id as string | number)
        : (await this.fetch(ajuste, { ...ajuste.consulta })).data;
      // La firma de una imagen cambia en cada lectura, sin que cambie nada.
      return JSON.stringify(data)?.replace(/\?[^"\\]*X-Amz-[^"\\]*/g, '') ?? null;
    } catch {
      return null;
    }
  }

  private async plan(seccion: Seccion, args: Datos): Promise<Plan> {
    const pedido: Pedido = {
      ajuste: String(args.ajuste ?? ''),
      operacion: String(args.operacion ?? ''),
      id: args.id as string | number | undefined,
      datos: esObjeto(args.datos) ? args.datos : {},
    };
    const ajuste = this.ajuste(seccion, pedido.ajuste);
    const operacion = own(ajuste.cambios, pedido.operacion);
    if (!operacion) {
      throw new Rechazo(
        ajuste.cambios
          ? `En ${ajuste.label} se puede: ${Object.keys(ajuste.cambios).join(', ')}.`
          : `${ajuste.label} solo se consulta.`,
      );
    }
    this.assertOwner(ajuste);
    await this.assertFiscal(operacion);

    const { confirmacion, ...datos } = pedido.datos;
    if (operacion.palabra) {
      if (confirmacion !== operacion.palabra) {
        throw new Rechazo(
          `La persona debe escribir ${operacion.palabra} para confirmarlo. Pídesela y envíala en \`confirmacion\`.`,
        );
      }
    } else if (confirmacion !== undefined) datos.confirmacion = confirmacion;
    const given = percents(
      flatten(datos, operacion.datos ?? {}, ajuste.nota),
      operacion.datos ?? {},
    );

    const param = this.idParam(operacion);
    const one = !!param || !!operacion.con_id;
    if (one && (pedido.id === undefined || pedido.id === '')) {
      throw new Rechazo('Falta `id`: cuál se cambia. Viene en la lectura.');
    }
    const inPath = Object.fromEntries(
      given.filter(([path]) => operacion.en_ruta?.includes(path)),
    );
    const current = one
      ? await this.item(ajuste, pedido.id!, inPath)
      : operacion.seccion ||
          operacion.completo ||
          isEdit(pedido.operacion) ||
          typeof operacion.aviso === 'function'
        ? (await this.fetch(ajuste, { ...ajuste.consulta })).data
        : {};
    const locked = ajuste.fijo_si?.(current);
    if (locked && pedido.operacion !== 'duplicar') throw new Rechazo(locked);
    this.assertComplete(operacion, given);
    this.assertSwitches(operacion, given);
    const refused = operacion.no_si?.(Object.fromEntries(given), current);
    if (refused) throw new Rechazo(refused);

    const llamada = this.request(operacion, given, current, param, pedido.id);
    this.assertSent(operacion, llamada);
    if (operacion.completa) {
      llamada.body = await operacion.completa.con(this.look, llamada.body ?? {});
    }
    await this.check(operacion, llamada);
    const extra = await operacion.revisa?.con(
      this.look,
      Object.fromEntries(given),
      current,
      pedido.id,
    );

    const leidas: Leidas = new Map();
    const cambios: ToolPreview['changes'] = [];
    for (const [path, value] of given) {
      const campo = operacion.datos![path];
      // Sin un registro escogido, una lista no es el «antes» de nada.
      const now = !one && rowsOf(current) ? undefined : valueOf(current, path, campo);
      const before = sameRows(now, value, campo);
      if (before !== undefined && iguales(before, value)) continue;
      cambios.push({
        field: path,
        label: labelOf(campo),
        from:
          (await this.show(comoNumero(before, value), campo, path, leidas)) ||
          (isEdit(pedido.operacion) && !rowsOf(current) && !hasNoBefore(campo)
            ? 'sin configurar'
            : ''),
        to: await this.show(value, campo, path, leidas),
      });
    }
    if (given.some(([path]) => !operacion.en_ruta?.includes(path)) && !cambios.length) {
      throw new Rechazo('Ya está así: no hay nada que cambiar.');
    }
    if (isEdit(pedido.operacion) && !given.length) {
      throw new Rechazo(
        `Falta qué cambiar en \`datos\`. Aquí se acepta: ${Object.keys(operacion.datos ?? {}).join(', ')}.`,
      );
    }
    const name = !one
      ? ''
      : ajuste.es
        ? await this.named(ajuste.es, pedido.id, leidas)
        : nameOf(current, ajuste, pedido.id);
    return {
      ajuste,
      operacion,
      llamada,
      titulo: name ? `${operacion.label}: ${name}` : operacion.label,
      cambios,
      aviso:
        [
          typeof operacion.aviso === 'function'
            ? operacion.aviso(current)
            : operacion.aviso,
          extra,
        ]
          .filter(Boolean)
          .join(' ') || undefined,
    };
  }

  /** Lo que recibe la ruta: solo los datos de la ficha, más lo que ya estaba. */
  private request(
    operacion: Operacion,
    given: [string, unknown][],
    current: unknown,
    param: string | null,
    id: string | number | undefined,
  ): PanelCall {
    const body: Datos = operacion.seccion
      ? (structuredClone(esObjeto(current) ? current : {}) as Datos)
      : {};
    if (operacion.completo) {
      for (const [path, campo] of Object.entries(operacion.datos ?? {})) {
        const value = valueOf(current, path, campo);
        if (value !== undefined) ponerRuta(body, path, asSent(campo, value));
      }
    } else {
      const touched = operacion.grupos?.filter((group) =>
        given.some(([path]) => headOf(path) === group),
      );
      const together = given.some(([path]) => operacion.juntos?.includes(path))
        ? operacion.juntos
        : undefined;
      for (const [path, campo] of Object.entries(operacion.datos ?? {})) {
        if (!touched?.includes(headOf(path)) && !together?.includes(path)) continue;
        const value = valueOf(current, path, campo);
        if (value !== undefined && value !== null) ponerRuta(body, path, asSent(campo, value));
      }
    }
    const dto = operacion.seccion || !param ? null : this.dtoOf(operacion);
    for (const name of dto ? defaultedFields(dto) : []) {
      const campo = operacion.datos?.[name];
      const value = campo && valueOf(current, name, campo);
      if (value !== undefined && value !== null) body[name] = asSent(campo!, value);
    }
    const params: Record<string, string | number> = {};
    for (const [path, value] of given) {
      if (operacion.en_ruta?.includes(path)) params[path] = value as string;
      else ponerRuta(body, path, asSent(operacion.datos![path], value));
    }
    if (param) params[param] = id!;
    return {
      params,
      body: {
        ...(operacion.seccion
          ? { [operacion.seccion]: body }
          : (operacion.cuerpo?.(body, id, current) ?? body)),
        ...operacion.fijo,
      },
    };
  }

  /** Permiso, módulo activo y datos, antes de pedirle nada a la persona. */
  private async check(operacion: Operacion, call: PanelCall): Promise<void> {
    const secret = operacion.secreto?.();
    await this.panel.check(operacion.ruta, {
      ...call,
      ...(secret ? { body: { ...call.body, ...secret } } : {}),
    });
    if (!operacion.seccion) return;
    // Esta ruta recibe los ajustes sin forma y los valida por dentro.
    const errors = validateSync(
      plainToInstance(UpdateSettingsDto, call.body, {
        enableImplicitConversion: true,
      }),
      { whitelist: true, skipMissingProperties: true },
    );
    if (errors.length) throw new Rechazo(flattenValidationMessages(errors).join('; '));
  }

  /** Otra pantalla, para revisar el cambio. Sin permiso para verla, no se sabe. */
  private readonly look: Mirar = async (route, query = {}, params = {}) => {
    try {
      return (await this.panel.read(route, { query, params })).data;
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) return undefined;
      throw error;
    }
  };

  private assertOwner({ dueno, administra }: Ajuste): void {
    if (
      administra &&
      !RequestContextService.getRoles().some((role) => HOME_PANEL_EDITOR_ROLES.includes(role))
    ) {
      throw new Rechazo(
        'Solo el dueño o un administrador de la tienda puede aprobar ese cambio, y esta conexión es de otra persona.',
      );
    }
    if (!dueno) return;
    const person = RequestContextService.getContext();
    if (person?.is_owner || person?.roles?.includes('owner')) return;
    throw new Rechazo(
      'Solo el dueño de la tienda puede aprobar ese cambio, y esta conexión es de otra persona.',
    );
  }

  /** La ruta lo rechazaría después de aprobado: se dice antes de pedirlo. */
  private async assertFiscal({ fiscal_propio }: Operacion): Promise<void> {
    const organization_id = RequestContextService.getOrganizationId();
    if (!fiscal_propio || !organization_id) return;
    if ((await this.fiscalScope.getFiscalScope(organization_id)) !== 'ORGANIZATION') return;
    throw new Rechazo(
      'Esto lo maneja tu empresa para todas las tiendas: se cambia en el panel de la organización.',
    );
  }

  private assertComplete(operacion: Operacion, given: [string, unknown][]): void {
    const has = (name: string) =>
      given.some(([path]) => path === name || path.startsWith(`${name}.`));
    const dto =
      operacion.seccion || operacion.completo || operacion.cuerpo
        ? null
        : this.dtoOf(operacion);
    const secret = Object.keys(operacion.secreto?.() ?? {});
    const wanted = [
      ...(operacion.en_ruta ?? []),
      ...(operacion.exige ?? []),
      ...(dto ? requiredFields(dto) : []),
    ].filter(
      (name) =>
        !has(name) && !secret.includes(name) && !(name in (operacion.fijo ?? {})),
    );
    this.refuseMissing(operacion, wanted);
  }

  /** Lo que falta después de sumar lo que ya estaba: un grupo a medias. */
  private assertSent(operacion: Operacion, { body }: PanelCall): void {
    const dto = operacion.seccion || operacion.cuerpo ? null : this.dtoOf(operacion);
    if (!dto) return;
    const sent = { ...body, ...operacion.secreto?.() };
    this.refuseMissing(operacion, missingFields(dto, sent));
  }

  private refuseMissing(operacion: Operacion, wanted: string[]): void {
    if (!wanted.length) return;
    const names = [...new Set(wanted)].map((name) => {
      const campo = operacion.datos?.[name];
      return campo ? `${labelOf(campo)} (\`${name}\`)` : `\`${name}\``;
    });
    throw new Rechazo(`Falta: ${names.join(', ')}.`);
  }

  /** «"false"» en texto se guardaría como encendido. */
  private assertSwitches(operacion: Operacion, given: [string, unknown][]): void {
    const dto = this.dtoOf(operacion);
    for (const [path, value] of given) {
      if (!dto) continue;
      const name = operacion.seccion ? `${operacion.seccion}.${path}` : path;
      const wrong = wrongSwitch(describeField(dto, name, 5), value, path);
      if (!wrong) continue;
      const label = labelOf(operacion.datos![path]);
      throw new Rechazo(`${label} (\`${wrong}\`) solo recibe true o false.`);
    }
  }

  // ── Registros y nombres ───────────────────────────────────────────────────

  private ajuste(seccion: Seccion, name: string): Ajuste {
    const ajuste = own(seccion.ajustes, name);
    if (ajuste) return ajuste;
    const why = own(seccion.en_el_panel, name);
    throw new Rechazo(
      why ?? `Ese ajuste no existe. Hay: ${Object.keys(seccion.ajustes).join(', ')}.`,
    );
  }

  private async fetch(ajuste: Ajuste, query: Datos) {
    const { data, total } = await this.panel.read(ajuste.lee, { query });
    return { data: inside(ajuste, data), total };
  }

  private async item(
    ajuste: Ajuste,
    id: string | number,
    inPath: Datos = {},
  ): Promise<unknown> {
    if (ajuste.uno) {
      const param = paramsOf(ajuste.uno)[0];
      const { data } = await this.panel.read(ajuste.uno, {
        params: { [param]: id },
      });
      return ajuste.envuelve ? { [ajuste.envuelve]: data } : data;
    }
    const key = ajuste.clave ?? 'id';
    const found = await this.search(
      (query) => this.fetch(ajuste, { ...query, ...ajuste.consulta }),
      this.panel.queryFields(ajuste.lee),
      (row) =>
        String(leerRuta(row, key)) === String(id) &&
        // Dos tipos pueden tener el mismo número: se busca el que se pidió.
        Object.entries(inPath).every(
          ([name, value]) => !esObjeto(row) || !(name in row) || row[name] === value,
        ),
    );
    if (!found) throw new Rechazo(`No existe ${id} en ${ajuste.label}.`);
    return found;
  }

  private async search(
    read: (query: Datos) => Promise<{ data: unknown; total?: number }>,
    accepted: string[],
    match: (row: unknown) => boolean,
  ): Promise<unknown> {
    const paged = accepted.includes('page') && accepted.includes('limit');
    for (let page = 1; page <= (paged ? MAX_PAGINAS : 1); page++) {
      const { data } = await read(paged ? { page, limit: POR_PAGINA } : {});
      const list = rowsOf(data) ?? [];
      const found = list.find(match);
      if (found) return found;
      if (list.length < POR_PAGINA) return undefined;
    }
    return undefined;
  }

  private async show(
    value: unknown,
    campo: Campo,
    path: string,
    leidas: Leidas,
  ): Promise<string> {
    if (typeof campo === 'string' || value === undefined || value === null) {
      return escribir(value, path);
    }
    if (campo.lista) {
      const names = await Promise.all(
        (Array.isArray(value) ? value : [value]).map((id) =>
          this.named(campo.lista!, id, leidas),
        ),
      );
      return names.join(', ');
    }
    return escribir(
      campo.dentro ? await this.named_rows(value, campo.dentro, leidas) : value,
      path,
    );
  }

  private async named_rows(
    value: unknown,
    lists: Readonly<Record<string, Lista>>,
    leidas: Leidas,
  ): Promise<unknown> {
    if (Array.isArray(value)) {
      return Promise.all(value.map((item) => this.named_rows(item, lists, leidas)));
    }
    if (!esObjeto(value)) return value;
    const entries = Object.entries(value).map(async ([key, item]) => {
      if (!lists[key] || item === null || item === undefined) {
        return [key, await this.named_rows(item, lists, leidas)];
      }
      const ids = Array.isArray(item) ? item : [item];
      const names = await Promise.all(ids.map((id) => this.named(lists[key], id, leidas)));
      return [key, names.join(', ')];
    });
    return Object.fromEntries(await Promise.all(entries));
  }

  /** Un número interno no le dice nada a quien aprueba: va el nombre, o no va. */
  private async named(list: Lista, id: unknown, leidas: Leidas): Promise<string> {
    const source = fuente(list);
    const names = source.nombre ?? ['name'];
    let row: unknown;
    if (source.uno) {
      row = await this.panel
        .call(source.uno, { params: { id: String(id) } })
        .catch((error: unknown) => {
          if (error instanceof HttpException && error.getStatus() === 404) return null;
          throw error;
        });
    } else {
      row = await this.search(
        async (query) => {
          // Ciento cincuenta permisos son una sola lectura de la lista.
          const key = `${list} ${JSON.stringify(query)}`;
          const reading =
            leidas.get(key) ??
            this.panel.read(source.lee, { query: { ...query, ...source.consulta } });
          leidas.set(key, reading);
          const { data, total } = await reading;
          const list_rows = rowsOf(data) ?? [];
          return {
            data: source.dentro
              ? list_rows.flatMap((item) => leerRuta(item, source.dentro!) ?? [])
              : list_rows,
            total,
          };
        },
        this.panel.queryFields(source.lee),
        (item) => String(leerRuta(item, source.clave ?? 'id')) === String(id),
      );
    }
    const text = names
      .map((name) => leerRuta(row, name))
      .filter(Boolean)
      .join(' ');
    if (!text) throw new Rechazo(`No existe ${source.label} (${String(id)}) en esta tienda.`);
    return text;
  }

  // ── Fichas ────────────────────────────────────────────────────────────────

  private visible(ajuste: Ajuste): Campos {
    return Object.assign(
      {},
      ajuste.ve,
      ...Object.values(ajuste.cambios ?? {}).map(({ datos, en_ruta }) =>
        Object.fromEntries(
          Object.entries(datos ?? {}).filter(([key]) => !en_ruta?.includes(key)),
        ),
      ),
    ) as Campos;
  }

  private dtoOf({ ruta, seccion }: Operacion) {
    return seccion ? UpdateSettingsDto : this.panel.bodyType(ruta);
  }

  /** El dato de la dirección que dice cuál registro se cambia. */
  private idParam({ ruta, en_ruta }: Operacion): string | null {
    return paramsOf(ruta).find((name) => !en_ruta?.includes(name)) ?? null;
  }
}

/** «Configuración › Ventas y POS», para la actividad de la conexión. */
export const configActionTitle = (action: string): string | undefined => {
  const section = sectionOf(action);
  return section && `Configuración › ${section.label}`;
};

const sectionOf = (action: string): Seccion | undefined =>
  SECCIONES.find(
    ({ id }) => action === `${LEER}${id}` || action === `${CAMBIAR}${id}`,
  );

const hasChanges = ({ ajustes }: Seccion): boolean =>
  Object.values(ajustes).some(({ cambios }) => cambios);

const labels = ({ ajustes }: Seccion): string =>
  Object.values(ajustes)
    .map(({ label }) => label)
    .join(', ');

const describeAll = ({ ajustes }: Seccion): string =>
  Object.entries(ajustes)
    .map(([id, { label }]) => `${id}: ${label}`)
    .join('; ');

const own = <T>(record: Readonly<Record<string, T>> | undefined, key: string) =>
  record && Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;

/** La placa de un vehículo es su nombre. */
const namedByPersonalData = ({ nombre }: Ajuste): boolean =>
  (nombre ?? []).some((path) => path.split(/[.|]/).some(isPersonalKey));

/** Lo que se pide cambiar se muestra con su «antes», aunque quede vacío. */
function hasPersonalData(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasPersonalData);
  if (!esObjeto(value)) return false;
  return Object.entries(value).some(
    ([key, item]) =>
      (typeof item !== 'boolean' && key.split('.').some(isPersonalKey)) ||
      hasPersonalData(item),
  );
}

const labelOf = (campo: Campo): string =>
  typeof campo === 'string' ? campo : campo.label;
const sourceOf = (path: string, campo: Campo): string =>
  (typeof campo === 'string' ? undefined : campo.de) ?? path;
const isPercent = (campo: Campo): boolean =>
  typeof campo !== 'string' && campo.porcentaje === true;
const hasNoBefore = (campo: Campo): boolean =>
  typeof campo !== 'string' && campo.sin_antes === true;
const valueOf = (current: unknown, path: string, campo: Campo): unknown => {
  const value =
    typeof campo !== 'string' && campo.leer
      ? campo.leer(current)
      : leerRuta(current, sourceOf(path, campo));
  const empty = value === undefined || value === null || value === '';
  return isPercent(campo) && !empty ? Math.round(Number(value) * 1e8) / 1e6 : value;
};
/** Como lo recibe la ruta: 2,5 % viaja como 0,025. */
const asSent = (campo: Campo, value: unknown): unknown =>
  isPercent(campo) && typeof value === 'number' ? Math.round(value * 1e6) / 1e8 : value;

/** Un porcentaje mal escrito se dice en porcentaje, no como lo guarda la ruta. */
function percents(given: [string, unknown][], campos: Campos): [string, unknown][] {
  return given.map(([path, value]) => {
    if (!isPercent(campos[path])) return [path, value];
    const number = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (
      typeof number !== 'number' ||
      !(number >= 0 && number <= 100) ||
      // Más decimales no se guardan: se aprobaría algo distinto.
      Number(number.toFixed(4)) !== number
    ) {
      throw new Rechazo(
        `${labelOf(campos[path])} (\`${path}\`) va en porcentaje, de 0 a 100 y con máximo cuatro decimales: 2.5 es 2,5 %.`,
      );
    }
    return [path, number];
  });
}

const whoApproves = ({ dueno, administra }: Ajuste): Datos =>
  dueno
    ? { aprueba: 'Solo el dueño de la tienda.' }
    : administra
      ? { aprueba: 'Solo el dueño o un administrador de la tienda.' }
      : {};

/** Para buscar sin que importen las tildes ni las mayúsculas. */
const plain = (value: unknown): string =>
  (typeof value === 'string' ? value : JSON.stringify(value))
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
/** Dónde hay un sí o no mal escrito, también dentro de un renglón. */
function wrongSwitch(
  field: DatoDescrito | null,
  value: unknown,
  path: string,
): string | undefined {
  if (!field || value === null || value === undefined) return undefined;
  if (field.tipo === SI_NO) return typeof value === 'boolean' ? undefined : path;
  const rows: [string, unknown][] = Array.isArray(value)
    ? value.map((row, index) => [`${path}[${index}]`, row])
    : [[path, value]];
  for (const [name, inner] of Object.entries(field.lleva ?? {})) {
    for (const [at, row] of rows) {
      const wrong = esObjeto(row) && wrongSwitch(inner, row[name], `${at}.${name}`);
      if (wrong) return wrong;
    }
  }
  return undefined;
}
const headOf = (path: string): string => path.split('.')[0];
/** De una lista que se cambia por renglones, los mismos que se piden. */
function sameRows(before: unknown, after: unknown, campo: Campo): unknown {
  const key = typeof campo === 'string' ? undefined : campo.por;
  if (!key || !Array.isArray(before) || !Array.isArray(after)) return before;
  const asked = after.map((row) => leerRuta(row, key));
  return before.filter((row) => asked.includes(leerRuta(row, key)));
}
/** Con `uno`, lo que se envuelve es el detalle y no la lista. */
function inside({ en, dentro, envuelve, uno }: Ajuste, data: unknown): unknown {
  const found = en ? (leerRuta(data, en) ?? {}) : data;
  if (dentro) return rowsOf(found)?.flatMap((row) => leerRuta(row, dentro) ?? []);
  return envuelve && !uno ? { [envuelve]: found } : found;
}
const isEdit = (operacion: string): boolean => operacion === 'editar';

export const paramsOf = (ruta: string): string[] =>
  [...ruta.matchAll(/:(\w+)/g)].map(([, name]) => name);

/** Las listas llegan solas, en `data` o como el único arreglo de la respuesta. */
function rowsOf(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (!esObjeto(data)) return null;
  return Array.isArray(data.data) ? data.data : null;
}

function nameOf(row: unknown, ajuste: Ajuste, id: unknown): string {
  const name = (ajuste.nombre ?? ['name'])
    .map((path) => escribir(valueOf(row, path, ajuste.ve?.[path] ?? path), path.split('|')[0]))
    .filter(Boolean)
    .join(' · ');
  return name || `${ajuste.label} ${String(id)}`;
}

/** Solo lo que declara la ficha: un dato nuevo del servicio no sale solo. */
function project(row: unknown, ajuste: Ajuste, fields: Campos): Datos {
  const out: Datos = {};
  const key = ajuste.clave ?? 'id';
  const id = leerRuta(row, key);
  if (id !== undefined) out[ajuste.clave ? 'id' : key] = id;
  for (const path of ajuste.nombre ?? ['name']) {
    const value = leerRuta(row, path);
    if (value !== undefined) ponerRuta(out, path.split('|')[0], value);
  }
  for (const [path, campo] of Object.entries(fields)) {
    const value = valueOf(row, path, campo);
    if (value !== undefined) ponerRuta(out, path, value);
  }
  return out;
}

function flatten(datos: Datos, campos: Campos, nota = ''): [string, unknown][] {
  if (/\[(oculto|retirado)\]/.test(JSON.stringify(datos))) {
    throw new Rechazo(
      'Un dato viene tapado en la lectura ([oculto] o [retirado]): no lo devuelvas así. Envía solo lo que cambia, o que la persona lo cambie en Vendix.',
    );
  }
  const given: [string, unknown][] = [];
  const unknown: string[] = [];
  const walk = (value: Datos, prefix: string) => {
    for (const [key, item] of Object.entries(value)) {
      const path = `${prefix}${key}`;
      if (own(campos, path)) given.push([path, item]);
      else if (
        esObjeto(item) &&
        Object.keys(campos).some((name) => name.startsWith(`${path}.`))
      ) {
        walk(item, `${path}.`);
      } else unknown.push(path);
    }
  };
  walk(datos, '');
  if (unknown.length) {
    const accepted = Object.keys(campos);
    throw new Rechazo(
      `No se puede cambiar por aquí: ${unknown.join(', ')}. ${
        accepted.length
          ? `Se acepta: ${accepted.join(', ')}.`
          : 'Este cambio no recibe datos.'
      } ${nota}`.trim(),
    );
  }
  return given;
}

/** Lo que se le dice a la IA y a la persona. Un fallo de Vendix no se explica. */
function reason(error: unknown): string {
  if (error instanceof Rechazo) return error.message;
  if (!(error instanceof HttpException) || error.getStatus() >= 500) throw error;
  const body = error.getResponse();
  const { error_code, message, details } = (
    typeof body === 'string' ? { message: body } : body
  ) as { error_code?: string; message?: string | string[]; details?: unknown };
  if (error_code?.startsWith('AUTH_PERM')) {
    return 'Tu usuario no tiene permiso para eso en Vendix. Lo puede hacer alguien con ese permiso.';
  }
  const text = Array.isArray(message) ? message.join('; ') : message;
  const missing = esObjeto(details) ? details.suggested_action : undefined;
  return [text ?? error.message, missing]
    .filter((part): part is string => typeof part === 'string' && !!part)
    .join(' ');
}
