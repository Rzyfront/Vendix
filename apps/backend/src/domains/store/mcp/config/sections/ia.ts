import { ajustes, op, type Seccion } from '../mcp-config.types';

export const ia: Seccion = {
  id: 'ia',
  label: 'Inteligencia artificial',
  ajustes: {
    vex: ajustes('vex', 'Vex', {
      enabled: 'Vex, tu asistente en el panel',
      floating_avatar: 'Mostrarlo en todas las pantallas',
    }, { administra: true }),
    vex_whatsapp: {
      label: 'Vex por WhatsApp',
      lee: 'GET store/vendix-whatsapp/store',
      ve: { assistant_available: 'Disponible' },
      cambios: {
        editar: op('PATCH store/vendix-whatsapp/store/assistant', 'Cambiar Vex por WhatsApp', {
          enabled: { label: 'Vex por WhatsApp', de: 'assistant_enabled' },
        }),
      },
    },
    aprobar_por_whatsapp: {
      label: 'Aprobar cambios por WhatsApp',
      lee: 'GET store/vendix-whatsapp/store',
      ve: { approvals_available: 'Disponible' },
      cambios: {
        editar: op(
          'PATCH store/vendix-whatsapp/store/approvals',
          'Cambiar las aprobaciones por WhatsApp',
          { enabled: { label: 'Aprobar por WhatsApp', de: 'approvals_enabled' } },
        ),
      },
    },
    vexi: ajustes('vexi', 'Vexi en el panel', { enabled: 'Vexi en el panel' }, { administra: true }),
    vexi_clientes: ajustes('vexi_public', 'Vexi para clientes', {
      enabled: 'Vexi atiende a tus clientes',
    }, { administra: true }),
    voz: ajustes('voice', 'Voz de la tienda', {
      default_mode: 'Voz que usan todos los equipos',
    }, { administra: true }),
    memoria: {
      label: 'Lo que Vex recuerda de tu tienda',
      lee: 'GET store/ai-agents/memory',
      en: 'items',
      nombre: ['content'],
      cambios: {
        crear: op('POST store/ai-agents/memory', 'Guardar en la memoria de Vex', {
          content: 'Qué recuerda',
        }),
        editar: op('PATCH store/ai-agents/memory/:id', 'Cambiar en la memoria de Vex', {
          content: 'Qué recuerda',
        }),
        eliminar: op('DELETE store/ai-agents/memory/:id', 'Borrar de la memoria de Vex'),
      },
    },
    estado: {
      label: 'Estado de los agentes',
      lee: 'GET store/ai-agents/status',
      en: 'agents',
      clave: 'agent_key',
      nombre: ['label'],
      ve: {
        state: 'Estado',
        plan_includes: 'Lo incluye el plan',
        store_enabled: 'Encendido en la tienda',
      },
    },
  },
  en_el_panel: {
    'Crear agentes y cambiar sus instrucciones, horario o herramientas':
      'Vendix no tiene esos ajustes: los agentes son Vex y Vexi, y usan los permisos de cada persona. Lo que Vex debe tener en cuenta de la tienda se escribe en `memoria`.',
    'Voz de un equipo': 'Se guarda en ese navegador: se cambia desde ese equipo.',
    'Conversaciones e historial': 'Son conversaciones de las personas: se ven en Inteligencia artificial › Uso e historial.',
  },
};
