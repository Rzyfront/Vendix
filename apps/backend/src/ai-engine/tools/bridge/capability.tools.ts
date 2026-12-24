import {
  discoveryPage,
  discoveryError,
  pageParameters,
} from '../discovery-pagination';
import { RegisteredTool } from '../interfaces/tool.interface';
import { givenArg } from '../tool-args.validator';
import {
  Capability,
  CapabilityRegistryService,
} from './capability-registry.service';

/** A native (typed) tool the caller may use, for the capability map (T7). */
export interface NativeToolSummary {
  name: string;
  domain: string;
  description: string;
  readOnly: boolean;
}

export interface CapabilityToolDeps {
  capabilities: CapabilityRegistryService;
  /**
   * T7: native tools the CURRENT caller may use (already filtered by their
   * permissions). Without it the map only knows bridge routes, and an area
   * served by typed tools (pricing) read as «no hay rutas del puente».
   */
  nativeTools?: () => NativeToolSummary[];
}

/** Domains that are agent plumbing, not business areas. */
const PLUMBING_DOMAINS = new Set([
  'capabilities',
  'discovery',
  'turn',
  'ui',
  'vex_batches',
  'planning',
]);

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/** First sentence, bounded: enough to choose, not a manual. */
function shortDescription(text: string): string {
  const first = text.split(/(?<=\.)\s/)[0] ?? text;
  return first.length > 180 ? `${first.slice(0, 177)}...` : first;
}

function summaryFields<T extends Capability>(
  operation: T,
): T & { fields_total: number; fields_has_more: boolean } {
  return {
    ...operation,
    fields: operation.fields?.slice(0, 8),
    fields_total: operation.fields?.length ?? 0,
    fields_has_more: (operation.fields?.length ?? 0) > 8,
  };
}

/** Past this, one answer crowds the conversation out of the window. */
const MAX_CAPABILITIES_PER_ANSWER = 60;

const CAPABILITY_ACTIONS = [
  'consultar',
  'registrar',
  'modificar',
  'reemplazar',
  'archivar',
] as const;

/**
 * The map of what this person can do, in business language.
 *
 * Sits above `list_endpoints` rather than replacing it: `list_endpoints` answers
 * in routes and verbs, which is what the bridge needs to execute, while this
 * answers in processes, which is what the model needs to decide. Keeping both
 * means the model can say "puedo registrar, aprobar, pagar o reembolsar un
 * gasto" without ever putting a path in front of the user.
 */
export function createCapabilityTools({
  capabilities,
  nativeTools,
}: CapabilityToolDeps): RegisteredTool[] {
  const permittedNative = (): NativeToolSummary[] =>
    (nativeTools?.() ?? []).filter(
      (tool) => !PLUMBING_DOMAINS.has(tool.domain),
    );

  return [
    {
      name: 'list_capabilities',
      access: 'public',
      accessReason:
        'Describes what the app can do (catalog metadata); reads no business data.',
      version: '1',
      domain: 'capabilities',
      readOnly: true,
      description:
        'Muestra lo que esta persona puede hacer en la aplicación, por área del negocio, y con action el detalle de un proceso. Úsala para «¿qué puedes hacer?», cuando no sepas si algo está a tu alcance y, con domain y action, antes de proponer un cambio que no hayas hecho en esta conversación, para no pedir datos de más ni omitir uno. No la uses para explicar dónde está algo en pantalla (combínala con ui_explain_module) ni para ejecutar el cambio (write_endpoint). No tiene requisitos. Sale de los permisos reales de la persona, así que lo que aparece lo puedes hacer y lo que no aparece no. Devuelve, sin domain, las áreas; con domain, los procesos, sus campos y las herramientas de esa área; con action, qué datos pide, cuáles son obligatorios, qué valores aceptan, si necesita adjunto y si no se puede deshacer; por páginas con cursor.',
      parameters: {
        type: 'object',
        properties: {
          ...pageParameters,
          domain: {
            type: 'string',
            description:
              'Área del negocio a detallar, como "expenses", "purchase-orders", "payroll", "tables", "memberships". Omítela para ver la lista completa de áreas.',
          },
          action: {
            type: 'string',
            enum: [...CAPABILITY_ACTIONS],
            description:
              'Con domain: detalla los procesos de esa acción antes de proponerla.',
          },
        },
        required: [],
      },
      handler: async (args) => {
        {
          try {
            if (!args.domain) {
              const page = discoveryPage(
                capabilities.listDomains(),
                args,
                'capability-domains',
              );
              // T7: areas served by native tools, with or without routes.
              const byDomain = new Map<string, number>();
              for (const tool of permittedNative())
                byDomain.set(tool.domain, (byDomain.get(tool.domain) ?? 0) + 1);
              return JSON.stringify({
                areas: page.data.map((d) => ({
                  domain: d.domain,
                  scope: d.area,
                  puedo_consultar: d.reads,
                  puedo_modificar: d.writes,
                })),
                total: page.total,
                has_more: page.has_more,
                cursor: page.cursor,
                ...(byDomain.size && {
                  areas_con_herramientas: [...byDomain.entries()]
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([domain, herramientas]) => ({ domain, herramientas })),
                }),
                next_step:
                  'Consulta domain para procesos y herramientas; usa cursor para continuar áreas.',
              });
            }
            const operations = capabilities
              .describeDomain(String(args.domain))
              .flatMap((g) =>
                [...g.reads, ...g.writes].map((operation) => ({
                  scope: g.area,
                  module_hint: g.module_hint,
                  ...operation,
                })),
              );
            const page = discoveryPage(operations, args, [
              'capabilities',
              args.domain,
            ]);
            const wanted = normalizeDomain(String(args.domain));
            const herramientas = permittedNative()
              .filter((tool) => normalizeDomain(tool.domain) === wanted)
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((tool) => ({
                name: tool.name,
                tipo: tool.readOnly ? 'consulta' : 'cambio',
                does: shortDescription(tool.description),
              }));
            return JSON.stringify({
              domain: args.domain,
              operaciones: page.data.map(summaryFields),
              total: page.total,
              has_more: page.has_more,
              cursor: page.cursor,
              ...(herramientas.length && { herramientas }),
              next_step: page.total
                ? 'Obtén el contrato completo en list_endpoints antes de escribir; no adivines DTOs anidados.'
                : herramientas.length
                  ? 'Esta área se maneja con sus herramientas propias (herramientas): llámalas por su nombre exacto; no adivines rutas con call_endpoint.'
                  : 'Esta área no tiene rutas del puente ni herramientas para esta persona: no adivines rutas con call_endpoint. Busca una vez con search_tools usando la intención de la persona; si tampoco aparece, dile en una frase que no puedes hacerlo.',
            });
          } catch (error) {
            return discoveryError(error);
          }
        }

        if (!args.domain) {
          const domains = capabilities.listDomains();
          const gaps = capabilities.gaps();

          return JSON.stringify({
            areas: domains.map((entry) => ({
              domain: entry.domain,
              scope: entry.area,
              puedo_consultar: entry.reads,
              puedo_modificar: entry.writes,
            })),
            total: domains.length,
            sin_alcance: gaps.length
              ? {
                  count: gaps.length,
                  note: 'Estos permisos los tiene la persona pero no hay una operación que yo pueda ejecutar detrás. Si pregunta por algo de acá, dile que eso se hace desde el panel y ofrécele llevarla.',
                  permisos: gaps.slice(0, 20),
                }
              : undefined,
            next_step:
              'Vuelve a llamarla con `domain` para ver los procesos concretos de un área antes de prometer nada.',
          });
        }

        const described = capabilities.describeDomain(String(args.domain));

        if (!described.length) {
          return JSON.stringify({
            domain: args.domain,
            found: false,
            note: 'No hay procesos de esa área al alcance de esta persona. Puede que el área se llame distinto o que le falten permisos; llámala sin `domain` para ver los nombres reales.',
          });
        }

        return JSON.stringify({
          domain: args.domain,
          scopes: described.map((group) => ({
            scope: group.area,
            module_hint: group.module_hint,
            consultas: group.reads.slice(0, MAX_CAPABILITIES_PER_ANSWER),
            cambios: group.writes.slice(0, MAX_CAPABILITIES_PER_ANSWER),
          })),
          note: 'Las consultas se ejecutan con call_endpoint y los cambios con write_endpoint, que siempre pide aprobación. `fields` son los nombres EXACTOS con su tipo: úsalos tal cual. Un proceso marcado `needsDocument` necesita un adjunto; pídeselo a la persona si no lo tienes. Uno marcado `irreversible` exige que le adviertas qué no se deshace antes de proponerlo.',
        });
      },
    },
    {
      name: 'explain_capability',
      access: 'public',
      accessReason:
        'Describes what the app can do (catalog metadata); reads no business data.',
      version: '1',
      domain: 'capabilities',
      readOnly: true,
      mergedInto: {
        tool: 'list_capabilities',
        when: (args) => givenArg(args.action),
      },
      description:
        'Detalla un proceso antes de ejecutarlo: qué hace, qué datos pide, cuáles son obligatorios, qué valores acepta cada uno, si necesita un adjunto y si no se puede deshacer. Úsala antes de proponer un cambio que no hayas hecho en esta conversación, para no pedir datos de más ni omitir uno. No la uses para ver qué áreas hay (list_capabilities) ni para ejecutar el cambio (write_endpoint). Requiere el área tal como la devuelve list_capabilities. Devuelve los procesos de esa acción por páginas con cursor.',
      parameters: {
        type: 'object',
        properties: {
          ...pageParameters,
          domain: {
            type: 'string',
            description:
              'Área del negocio, tal como la devuelve list_capabilities.',
          },
          action: {
            type: 'string',
            enum: [...CAPABILITY_ACTIONS],
            description: 'Qué quieres hacer.',
          },
        },
        required: ['domain', 'action'],
      },
      handler: async (args) => {
        const described = capabilities.describeDomain(String(args.domain));
        const action = String(args.action);

        const matches = described.flatMap((group) =>
          [...group.reads, ...group.writes]
            .filter((capability) => capability.action === action)
            .map((capability) => ({ ...capability, scope: group.area })),
        );

        {
          try {
            const page = discoveryPage(matches, args, [args.domain, action]);
            return JSON.stringify({
              domain: args.domain,
              action,
              operaciones: page.data.map(summaryFields),
              total: page.total,
              has_more: page.has_more,
              cursor: page.cursor,
              next_step: page.total
                ? 'Verifica que el registro exista (o que no exista ya, si vas a crearlo); cada cambio necesita su aprobación.'
                : 'No hay procesos de esa acción en esa área para esta persona: revisa los nombres de área con list_capabilities sin domain.',
            });
          } catch (error) {
            return discoveryError(error);
          }
        }

        if (!matches.length) {
          return JSON.stringify({
            found: false,
            note: `No puedo "${action}" en "${args.domain}" con los permisos de esta persona. Explícale qué permiso le falta si insiste.`,
          });
        }

        return JSON.stringify({
          domain: args.domain,
          action,
          operaciones: matches.slice(0, 12),
          note: 'Antes de ejecutar: verifica con una consulta que el registro exista (o que no exista ya, si vas a crearlo). Si `irreversible` es true, adviértele en una frase qué queda sin vuelta atrás y espera su sí.',
        });
      },
    },
  ];
}
