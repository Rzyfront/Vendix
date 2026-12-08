/**
 * QUI-1199 (r1 H6, D92) · Composed print HTML -> PDF with the existing pdfkit
 * engine.
 *
 * The print composer only emits HTML. The editor's "Descargar PDF" needs the
 * SAME draft and sample data as the preview in a real file, and the pdfkit
 * builders of the module only draw real documents by id. This renders the
 * subset of HTML/CSS the composer writes (blocks, inline runs, `<br>`,
 * tables, `display:flex` rows, borders, data-URL images, class and inline styles, `@media` and
 * `@page` ignored) at the paper's geometry: a roll takes the measured height of
 * its content, a sheet paginates.
 *
 * Pure (no Nest dependencies). Remote images are never downloaded: the caller
 * inlines the store's own images as data URLs; any other image is left out.
 */
import { PDFDocument } from '@common/pdf/pdfkit';

const MM = 72 / 25.4;
/** Probe height of the measuring pass of a roll: tall enough never to break a page. */
const ROLL_PROBE_HEIGHT = 40000;

export interface HtmlPdfGeometry {
  width_mm: number;
  /** Sheets only (a roll takes the height of its content). */
  height_mm?: number | null;
  is_roll: boolean;
  margins_mm: { top: number; right: number; bottom: number; left: number };
}

export interface HtmlPdfOptions {
  /** Keep streams readable (specs). */
  compress?: boolean;
}

interface Node {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
  text?: string;
}

interface Border {
  width: number;
  dash: 'solid' | 'dashed' | 'dotted';
  color: string;
}

interface Style {
  size: number;
  bold: boolean;
  italic: boolean;
  align: 'left' | 'center' | 'right' | 'justify';
  color: string;
  upper: boolean;
  lh: number;
  preWrap: boolean;
  display: 'block' | 'inline' | 'none';
  mt: number;
  mb: number;
  pt: number;
  pb: number;
  bt: Border | null;
  bb: Border | null;
  width: string | null;
  maxW: number | null;
  maxH: number | null;
  /** `display: flex` container (a row unless `flexColumn`). */
  flex: boolean;
  flexColumn: boolean;
  justify: 'flex-start' | 'center' | 'flex-end' | 'space-between' | 'space-around';
  alignItems: 'stretch' | 'flex-start' | 'center' | 'flex-end';
  gap: number;
  /** `flex-grow` of this node as a flex item (null = does not grow). */
  grow: number | null;
}

interface Rule {
  tag: string | null;
  cls: string | null;
  decl: Record<string, string>;
  order: number;
}

const VOID = new Set(['br', 'img', 'meta', 'hr', 'input', 'link']);
const BLOCK = new Set([
  'div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'header', 'footer',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'pre', 'blockquote', 'body', 'html', 'center', 'tr',
]);
const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', bull: '•',
  ndash: '–', mdash: '—', iexcl: '¡', iquest: '¿',
};

function decode(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name] ?? whole;
  });
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of raw.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function parseHtml(html: string): { root: Node; css: string } {
  let css = '';
  const source = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style[^>]*>([\s\S]*?)<\/style>/gi, (_, body: string) => {
      css += `${body}\n`;
      return '';
    })
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<!doctype[^>]*>/gi, '');
  const root: Node = { tag: 'root', attrs: {}, children: [] };
  const stack: Node[] = [root];
  const token = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)|</g;
  for (const m of source.matchAll(token)) {
    const top = stack[stack.length - 1];
    if (m[4] !== undefined) {
      top.children.push({ tag: '#text', attrs: {}, children: [], text: decode(m[4]) });
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      if (m[1]) {
        const at = stack.map((n) => n.tag).lastIndexOf(tag);
        if (at > 0) stack.length = at;
      } else {
        const node: Node = { tag, attrs: parseAttrs(m[3] ?? ''), children: [] };
        top.children.push(node);
        if (!VOID.has(tag) && !/\/\s*$/.test(m[3] ?? '')) stack.push(node);
      }
    }
  }
  return { root, css };
}

function parseDeclarations(body: string): Record<string, string> {
  const decl: Record<string, string> = {};
  for (const part of body.split(';')) {
    const at = part.indexOf(':');
    if (at < 1) continue;
    decl[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).replace(/!important/i, '').trim();
  }
  return decl;
}

function parseCss(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: Rule[] = [];
  let i = 0;
  let order = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i += 1;
    } else if (text[i] === '@') {
      const open = text.indexOf('{', i);
      const semi = text.indexOf(';', i);
      if (open === -1 || (semi !== -1 && semi < open)) {
        i = semi === -1 ? text.length : semi + 1;
        continue;
      }
      let depth = 0;
      for (i = open; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}' && (depth -= 1) === 0) break;
      }
      i += 1;
    } else {
      const open = text.indexOf('{', i);
      const close = text.indexOf('}', open);
      if (open === -1 || close === -1) break;
      const decl = parseDeclarations(text.slice(open + 1, close));
      for (const selector of text.slice(i, open).split(',')) {
        const simple = /^([a-z][a-z0-9]*)?(?:\.([\w-]+))?$/i.exec(selector.trim());
        if (simple && (simple[1] || simple[2])) {
          rules.push({ tag: simple[1]?.toLowerCase() ?? null, cls: simple[2] ?? null, decl, order: (order += 1) });
        }
      }
      i = close + 1;
    }
  }
  return rules;
}

function length(value: string, parent: number): number | null {
  const m = /^(-?[\d.]+)(pt|px|em|rem|%|mm)?$/.exec(value.trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  switch (m[2]) {
    case 'pt': return n;
    case 'px': return n * 0.75;
    case 'mm': return n * MM;
    case 'em': return n * parent;
    case 'rem': return n * 12;
    case '%': return (n / 100) * parent;
    default: return n;
  }
}

function parseBorder(value: string): Border | null {
  if (!value || /\bnone\b/.test(value) || !/[1-9]/.test(value)) return null;
  const width = length(/(-?[\d.]+(?:px|pt)?)/.exec(value)?.[1] ?? '1px', 12) ?? 0.75;
  const dash = /dashed/.test(value) ? 'dashed' : /dotted/.test(value) ? 'dotted' : 'solid';
  const color = /#[0-9a-f]{3,6}\b/i.exec(value)?.[0] ?? '#000000';
  return { width: Math.max(0.4, width), dash, color };
}

function spacing(value: string): [number, number] {
  const parts = value.trim().split(/\s+/).map((p) => length(p, 12) ?? 0);
  if (parts.length === 1) return [parts[0], parts[0]];
  return [parts[0], parts.length >= 3 ? parts[2] : parts[0]];
}

const ROOT_STYLE: Style = {
  size: 8.5, bold: false, italic: false, align: 'left', color: '#000000', upper: false, lh: 1.3,
  preWrap: false, display: 'block', mt: 0, mb: 0, pt: 0, pb: 0, bt: null, bb: null, width: null,
  maxW: null, maxH: null, flex: false, flexColumn: false, justify: 'flex-start', alignItems: 'stretch',
  gap: 0, grow: null,
};

function applyDeclarations(style: Style, decl: Record<string, string>, parent: Style): void {
  for (const [prop, value] of Object.entries(decl)) {
    switch (prop) {
      case 'font-size': { const n = length(value, parent.size); if (n && n > 0) style.size = n; break; }
      case 'font-weight': style.bold = /bold|^[6-9]00$/.test(value); break;
      case 'font-style': style.italic = /italic|oblique/.test(value); break;
      case 'text-align': if (/^(left|center|right|justify)$/.test(value)) style.align = value as Style['align']; break;
      case 'color': if (/^#[0-9a-f]{3,6}$/i.test(value)) style.color = value; break;
      case 'text-transform': style.upper = value === 'uppercase'; break;
      case 'line-height': { const n = Number(value); if (Number.isFinite(n) && n > 0) style.lh = n; break; }
      case 'white-space': style.preWrap = /pre/.test(value); break;
      case 'display':
        style.display = value === 'none' ? 'none' : /^inline(-block)?$/.test(value) ? 'inline' : 'block';
        style.flex = /^(inline-)?flex$/.test(value);
        break;
      case 'flex-direction': style.flexColumn = /^column/.test(value); break;
      case 'justify-content':
        if (/^(flex-start|center|flex-end|space-between|space-around)$/.test(value)) style.justify = value as Style['justify'];
        else if (value === 'start' || value === 'left') style.justify = 'flex-start';
        else if (value === 'end' || value === 'right') style.justify = 'flex-end';
        break;
      case 'align-items':
        if (/^(stretch|flex-start|center|flex-end)$/.test(value)) style.alignItems = value as Style['alignItems'];
        else if (value === 'start') style.alignItems = 'flex-start';
        else if (value === 'end') style.alignItems = 'flex-end';
        break;
      case 'gap':
      case 'column-gap': style.gap = length(value.split(/\s+/).pop() ?? '', style.size) ?? 0; break;
      case 'flex': {
        const first = value.trim().split(/\s+/)[0];
        const n = Number(first);
        style.grow = value.trim() === 'none' ? null : Number.isFinite(n) ? (n > 0 ? n : null) : 1;
        break;
      }
      case 'flex-grow': { const n = Number(value); style.grow = Number.isFinite(n) && n > 0 ? n : null; break; }
      case 'margin': { const [t, b] = spacing(value); style.mt = t; style.mb = b; break; }
      case 'margin-top': style.mt = length(value, style.size) ?? 0; break;
      case 'margin-bottom': style.mb = length(value, style.size) ?? 0; break;
      case 'padding': { const [t, b] = spacing(value); style.pt = t; style.pb = b; break; }
      case 'padding-top': style.pt = length(value, style.size) ?? 0; break;
      case 'padding-bottom': style.pb = length(value, style.size) ?? 0; break;
      case 'border-top': style.bt = parseBorder(value); break;
      case 'border-bottom': style.bb = parseBorder(value); break;
      case 'width': style.width = value; break;
      case 'max-width': style.maxW = /%/.test(value) ? null : length(value, 0); break;
      case 'max-height': style.maxH = /%/.test(value) ? null : length(value, 0); break;
      default: break;
    }
  }
}

const UA: Record<string, Record<string, string>> = {
  h1: { 'font-size': '1.3em', 'font-weight': 'bold' },
  h2: { 'font-size': '1.2em', 'font-weight': 'bold' },
  h3: { 'font-size': '1.1em', 'font-weight': 'bold' },
  small: { 'font-size': '0.85em' },
  th: { 'font-weight': 'bold' },
  strong: { 'font-weight': 'bold' },
  b: { 'font-weight': 'bold' },
  em: { 'font-style': 'italic' },
  i: { 'font-style': 'italic' },
};

function inlineStyle(raw: string | undefined): Record<string, string> {
  return raw ? parseDeclarations(raw) : {};
}

function computeStyle(node: Node, parent: Style, rules: Rule[]): Style {
  const style: Style = {
    ...parent,
    mt: 0, mb: 0, pt: 0, pb: 0, bt: null, bb: null, width: null, maxW: null, maxH: null,
    flex: false, flexColumn: false, justify: 'flex-start', alignItems: 'stretch', gap: 0, grow: null,
    display: BLOCK.has(node.tag) || node.tag === 'table' || node.tag === 'hr' ? 'block' : 'inline',
  };
  if (UA[node.tag]) applyDeclarations(style, UA[node.tag], parent);
  const classes = (node.attrs.class ?? '').split(/\s+/).filter(Boolean);
  const matching = rules
    .filter((r) => (!r.tag || r.tag === node.tag) && (!r.cls || classes.includes(r.cls)))
    .sort((a, b) => (a.cls ? 100 : 1) + a.order / 1e6 - ((b.cls ? 100 : 1) + b.order / 1e6));
  for (const rule of matching) applyDeclarations(style, rule.decl, parent);
  applyDeclarations(style, inlineStyle(node.attrs.style), parent);
  return style;
}

interface Run {
  text: string;
  style: Style;
}
interface ImageItem {
  image: { buffer: Buffer; width: number; height: number };
  style: Style;
}
type Line = Array<Run | ImageItem>;

const isImage = (item: Run | ImageItem): item is ImageItem => 'image' in item;

class Renderer {
  constructor(
    private readonly doc: PDFKit.PDFDocument,
    private readonly rules: Rule[],
    private readonly draw: boolean,
    private readonly pageTop: number,
    private readonly pageBottom: number,
    private readonly paginate: boolean,
  ) {}

  /** Lowest y reached; the measuring pass of a roll reads it. */
  maxY = 0;

  private ensure(y: number, height: number): number {
    if (this.paginate && this.draw && y + height > this.pageBottom && y > this.pageTop) {
      this.doc.addPage();
      return this.pageTop;
    }
    return y;
  }

  private setFont(style: Style): number {
    this.doc.font(style.bold ? (style.italic ? 'Helvetica-BoldOblique' : 'Helvetica-Bold') : style.italic ? 'Helvetica-Oblique' : 'Helvetica');
    this.doc.fontSize(style.size);
    return Math.max(0, style.size * style.lh - this.doc.currentLineHeight(false));
  }

  private border(border: Border, x: number, y: number, w: number): void {
    if (!this.draw) return;
    this.doc.save().lineWidth(border.width).strokeColor(border.color);
    if (border.dash === 'dashed') this.doc.dash(2.5, { space: 2 });
    if (border.dash === 'dotted') this.doc.dash(0.8, { space: 1.6 });
    this.doc.moveTo(x, y).lineTo(x + w, y).stroke().restore();
  }

  private collectInline(node: Node, style: Style, lines: Line[]): void {
    for (const child of node.children) {
      if (child.tag === '#text') {
        this.pushText(child.text ?? '', style, lines);
      } else if (child.tag === 'br') {
        lines.push([]);
      } else if (child.tag === 'img') {
        this.pushImage(child, computeStyle(child, style, this.rules), lines);
      } else {
        const cs = computeStyle(child, style, this.rules);
        if (cs.display !== 'none') this.collectInline(child, cs, lines);
      }
    }
  }

  private pushText(raw: string, style: Style, lines: Line[]): void {
    let text = style.preWrap ? raw : raw.replace(/\s+/g, ' ');
    if (style.upper) text = text.toUpperCase();
    if (text === '') return;
    lines[lines.length - 1].push({ text, style });
  }

  private pushImage(node: Node, style: Style, lines: Line[]): void {
    const m = /^data:image\/(png|jpe?g);base64,(.+)$/i.exec(node.attrs.src ?? '');
    if (!m) return;
    try {
      const buffer = Buffer.from(m[2], 'base64');
      const opened = (this.doc as unknown as { openImage(src: Buffer): { width: number; height: number } }).openImage(buffer);
      lines.push([{ image: { buffer, width: opened.width, height: opened.height }, style }], []);
    } catch {
      // An unreadable image is left out, never fails the file.
    }
  }

  /** Lays out the children of a block at (x, y) with width w and returns the new y. */
  blockChildren(node: Node, style: Style, x: number, startY: number, w: number): number {
    let y = startY;
    let lines: Line[] = [[]];
    const flush = () => {
      y = this.paragraph(lines, style, x, y, w);
      lines = [[]];
    };
    for (const child of node.children) {
      if (child.tag === '#text') {
        this.pushText(child.text ?? '', style, lines);
      } else if (child.tag === 'br') {
        lines.push([]);
      } else if (child.tag === 'img') {
        this.pushImage(child, computeStyle(child, style, this.rules), lines);
      } else {
        const cs = computeStyle(child, style, this.rules);
        if (cs.display === 'none') continue;
        if (cs.display === 'inline') {
          this.collectInline(child, cs, lines);
        } else {
          flush();
          y = this.block(child, cs, x, y, w);
        }
      }
    }
    flush();
    return y;
  }

  private paragraph(lines: Line[], parent: Style, x: number, startY: number, w: number): number {
    let y = startY;
    for (const line of lines) {
      const items = line.filter((i) => isImage(i) || i.text.trim() !== '' || parent.preWrap);
      if (!items.length) continue;
      const image = items.find(isImage);
      if (image) {
        const maxW = Math.min(image.style.maxW ?? w, w);
        const maxH = image.style.maxH ?? 60;
        const scale = Math.min(maxW / image.image.width, maxH / image.image.height, 1);
        const iw = image.image.width * scale;
        const ih = image.image.height * scale;
        y = this.ensure(y, ih);
        if (this.draw) {
          const offset = parent.align === 'center' ? (w - iw) / 2 : parent.align === 'right' ? w - iw : 0;
          this.doc.image(image.image.buffer, x + offset, y, { width: iw, height: ih });
        }
        y += ih + 2;
        this.maxY = Math.max(this.maxY, y);
        continue;
      }
      const runs = items as Run[];
      runs[0] = { ...runs[0], text: parent.preWrap ? runs[0].text : runs[0].text.replace(/^\s+/, '') };
      const last = runs.length - 1;
      runs[last] = { ...runs[last], text: parent.preWrap ? runs[last].text : runs[last].text.replace(/\s+$/, '') };
      const dominant = runs.reduce((a, r) => (r.style.size > a.style.size ? r : a), runs[0]).style;
      const gap = this.setFont(dominant);
      const full = runs.map((r) => r.text).join('');
      const height = this.doc.heightOfString(full, { width: w, align: dominant.align, lineGap: gap });
      y = this.ensure(y, height);
      if (this.draw) {
        runs.forEach((run, index) => {
          const g = this.setFont(run.style);
          this.doc.fillColor(run.style.color).text(run.text, x, y, {
            width: w,
            align: run.style.align,
            lineGap: g,
            continued: index < last,
          });
        });
      }
      y += height;
      this.maxY = Math.max(this.maxY, y);
    }
    return y;
  }

  block(node: Node, style: Style, x: number, startY: number, w: number): number {
    if (node.tag === 'table') return this.table(node, style, x, startY, w);
    let y = startY + style.mt;
    if (node.tag === 'hr') {
      this.border({ width: 0.5, dash: 'solid', color: '#000000' }, x, y + 2, w);
      return y + 4 + style.mb;
    }
    if (style.bt) {
      this.border(style.bt, x, y, w);
      y += style.bt.width;
    }
    y += style.pt;
    y = style.flex && !style.flexColumn ? this.flexRow(node, style, x, y, w) : this.blockChildren(node, style, x, y, w);
    y += style.pb;
    if (style.bb) {
      this.border(style.bb, x, y, w);
      y += style.bb.width;
    }
    return y + style.mb;
  }

  /** Natural width of a node: its widest text line or image, for flex items with no width. */
  private intrinsicWidth(node: Node, style: Style): number {
    let widest = 0;
    const walk = (n: Node, st: Style): void => {
      for (const child of n.children) {
        if (child.tag === '#text') {
          this.setFont(st);
          const text = (st.upper ? (child.text ?? '').toUpperCase() : child.text ?? '').replace(/\s+/g, ' ').trim();
          widest = Math.max(widest, this.doc.widthOfString(text));
        } else if (child.tag === 'img') {
          const lines: Line[] = [[]];
          this.pushImage(child, computeStyle(child, st, this.rules), lines);
          const image = lines.flat().find(isImage);
          if (image) {
            const cs = image.style;
            const scale = Math.min((cs.maxW ?? Infinity) / image.image.width, (cs.maxH ?? 60) / image.image.height, 1);
            widest = Math.max(widest, image.image.width * scale);
          }
        } else {
          const cs = computeStyle(child, st, this.rules);
          if (cs.display !== 'none') walk(child, cs);
        }
      }
    };
    walk(node, style);
    return widest + 1;
  }

  /**
   * `display:flex` row: items side by side. Widths come from `width`, then
   * `flex-grow` shares what is left, else the item takes its natural width;
   * `justify-content` spreads any free space, `align-items` places each item
   * vertically in the row.
   */
  private flexRow(node: Node, style: Style, x: number, startY: number, w: number): number {
    const items = node.children
      .filter((c) => c.tag !== '#text' && c.tag !== 'br')
      .map((child) => ({ child, cs: computeStyle(child, style, this.rules) }))
      .filter((i) => i.cs.display !== 'none');
    if (!items.length) return startY;
    const gap = style.gap;
    const room = w - gap * (items.length - 1);
    const widths = items.map(({ child, cs }) => {
      if (cs.width) {
        const declared = length(cs.width, w);
        if (declared !== null && declared > 0) return Math.min(declared, w);
      }
      return cs.grow ? null : Math.min(this.intrinsicWidth(child, cs), room);
    });
    const fixed = widths.reduce<number>((sum, v) => sum + (v ?? 0), 0);
    const growTotal = items.reduce((sum, i, k) => sum + (widths[k] === null ? (i.cs.grow ?? 0) : 0), 0);
    const free = Math.max(0, room - fixed);
    let sized = widths.map((v, k) => v ?? (growTotal ? (free * (items[k].cs.grow ?? 0)) / growTotal : 0));
    const total = sized.reduce((a, b) => a + b, 0);
    if (total > room && total > 0) sized = sized.map((v) => (v * room) / total);
    const spare = Math.max(0, room - sized.reduce((a, b) => a + b, 0));
    let offset = 0;
    let between = gap;
    if (growTotal === 0) {
      if (style.justify === 'center') offset = spare / 2;
      else if (style.justify === 'flex-end') offset = spare;
      else if (style.justify === 'space-between' && items.length > 1) between = gap + spare / (items.length - 1);
      else if (style.justify === 'space-around') {
        offset = spare / items.length / 2;
        between = gap + spare / items.length;
      }
    }
    const measure = new Renderer(this.doc, this.rules, false, this.pageTop, this.pageBottom, false);
    const heights = items.map(({ child, cs }, k) => measure.block(child, cs, 0, 0, sized[k]));
    const rowHeight = Math.max(0, ...heights);
    const y = this.ensure(startY, rowHeight);
    let cursor = x + offset;
    items.forEach(({ child, cs }, k) => {
      const lift =
        style.alignItems === 'center' ? (rowHeight - heights[k]) / 2 : style.alignItems === 'flex-end' ? rowHeight - heights[k] : 0;
      this.block(child, cs, cursor, y + lift, sized[k]);
      cursor += sized[k] + between;
    });
    this.maxY = Math.max(this.maxY, y + rowHeight);
    return y + rowHeight;
  }

  private collectRows(node: Node, rows: Node[]): void {
    for (const child of node.children) {
      if (child.tag === 'tr') rows.push(child);
      else if (/^(thead|tbody|tfoot)$/.test(child.tag)) this.collectRows(child, rows);
    }
  }

  private table(node: Node, style: Style, x: number, startY: number, w: number): number {
    const rows: Node[] = [];
    this.collectRows(node, rows);
    const cellsOf = (row: Node) => row.children.filter((c) => c.tag === 'td' || c.tag === 'th');
    const PAD = 1.5;
    // Column widths from the first row that declares them, else equal.
    const widthRow = rows.find((r) => cellsOf(r).some((c) => /width\s*:/.test(c.attrs.style ?? ''))) ?? rows[0];
    const template = widthRow ? cellsOf(widthRow) : [];
    const columns = template.map((cell) => {
      const declared = inlineStyle(cell.attrs.style).width;
      return declared ? length(declared, w) : null;
    });
    const known = columns.reduce<number>((sum, c) => sum + (c ?? 0), 0);
    const unknown = columns.filter((c) => c === null).length;
    const widths = columns.map((c) => c ?? Math.max(10, (w - known) / Math.max(1, unknown)));
    let y = startY + style.mt;
    for (const row of rows) {
      const cells = cellsOf(row);
      const rowStyle = computeStyle(row, style, this.rules);
      let col = 0;
      const placed = cells.map((cell) => {
        const span = Math.max(1, parseInt(cell.attrs.colspan ?? '1', 10) || 1);
        const cw = Array.from({ length: span }, (_, k) => widths[col + k] ?? w / Math.max(1, template.length || cells.length))
          .reduce((a, b) => a + b, 0);
        const cx = widths.slice(0, col).reduce((a, b) => a + b, 0);
        col += span;
        return { cell, cx, cw, cs: computeStyle(cell, rowStyle, this.rules) };
      });
      const measure = new Renderer(this.doc, this.rules, false, this.pageTop, this.pageBottom, this.paginate);
      const heights = placed.map(({ cell, cw, cs }) => measure.blockChildren(cell, cs, 0, 0, cw - PAD * 2) + cs.pt + cs.pb);
      const rowHeight = Math.max(0, ...heights) + PAD;
      y = this.ensure(y, rowHeight);
      for (const { cell, cx, cw, cs } of placed) {
        this.blockChildren(cell, cs, x + cx + PAD, y + cs.pt, cw - PAD * 2);
      }
      y += rowHeight;
      if (cells.length && cells.every((c) => c.tag === 'th')) this.border({ width: 0.5, dash: 'solid', color: '#000000' }, x, y - PAD / 2, w);
      this.maxY = Math.max(this.maxY, y);
    }
    return y + style.mb;
  }
}

function open(options: PDFKit.PDFDocumentOptions): { doc: PDFKit.PDFDocument; done: Promise<Buffer> } {
  const doc = new PDFDocument({ ...options, margins: { top: 0, bottom: 0, left: 0, right: 0 } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { doc, done };
}

function bodyOf(root: Node): Node {
  const find = (node: Node): Node | null => {
    if (node.tag === 'body') return node;
    for (const child of node.children) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  };
  return find(root) ?? root;
}

/** Renders composed print HTML as a PDF file at the given paper geometry. */
export async function renderHtmlToPdf(
  html: string,
  geometry: HtmlPdfGeometry,
  options: HtmlPdfOptions = {},
): Promise<Buffer> {
  const { root, css } = parseHtml(html);
  const rules = parseCss(css);
  const body = bodyOf(root);
  const bodyStyle = computeStyle(body, ROOT_STYLE, rules);
  const m = geometry.margins_mm;
  const left = m.left * MM;
  const contentWidth = Math.max(20, geometry.width_mm * MM - left - m.right * MM);
  const pageWidth = geometry.width_mm * MM;
  const compress = options.compress ?? true;

  let pageHeight: number;
  if (geometry.is_roll || !geometry.height_mm) {
    const probe = open({ size: [pageWidth, ROLL_PROBE_HEIGHT], compress, autoFirstPage: true });
    const measuring = new Renderer(probe.doc, rules, false, m.top * MM, ROLL_PROBE_HEIGHT, false);
    measuring.blockChildren(body, bodyStyle, left, m.top * MM, contentWidth);
    probe.doc.end();
    await probe.done;
    pageHeight = Math.max(60, Math.ceil(measuring.maxY + m.bottom * MM + 2));
  } else {
    pageHeight = geometry.height_mm * MM;
  }

  const { doc, done } = open({ size: [pageWidth, pageHeight], compress, info: { Title: 'Vista previa de plantilla' } });
  const renderer = new Renderer(doc, rules, true, m.top * MM, pageHeight - m.bottom * MM, !geometry.is_roll && Boolean(geometry.height_mm));
  renderer.blockChildren(body, bodyStyle, left, m.top * MM, contentWidth);
  doc.end();
  return done;
}
