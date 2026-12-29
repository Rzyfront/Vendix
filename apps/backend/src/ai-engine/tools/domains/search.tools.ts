import { RegisteredTool } from '../interfaces/tool.interface';
import type { EmbeddingService } from '../../embeddings/embedding.service';
import { EMBEDDABLE_ENTITY_TYPES } from '../../embeddings/embedding-source.service';
import type { SmartSearchService } from '../../embeddings/smart-search.service';

export interface SearchToolDeps {
  embeddingService: EmbeddingService;
  smartSearch: SmartSearchService;
}

export function createSearchTools({
  embeddingService,
  smartSearch,
}: SearchToolDeps): RegisteredTool[] {
  // Sin embeddings configurados la herramienta no puede funcionar, y ofrecerla
  // es peor que no tenerla: el agente la elige por su descripción antes que
  // find_product, gasta ahí su iteración y contesta "no encontré nada" sobre
  // un producto que sí existe. Registrarla solo cuando puede responder.
  if (!embeddingService.isAvailable()) {
    return [];
  }

  return [
    {
      name: 'semantic_search',
      requiredPermissions: ['store:products:read', 'store:customers:read', 'store:orders:read', 'store:inventory:suppliers:read', 'store:expenses:read'],
      version: '1',
      domain: 'search',
      readOnly: true,
      description:
        'Busca por significado, no por texto exacto, productos, clientes, órdenes, proveedores o gastos que la persona describe con sus palabras. Úsala para «la bebida de naranja» o «el pedido de las tres cajas de gaseosa». No la uses si conoces el nombre exacto (find_products o find_customer, más baratos y precisos) ni para dudas de cómo usar la aplicación (search_help). Requiere permiso de lectura de productos, clientes, órdenes, proveedores y gastos; lo creado hace un momento puede no aparecer todavía. Devuelve hasta limit coincidencias (5 por defecto). Ejemplo: {"query":"bebida de naranja","entity_types":["product"]}.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Descripción en lenguaje natural de lo que se busca.',
          },
          entity_types: {
            type: 'array',
            items: {
              type: 'string',
              enum: [...EMBEDDABLE_ENTITY_TYPES],
            },
            description: 'Tipos de entidad a buscar. Por defecto, todos.',
          },
          limit: {
            type: 'number',
            description: 'Máximo de resultados. Por defecto 5.',
          },
        },
        required: ['query'],
      },
      handler: async (args, context) => {
        if (!context.store_id) {
          return JSON.stringify({
            error: 'No hay una tienda activa, así que no puedo buscar.',
            next_step: 'Entra a la tienda en el panel para continuar.',
          });
        }

        // La búsqueda semántica depende de embeddings, que no están
        // configurados en todos los entornos. Dejar que el error suba marca la
        // herramienta como fallida y el agente abandona el turno sin decir
        // nada: el usuario ve una respuesta vacía por una dependencia opcional.
        // Devolverlo como resultado con la alternativa concreta mantiene vivo
        // el bucle, que reintenta con find_product o find_customer.
        let answer: Awaited<ReturnType<SmartSearchService['search']>>;
        try {
          answer = await smartSearch.search(
            context.store_id,
            String(args.query),
            Array.isArray(args.entity_types)
              ? (args.entity_types as string[])
              : undefined,
            typeof args.limit === 'number' ? args.limit : 5,
          );
        } catch {
          return JSON.stringify({
            query: args.query,
            results: [],
            note: 'La búsqueda no está disponible en este entorno. Vuelve a intentarlo con find_products o find_customer usando las palabras del usuario; no le digas que no encontraste nada sin haberlo intentado por nombre.',
          });
        }

        const { mode, results } = answer;
        if (!results.length) {
          return JSON.stringify({
            query: args.query,
            results: [],
            note: 'Sin coincidencias por significado ni por palabras. Reintenta por nombre con find_products o find_customer antes de decirle que no existe.',
          });
        }

        return JSON.stringify({
          query: args.query,
          count: results.length,
          ...(mode === 'normal' && {
            note: 'Resultados de la búsqueda normal, por palabras: la búsqueda por significado no encontró nada o no está disponible ahora.',
          }),
          results,
        });
      },
    },
  ];
}
