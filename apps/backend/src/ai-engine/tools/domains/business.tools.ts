import { RegisteredTool } from '../interfaces/tool.interface';
import { VexiContextService } from '../../../domains/store/vexi/vexi-context.service';

export interface BusinessToolDeps {
  vexiContext: VexiContextService;
}

/**
 * The same snapshot that gets interpolated into Vexi's system prompt, exposed
 * as callable tools.
 *
 * Redundant only in appearance: the prompt copy is a point-in-time render from
 * the start of the turn, and a long agentic conversation drifts away from it —
 * the user changes something, or simply asks about a section the model has
 * since paraphrased away. These let the model re-read the ground truth instead
 * of reconstructing it from memory, which is where invented figures come from.
 */
export function createBusinessTools({
  vexiContext,
}: BusinessToolDeps): RegisteredTool[] {
  return [
    {
      name: 'get_store_profile',
      access: 'public',
      accessReason:
        'Store identity (name, currency, timezone) every store member already sees in the panel; the agent needs it to read dates and amounts.',
      version: '1',
      domain: 'business',
      readOnly: true,
      description:
        'Muestra los datos básicos del negocio. Úsala para «¿en qué moneda trabajo?» o «¿qué tipo de tienda es esta?», y cuando necesites saber en qué negocio estás operando. No la uses para las cifras del negocio (get_business_snapshot) ni para la configuración detallada (get_store_settings). No tiene requisitos. Devuelve nombre, organización, industrias, tipo de tienda, moneda, zona horaria y la fecha y hora actuales.',
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => {
        const snapshot = await vexiContext.buildSnapshot();
        return JSON.stringify({
          store_profile: snapshot.store_profile,
          current_datetime: snapshot.current_datetime,
        });
      },
    },
    {
      name: 'get_business_snapshot',
      requiredPermissions: ['store:analytics:read'],
      version: '1',
      domain: 'business',
      readOnly: true,
      description:
        'Muestra un resumen amplio del estado del negocio. Úsala para «¿cómo va el negocio?» o «hazme un diagnóstico completo del negocio». No la uses para cifras de hoy (get_sales_report, list_orders) ni para solo los datos de la tienda (get_store_profile). No tiene requisitos. Devuelve los datos del negocio, las métricas del último corte semanal cerrado, los módulos habilitados y el estado de la suscripción. Ojo: las métricas NO son del día de hoy, dilo al presentarlas.',
      parameters: { type: 'object', properties: {}, required: [] },
      handler: async () => {
        const snapshot = await vexiContext.buildSnapshot();
        return JSON.stringify(snapshot);
      },
    },
  ];
}
