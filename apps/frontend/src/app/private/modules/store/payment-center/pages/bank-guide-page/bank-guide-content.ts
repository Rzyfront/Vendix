import type { GuideImageSlug } from '../../components/bank-guide-image/bank-guide-scenes';
import type { MailProvider } from '../../interfaces/bank-guide.interface';

/** Sender domain of Bancolombia alerts (the main one in `SUPPORTED_BANKS`, backend). */
export const BANCOLOMBIA_SENDER_DOMAIN = 'notificacionesbancolombia.com';
/** Visible sender of Nequi notices (`sender_addresses` in `SUPPORTED_BANKS`, backend). */
export const NEQUI_SENDER = 'notificaciones@nequi.com.co';

/** One instruction. `**text**` is shown in bold. */
export interface GuideInstruction {
  text: string;
  image?: GuideImageSlug;
  /** What to copy: the Vendix address or the sender of the bank. */
  copy?: 'address' | 'sender';
  /** Shows the Gmail confirmation, which arrives by itself. */
  gmailCode?: boolean;
  link?: { label: string; url: string };
}

export interface GuideBank {
  /** Text for the filter or rule: who sends the notices. */
  sender: string;
  accountLabel: string;
  alerts: GuideInstruction[];
  /** Shown when the bank has a limitation the store must know. */
  note?: string;
}

/**
 * QUI-1447 · Un banco nuevo se agrega aquí y en `SUPPORTED_BANKS` (backend).
 * De la app del banco solo se escribe lo que se pudo comprobar.
 */
export const GUIDE_BANKS: Record<string, GuideBank> = {
  bancolombia: {
    sender: BANCOLOMBIA_SENDER_DOMAIN,
    accountLabel: 'Número de cuenta',
    alerts: [
      {
        text: 'Entra a la app **Mi Bancolombia** o a la **Sucursal Virtual Personas** y busca **Alertas y notificaciones**. El lugar del menú puede cambiar; si no lo encuentras, la Sucursal Telefónica del banco también las activa.',
        image: 'bank-alerts-app',
      },
      {
        text: 'Inscribe el **correo electrónico** donde quieres recibir los avisos y activa los de **dinero recibido**. El banco puede pedirte la Clave Dinámica.',
        image: 'bank-alerts-web',
      },
      {
        text: `Quedaron activas si, al recibir una transferencia, te llega un correo de **${BANCOLOMBIA_SENDER_DOMAIN}** con el valor y la cuenta.`,
        image: 'bank-mail',
      },
    ],
  },
  nequi: {
    sender: NEQUI_SENDER,
    accountLabel: 'Número de celular de Nequi',
    note: 'Por ahora los avisos de Nequi quedan para que una persona los revise, porque todavía no podemos comprobar su firma.',
    alerts: [
      {
        text: 'Revisa en la app **Nequi** que tu **correo electrónico** esté al día: ahí llegan los avisos.',
        image: 'nequi-profile',
      },
      {
        text: `Está listo si, al recibir dinero, te llega un correo de **${NEQUI_SENDER}**.`,
        image: 'bank-mail',
      },
    ],
  },
};

export const GMAIL_FORWARDING_URL = 'https://mail.google.com/mail/u/0/#settings/fwdandpop';

export const MAIL_GUIDES: Record<MailProvider, GuideInstruction[]> = {
  gmail: [
    {
      text: 'En un computador, abre Gmail con el correo donde llegan los avisos. Entra a **Configuración → Ver toda la configuración → Reenvío y correo POP/IMAP**. Este botón te lleva directo; si tienes varias cuentas, revisa que se abra la correcta.',
      image: 'gmail-settings',
      link: { label: 'Abrir esa página de Gmail', url: GMAIL_FORWARDING_URL },
    },
    {
      text: 'Toca **Agregar una dirección de reenvío**, pega la dirección de Vendix y sigue con **Siguiente**, **Continuar** y **Aceptar**.',
      image: 'gmail-forwarding',
      copy: 'address',
    },
    {
      text: 'Gmail le envía a Vendix un código, y aparece aquí solo. Cópialo, pégalo en Gmail y toca **Verificar**.',
      image: 'gmail-code',
      gmailCode: true,
    },
    {
      text: 'Vuelve a cargar esa página de Gmail. Deja elegido **Inhabilitar el reenvío** y toca **Guardar cambios**. Así no se reenvía todo tu correo.',
      image: 'gmail-disabled',
    },
    {
      text: 'En el buscador de Gmail toca **Mostrar opciones de búsqueda**. En **De** pega este texto y toca **Crear filtro**.',
      image: 'gmail-filter',
      copy: 'sender',
    },
    {
      text: 'Marca **Reenviarlo a** (puede decir «Reenviar»), elige la dirección de Vendix y toca **Crear filtro**. Solo se reenvían los avisos nuevos del banco.',
      image: 'gmail-filter-forward',
    },
  ],
  outlook: [
    {
      text: 'En un computador, abre Outlook con el correo donde llegan los avisos. Entra a **Configuración → Correo → Reglas** y toca **Agregar nueva regla**.',
      image: 'outlook-rules',
      link: { label: 'Abrir las reglas de Outlook', url: 'https://outlook.live.com/mail/0/options/mail/rules' },
    },
    {
      text: 'Ponle un nombre. En **Agregar una condición** elige la que revisa **de quién viene** el correo y pega este texto.',
      image: 'outlook-condition',
      copy: 'sender',
    },
    {
      text: 'En **Agregar una acción** elige **Redirigir a**, pega la dirección de Vendix y toca **Guardar**. **No elijas «Reenviar a»**: cambia el remitente y el aviso no se acepta.',
      image: 'outlook-redirect',
      copy: 'address',
    },
    {
      text: 'Si tu correo es de una empresa con Microsoft 365, el administrador puede tener bloqueado el envío a otros correos. Pídele que lo permita para la dirección de Vendix.',
    },
  ],
  other: [
    {
      text: 'En la configuración de tu correo busca **reglas** o **filtros** y crea una para los correos que vengan de este remitente.',
      copy: 'sender',
    },
    {
      text: 'Como acción elige **redirigir** (no «reenviar») a la dirección de Vendix. Si no aparece esa opción, pídele ayuda a quien maneja tu correo.',
      copy: 'address',
    },
  ],
};

/** `**bold**` text split for the template: odd positions are bold. */
export function boldParts(text: string): string[] {
  return text.split('**');
}

/** Steps for whoever manages the mail, ready to send by WhatsApp. */
export function whatsappSteps(provider: MailProvider, bank: GuideBank, address: string | null): string {
  const steps = MAIL_GUIDES[provider].map((step, i) => {
    const copy = step.copy === 'address' ? address : step.copy === 'sender' ? bank.sender : null;
    return [
      `${i + 1}. ${step.text.replace(/\*\*/g, '*')}`,
      copy ? `Copia esto: ${copy}` : null,
      step.gmailCode ? 'El código me aparece a mí en Vendix: pídemelo cuando llegues aquí.' : null,
      step.link ? step.link.url : null,
    ]
      .filter(Boolean)
      .join('\n');
  });
  return ['Hola, ayúdame a conectar los avisos del banco con Vendix. Son estos pasos:', ...steps].join('\n\n');
}

export function whatsappShareUrl(text: string): string {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}
