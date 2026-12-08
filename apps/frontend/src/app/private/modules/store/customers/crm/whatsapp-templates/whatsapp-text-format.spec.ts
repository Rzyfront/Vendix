import { parseWaFormatting } from './whatsapp-text-format';

describe('parseWaFormatting (QUI-1199 r4 H8)', () => {
  it('splits bold, italic, strikethrough and monospace like WhatsApp, without the markers', () => {
    expect(parseWaFormatting('Hola *Ana*, tu _pedido_ ~viejo~ ```ABC-1```.')).toEqual([
      { text: 'Hola ' },
      { bold: true, text: 'Ana' },
      { text: ', tu ' },
      { italic: true, text: 'pedido' },
      { text: ' ' },
      { strike: true, text: 'viejo' },
      { text: ' ' },
      { mono: true, text: 'ABC-1' },
      { text: '.' },
    ]);
  });

  it('nests styles and leaves monospace content as is', () => {
    expect(parseWaFormatting('*_ya_ casi*')).toEqual([
      { bold: true, italic: true, text: 'ya' },
      { bold: true, text: ' casi' },
    ]);
    expect(parseWaFormatting('```*no*```')).toEqual([{ mono: true, text: '*no*' }]);
  });

  it('keeps markers that WhatsApp does not format: glued to a word, around spaces or across lines', () => {
    expect(parseWaFormatting('2*3*4')).toEqual([{ text: '2*3*4' }]);
    expect(parseWaFormatting('* nada *')).toEqual([{ text: '* nada *' }]);
    expect(parseWaFormatting('*uno\ndos*')).toEqual([{ text: '*uno\ndos*' }]);
    expect(parseWaFormatting('')).toEqual([]);
  });
});
