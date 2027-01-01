import { ajustes, leido, op, type Seccion } from '../mcp-config.types';

export const conectores: Seccion = {
  id: 'conectores',
  label: 'Conectores',
  ajustes: {
    whatsapp: {
      label: 'WhatsApp de la tienda',
      lee: 'GET store/integrations/channels/whatsapp',
      ve: {
        status: 'Estado',
        display_phone_number: 'Número',
        verified_name: 'Nombre verificado',
      },
      personal: true,
      cambios: {
        desconectar: op(
          'POST store/integrations/channels/whatsapp/disconnect',
          'Desconectar el WhatsApp de la tienda',
          undefined,
          { aviso: 'La tienda deja de recibir y enviar mensajes por ese número.' },
        ),
      },
    },
    sms: {
      label: 'Mensajes de texto (SMS)',
      lee: 'GET store/integrations/channels',
      en: 'sms',
      ve: { status: 'Estado' },
      cambios: {
        editar: op(
          'PUT store/integrations/channels/sms',
          'Cambiar los mensajes de texto',
          {
            enabled: 'Enviar mensajes de texto',
            sender_id: 'Remitente',
            monthly_spend_limit: leido('Tope de gasto del mes (USD)', 'spend.limit'),
          },
          { completo: true },
        ),
      },
    },
    correo: {
      label: 'Correo de la tienda',
      lee: 'GET store/integrations/channels',
      en: 'email',
      ve: { status: 'Estado' },
      cambios: {
        editar: op(
          'PUT store/integrations/channels/email',
          'Cambiar el correo de la tienda',
          {
            enabled: 'Enviar correos',
            from_name: 'Nombre del remitente',
            reply_to: 'A dónde responden los clientes',
          },
          { completo: true },
        ),
      },
    },
    correo_bandeja: ajustes('crm', 'Correo de la Bandeja', {
      email_replies_to_inbox: 'Las respuestas por correo llegan a la Bandeja',
    }),
    pasarelas: {
      label: 'Pasarelas de pago',
      lee: 'GET store/payment-connectors',
      clave: 'gateway',
      nombre: ['label'],
      ve: {
        status: 'Estado',
        problem: 'Problema',
        environment: 'Ambiente',
        method_enabled: 'Se puede cobrar con ella',
      },
      cambios: {
        desconectar: op(
          'DELETE store/payment-connectors/:gateway',
          'Desconectar la pasarela',
          undefined,
          { aviso: 'Se deja de cobrar con ella y se borran sus llaves de Vendix.' },
        ),
      },
      nota: 'Para encender o apagar el cobro sin desconectar, usa Pagos, ajuste `metodos_pago`.',
    },
  },
  en_el_panel: {
    'Conectar WhatsApp y redes':
      'Se inicia sesión en Meta y se acepta el permiso: Conectores › WhatsApp y redes.',
    'Conectar una pasarela o cambiar sus llaves':
      'Son secretos: la persona las escribe en Conectores › Pagos.',
    'Conexiones de inteligencia artificial':
      'Una IA no crea, cambia ni revoca sus propios accesos. La persona las maneja en Conectores › Inteligencia artificial, también si solo consultan o proponen cambios. vendix_mi_conexion dice qué permite esta.',
    'Llaves de la API': 'Son secretos: se crean en el panel.',
  },
};
