import { RegisteredTool } from '../interfaces/tool.interface';
import { DESCRIBE_TOOL, toolDiscoveryStubsEnabled } from '../tool-working-set';

/** Loop-local state only. No mutable per-user catalog on this global factory. */
export function createDiscoveryTools(
  env: Record<string, string | undefined> = process.env,
): RegisteredTool[] {
  const tools: RegisteredTool[] = [
    {
      name: 'search_tools',
      access: 'public',
      accessReason:
        "Searches the tool catalog of the turn, which is already filtered by the caller's permissions; it grants nothing.",
      version: '1',
      domain: 'discovery',
      readOnly: true,
      description:
        'Busca herramientas por intención en español, nombre o área, y CARGA las encontradas para tu siguiente respuesta. Úsala para «ajustar inventario» cuando no tengas cargado lo necesario o cambie el tema. No la uses para saber qué puede hacer la persona (list_capabilities) ni para ver las rutas de la aplicación (list_endpoints). Requiere una conversación donde las herramientas se cargan bajo demanda. Devuelve nombre y resumen de cada una, 5 por defecto y máximo 10; también puedes llamar una por su nombre exacto. No da permisos ni reemplaza la aprobación de escrituras. Ejemplo: {"query":"ajustar inventario"}',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Nombre canónico, alias o intención concreta (máximo 500 caracteres).',
          },
          domain: {
            type: 'string',
            description: 'Área opcional, tal como figura en el catálogo (por defecto todas).',
          },
          intent: {
            type: 'string',
            description:
              'Contexto sintético adicional de la búsqueda, máximo 200 caracteres.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            description: 'Cuántas herramientas cargar (1 a 10, por defecto 5).',
          },
        },
        required: ['query'],
      },
      handler: async () =>
        JSON.stringify({
          error:
            'search_tools solo está disponible dentro de un turno con routing activo.',
          next_step:
            'Consulta list_capabilities o list_endpoints con tus permisos actuales.',
        }),
    },
  ];
  // F10/T61: registered only with AI_TOOL_DISCOVERY_STUBS=true, so the switch
  // off leaves the registry (catalog hash, tool lists) byte-identical.
  if (toolDiscoveryStubsEnabled(env))
    tools.push({
      name: DESCRIBE_TOOL,
      access: 'public',
      accessReason:
        "Describes a tool of the turn's catalog, already filtered by the caller's permissions; it grants nothing.",
      version: '1',
      domain: 'discovery',
      readOnly: true,
      description:
        'Devuelve la firma TypeScript y ejemplos de UNA herramienta que puedes usar en este turno, por su nombre exacto. Úsala antes de llamar una herramienta que viste solo como ficha corta. No la carga ni concede permisos.',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Nombre exacto de la herramienta (máximo 100 caracteres).',
          },
        },
        required: ['name'],
      },
      handler: async () =>
        JSON.stringify({
          error:
            'describe_tool solo está disponible dentro de un turno con routing activo.',
          next_step:
            'Consulta list_capabilities o list_endpoints con tus permisos actuales.',
        }),
    });
  return tools;
}
