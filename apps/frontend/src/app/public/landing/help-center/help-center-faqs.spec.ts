import { HELP_CENTER_FAQS } from './help-center.component';

describe('HELP_CENTER_FAQS (QUI-1027)', () => {
  it('ninguna pregunta frecuente usa el nombre viejo «planilla»', () => {
    const conPlanilla = HELP_CENTER_FAQS.filter((faq) =>
      `${faq.question} ${faq.answer}`.toLowerCase().includes('planilla'),
    ).map((faq) => faq.id);

    expect(conPlanilla).toEqual([]);
  });

  it('la respuesta de envíos masivos menciona «rutas»', () => {
    const envios = HELP_CENTER_FAQS.find((faq) => faq.id === 'ship-2');

    expect(envios?.question).toBe('¿Puedo hacer envíos masivos?');
    expect(envios?.answer).toContain('agrúpalas en rutas.');
  });

  it('la pregunta de internet responde honesto: se necesita conexión (claim C06)', () => {
    const internet = HELP_CENTER_FAQS.find((faq) => faq.id === 'bill-7');

    expect(internet?.question).toBe('¿Vendix funciona sin internet?');
    expect(internet?.answer.startsWith('No.')).toBe(true);
    expect(internet?.answer).not.toMatch(/offline|sin conexi[oó]n|sincroniza/i);
  });
});
