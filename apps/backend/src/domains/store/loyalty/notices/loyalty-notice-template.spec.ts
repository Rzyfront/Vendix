import { noticeTemplateProblem } from './loyalty-notice-messages.service';

const BODY = 'Hola {{1}}: {{2}} ';
const template = (...components: object[]) => ({
  status: 'APPROVED', category: 'MARKETING', is_active: true, header_media: null, components: components as never,
});
const body = (text: string) => ({ type: 'BODY', text: BODY + text });

/** QUI-1492 §11.3 — el mensaje dice cómo darse de baja. */
describe('Plantilla de WhatsApp de los avisos', () => {
  it.each([
    ['en el texto', [body('Responde BAJA para no recibir más.')]],
    ['en minúsculas', [body('Si no quieres más avisos, responde «baja».')]],
    ['en el pie', [body('Gracias.'), { type: 'FOOTER', text: 'Escribe SALIR para no recibir más' }]],
    ['con el botón de Meta', [body('Gracias.'), { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Detener promociones' }] }]],
  ])('sirve si lo dice %s', (_where, components) => {
    expect(noticeTemplateProblem(template(...components))).toBeNull();
  });

  it.each([[body('Gracias.')], [body('Aprovecha la baja de precios.')]])('no sirve si no lo dice', (component) => {
    expect(noticeTemplateProblem(template(component))).toMatch(/Responde BAJA/);
  });
});
