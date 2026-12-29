import {
  COMMUNITY_TEXT_PROBLEMS as PROBLEM,
  cleanCommunityText,
  communityTextProblem,
  excerpt,
  mentionsFullName,
  readCommunityText,
} from './community-text';

describe('Filtro de comentarios y preguntas (QUI-1503)', () => {
  const problem = (text: string) => communityTextProblem(cleanCommunityText(text));

  it.each([
    'Muy clara la parte de dividir la cuenta.',
    '¿Puedo pasar un pedido de una mesa a otra?',
    'La vi 3 veces y tardé 10 minutos.',
    'El total era $ 1.250.000 y cobré 80.000 pesos.',
    'Cobré 12500000 pesos el 29/12/2026 a las 8:00.',
    'Vendí $ 1.250.000,50 y luego $12345.67.',
    'La meta era $ 120.000.000.',
    'La meta es de 10.000.000 de pesos.',
    'Vendí 1.250.000 en el día.',
    'La meta es de 10.000.000 este mes.',
    'Cobré 50.000 30.000 y 20.000.',
    'Cobré $ 50.000 30.000 y 20.000 pesos.',
    'Cobré $ 1.250.000 3 veces.',
    'En la mesa 12 80.000 pesos.',
    'Entre 1,250,000 y 2,000,000 al mes.',
    'De $ 35.000-45.000 por mesa.',
    'Muy buena.me gustó.la vi dos veces.es corta',
    'Uno o dos ejemplos más y queda perfecta.',
    'Me gustó <3',
    'Si la base < 100 no cuadra, ¿qué hago?',
    'En ese punto como que me perdí.',
    'Vendí una arroba de papa en la caja 4.',
    'Fácil.Me gustó mucho.Es corta.',
    'La mesa 12, la 13 y la 14.',
    'Abrí la caja.Menú y luego cobrar.',
    'La página es clara.Me gustó mucho.',
    'Sirve para la compra . Como dice, es fácil.',
    '👩‍🍳 ¡Excelente!',
  ])('deja pasar: %s', (text) => {
    expect(problem(text)).toBeNull();
  });

  it.each([
    ['escríbeme a persona@example.com', PROBLEM.email],
    ['persona @ example . com', PROBLEM.email],
    ['persona arroba example punto com', PROBLEM.email],
    ['persona(at)example.com', PROBLEM.email],
    ['sígueme en @persona.demo', PROBLEM.email],
    ['ｐｅｒｓｏｎａ＠ｅｘａｍｐｌｅ', PROBLEM.email],
    ['mira https://example.com/x', PROBLEM.link],
    ['mira example.com', PROBLEM.link],
    ['entra a www.example', PROBLEM.link],
    ['wa.me/abc', PROBLEM.link],
    ['example punto com', PROBLEM.link],
    ['mira example.link', PROBLEM.link],
    ['sígueme en example.me', PROBLEM.link],
    ['sígueme en example.me para ver más', PROBLEM.link],
    ['example.la, ahí está', PROBLEM.link],
    ['entra a example.club', PROBLEM.link],
    ['example.tv', PROBLEM.link],
    ['example.page', PROBLEM.link],
    ['youtu.be', PROBLEM.link],
    ['mi página es example.me y vendo ropa', PROBLEM.link],
    ['nuestra tienda está en example.la y abre hoy', PROBLEM.link],
    ['compra en example.me hoy', PROBLEM.link],
    ['mira example.mx', PROBLEM.link],
    ['visita example.ai', PROBLEM.link],
    ['example.pe', PROBLEM.link],
    ['example.us', PROBLEM.link],
    ['example.menu', PROBLEM.link],
    ['entra a example.menu y pide', PROBLEM.link],
    ['example . com', PROBLEM.link],
    ['example.vip', PROBLEM.link],
    ['example.top', PROBLEM.link],
    ['example.pro', PROBLEM.link],
    ['example.gt', PROBLEM.link],
    ['exam\u200bple.c\u200bom', PROBLEM.link],
    ['llámame al 300 000 0000', PROBLEM.number],
    ['+57 (300) 000-00-00', PROBLEM.number],
    ['3.0.0.0.0.0.0.0.0.0', PROBLEM.number],
    ['300\u200b0000\u200b000', PROBLEM.number],
    ['３０００００００００', PROBLEM.number],
    ['tres cero cero cero cero cero cero cero cero cero', PROBLEM.number],
    ['1.000.000.001', PROBLEM.number],
    ['mi cel $ 300.000.0000', PROBLEM.number],
    ['$ 3.000.000.000', PROBLEM.number],
    ['3000000000 pesos', PROBLEM.number],
    ['300 000 0000 pesos', PROBLEM.number],
    ['300 000 0000 de pesos', PROBLEM.number],
    ['$300000 0000', PROBLEM.number],
    ['$3000 000000', PROBLEM.number],
    ['$300.000 0000', PROBLEM.number],
    ['300.000 0000', PROBLEM.number],
    ['300 000.000 0', PROBLEM.number],
    ['mi documento 10.001.001', PROBLEM.number],
    ['cc 1.000.000.001 pesos', PROBLEM.number],
    ['cc 10.001.000 pesos', PROBLEM.number],
    ['mi cédula es 10001', PROBLEM.number],
    ['C.C. 10.001', PROBLEM.number],
    ['pasaporte XX00001', PROBLEM.number],
    ['<b>hola</b>', PROBLEM.html],
    ['<img src=x onerror=alert(1)>', PROBLEM.html],
    ['<script', PROBLEM.html],
    ['&lt;b&gt;', PROBLEM.html],
    [' \u200b\n ', PROBLEM.empty],
  ])('rechaza y explica: %s', (text, expected) => {
    expect(problem(text)).toBe(expected);
  });

  it('no deja salir el nombre y apellido de quien escribe, y sí una palabra parecida', () => {
    const person = { first_name: 'Rosa María', last_name: 'Demo Prueba' };
    for (const text of ['Soy Rosa Demo', 'soy ROSA MARIA DEMO PRUEBA', 'Att: Rosa  Démo.'])
      expect(communityTextProblem(text, person)).toBe(PROBLEM.name);
    expect(communityTextProblem('El botón rosa de la demo', person)).toBeNull();
    expect(mentionsFullName('Rosa', { first_name: 'Rosa', last_name: null })).toBe(false);
  });

  it('limpia sin cambiar lo que se quiso decir', () => {
    expect(cleanCommunityText('  Hola\t a \u202etodos\r\n\r\n\r\n\r\nbien\u0000 ')).toBe(
      'Hola a todos\n\nbien',
    );
    expect(excerpt('una\nlínea')).toBe('una línea');
    expect(excerpt('a'.repeat(200))).toHaveLength(140);
  });

  it('mide después de limpiar y lanza la frase', () => {
    expect(readCommunityText(` ${'a'.repeat(5)} `, 5)).toBe('aaaaa');
    expect(() => readCommunityText('aaaaaa', 5)).toThrow(
      'Es muy largo: puedes escribir hasta 5 caracteres.',
    );
  });
});
