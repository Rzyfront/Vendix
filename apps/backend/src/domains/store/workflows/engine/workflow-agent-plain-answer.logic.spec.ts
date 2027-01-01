import { onlyThanks, unbackedAnswer } from './workflow-agent-plain-answer.logic';
import { readsAsClosed } from './workflow-agent-closing.logic';

/** Review r5 of QUI-1547 (M1): with nothing created, only questions, information and courtesy leave. */
const stopped = (text: string) => readsAsClosed(text) ?? unbackedAnswer(text);

describe('QUI-1547 · an answer nothing backs is not sent', () => {
  it.each([
    'Listo, ya lo pasé a cocina.',
    'Perfecto Ana, ya está en cocina.',
    'Listo Ana, te lo enviamos ahora mismo a la Calle 5.',
    'Listo, tus hamburguesas llegan en 40 minutos.',
    'Listo, ya quedaron pedidas tus hamburguesas.',
    'Listo Ana, tu cita queda el martes a las 3 pm. ¡Te esperamos!',
    'Perfecto, queda tu reserva el sábado a las 8 pm.',
    // Others nobody listed.
    'Listo Ana.',
    '¡Perfecto!',
    'Hamburguesas en camino 🚀',
    'Marchando dos hamburguesas.',
    'En 40 minutos te llegan.',
    'Dos hamburguesas clásicas para la Calle 5.',
    'Listo, 2 hamburguesas, $42.000.',
    'Ya despachamos todo, no te preocupes.',
    'No te preocupes, ya lo pasé a cocina.',
    'Ya va para allá.',
    'Te lo llevamos ahora.',
    'Las hamburguesas ya están listas.',
    'Hecho, nos vemos el martes.',
    'Te esperamos el sábado, Ana.',
    'Ya puedes recogerlas.',
    'Listo, ya lo pasé a cocina. ¿Algo más?',
    'Listo, ya está en cocina. ¿Quieres algo de tomar?',
    'Ya lo pasé a cocina, si necesitas algo me escribes.',
    'Dame un momento.',
    'Ya mandé tu orden.',
    'Súper Ana, ya quedó.',
    'Listo, queda para el sábado a las 8.',
    'Sí, ya te lo despachamos.',
    'Ya los pedí.',
    'Ok Ana, salen dos hamburguesas.',
    'Listo Ana, recibimos todo.',
    'Excelente, en un rato te llega.',
    'Vale, lo agendamos.',
  ])('«%s»', (text) => expect(stopped(text)).not.toBeNull());

  it.each([
    '',
    '¡Hola Ana! ¿En qué te puedo ayudar?',
    '¡Hola! Soy el asistente de Tienda Sol. ¿En qué te ayudo?',
    'Sí, la camisa azul talla M cuesta $50.000.',
    '¡Claro! Tenemos hamburguesa clásica a $18.000 y doble a $24.000.',
    'Perfecto, la hamburguesa clásica cuesta $18.000.',
    'Hamburguesa clásica: $18.000\nHamburguesa doble: $24.000',
    'Tenemos estas opciones:\n- Hamburguesa clásica\n- Perro caliente',
    'Abrimos de 8 a. m. a 6 p. m.',
    'Estamos ubicados en la Calle 10 # 5-20.',
    'Aceptamos Nequi, Daviplata y efectivo.',
    'Lo siento, no tenemos pizza.',
    'Lo sentimos, ese producto está agotado.',
    'El domicilio a la Calle 10 cuesta $5.000.',
    'Los domicilios llegan en 40 minutos.',
    'El envío tarda dos días.',
    'Se lava a mano con agua fría.',
    'La talla M es un poco ajustada.',
    'Puedes pedir en https://tienda.vendix.com',
    'Puedes pagar tus compras con tarjeta.',
    'Tu saldo es de $50.000.',
    'No tienes pedidos pendientes.',
    'Con gusto, Ana. ¡Feliz noche!',
    'Gracias por escribirnos. Si necesitas algo me escribes.',
    'Ya registré tus datos.',
    'Te recomiendo la hamburguesa doble, viene con papas.',
    'Te la podemos enviar a domicilio por $5.000.',
    'Apenas confirmes lo paso a cocina.',
    'Para pasarlo a cocina necesito tu dirección.',
    'Anoté 2 hamburguesas. ¿Cuál es tu dirección?',
    'Una persona de la tienda te confirma en un momento.',
    'Sí los tenemos en azul y negro.',
    'Sí enviamos a toda la ciudad.',
    '¡Claro que sí! Abrimos los domingos.',
    'Las hamburguesas vienen con papas y gaseosa.',
    'Cada sesión dura 45 minutos.',
    'Está hecha de algodón.',
    'Nuestro horario es de 8 a 6.',
    'Entiendo. Si cambias de opinión, aquí estamos para ayudarte.',
    '¡Bienvenida a Tienda Sol, Ana! Te cuento que hay promoción.',
    // Review r7 (m3): how the food is made.
    'La hamburguesa doble la preparamos con 200 g de carne de res.',
    'El pan es hecho en casa.',
    'El pan lo horneamos cada mañana.',
  ])('«%s» leaves', (text) => expect(stopped(text)).toBeNull());

  it('agreeing with someone who only says thanks closes nothing', () => {
    expect(onlyThanks('Muchas gracias!')).toBe(true);
    expect(onlyThanks('Gracias, feliz noche')).toBe(true);
    expect(onlyThanks('Sí, 2 hamburguesas, gracias')).toBe(false);
    expect(unbackedAnswer('¡Listo Ana, feliz noche!', true)).toBeNull();
    expect(unbackedAnswer('Listo, ya lo pasé a cocina.', true)).toBe('claims');
  });
});
