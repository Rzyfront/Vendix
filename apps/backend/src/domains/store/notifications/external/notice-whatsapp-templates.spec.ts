import { validateWaTemplate } from '../../customers/crm/templates/whatsapp-templates';
import { CloseNoticeProvider } from '../../cash-registers/close-notice/close-notice.provider';
import { NOTICE_CONFIRMATION_TEMPLATE } from './notice-messages';

describe('plantillas de WhatsApp de los avisos (QUI-1379)', () => {
  const close = new CloseNoticeProvider(...([{}, {}, {}, {}, {}, {}] as unknown as ConstructorParameters<typeof CloseNoticeProvider>));

  it.each([NOTICE_CONFIRMATION_TEMPLATE, close.whatsapp_template])('$name cumple las reglas de Meta', (template) => {
    const design = template.design((kind) => `https://api.demo.co/api/public/notices/${kind}?t=`);
    expect(design.name).toBe(template.name);
    expect(validateWaTemplate(design)).toEqual([]);
  });
});
