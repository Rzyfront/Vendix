/**
 * QUI-1199 (r4 H8) · WhatsApp's text formatting, as the phone shows it:
 * `*negrita*`, `_cursiva_`, `~tachado~` and ```` ```monoespaciado``` ````.
 *
 * A pure parser into styled segments that the preview paints with `@for`
 * (never `innerHTML`): the text of a template is the store's, and the preview
 * must not turn it into markup. Same rules as WhatsApp: a marker opens before
 * a non-space and closes after one, on the same line, and is not glued to a
 * letter or digit (`2*3*4` stays as typed); bold, italic and strikethrough
 * nest; monospace shows its content as is.
 */
export interface WaTextSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  mono?: boolean;
}

type WaTextStyle = Omit<WaTextSegment, 'text'>;

const STYLE_OF: Record<string, keyof WaTextStyle> = { '*': 'bold', _: 'italic', '~': 'strike' };

const FORMAT = /```([\s\S]+?)```|(?<![\p{L}\p{N}])([*_~])(?=\S)([^\n]*?\S)\2(?![\p{L}\p{N}])/u;

export function parseWaFormatting(text: string, style: WaTextStyle = {}): WaTextSegment[] {
  const segments: WaTextSegment[] = [];
  let rest = text;
  while (rest) {
    const match = FORMAT.exec(rest);
    if (!match) {
      segments.push({ ...style, text: rest });
      break;
    }
    if (match.index > 0) segments.push({ ...style, text: rest.slice(0, match.index) });
    if (match[1] !== undefined) {
      segments.push({ ...style, mono: true, text: match[1] });
    } else {
      segments.push(...parseWaFormatting(match[3], { ...style, [STYLE_OF[match[2]]]: true }));
    }
    rest = rest.slice(match.index + match[0].length);
  }
  return segments;
}
