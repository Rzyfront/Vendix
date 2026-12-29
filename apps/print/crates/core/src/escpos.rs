//! Vía «Rápida»: la app arma el ticket en el idioma de la impresora (ESC/POS).

use crate::document::{Document, Item, Kitchen, Ticket};
use crate::mono::Mono;
use crate::paper::Head;
use serde::{Deserialize, Serialize};

/// Juego de letras. No todas las impresoras económicas traen las mismas tablas:
/// si las tildes salen cambiadas, se prueba con otro.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Charset {
    #[default]
    Pc850,
    Wpc1252,
    Pc858,
}

/// Mitad alta de la página 850.
const CP850_HIGH: &str = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u{ad}±‗¾¶§÷¸°¨·¹³²■\u{a0}";

impl Charset {
    /// Número de tabla para `ESC t n`.
    fn table(self) -> u8 {
        match self {
            Charset::Pc850 => 2,
            Charset::Wpc1252 => 16,
            Charset::Pc858 => 19,
        }
    }

    fn encode_char(self, c: char) -> u8 {
        if (' '..='~').contains(&c) {
            return c as u8;
        }
        let known = match self {
            Charset::Wpc1252 => match c {
                '€' => Some(0x80),
                '\u{a0}'..='\u{ff}' => Some(c as u32 as u8),
                _ => None,
            },
            Charset::Pc858 if c == '€' => Some(0xD5),
            Charset::Pc858 if c == 'ı' => None,
            _ => CP850_HIGH.chars().position(|k| k == c).map(|i| 0x80 + i as u8),
        };
        known.unwrap_or(match c {
            '–' | '—' => b'-',
            '‘' | '’' => b'\'',
            '“' | '”' => b'"',
            '•' => b'*',
            _ => b'?',
        })
    }

    pub fn encode(self, text: &str) -> Vec<u8> {
        text.chars().map(|c| self.encode_char(c)).collect()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Align {
    Left = 0,
    Center = 1,
}

/// Franjas de imagen de este alto: varias impresoras económicas tienen poca
/// memoria y pierden líneas si reciben la imagen completa de una vez.
pub const BAND: u32 = 128;

struct Builder {
    out: Vec<u8>,
    charset: Charset,
    columns: usize,
}

impl Builder {
    fn new(columns: usize, charset: Charset) -> Self {
        let mut b = Self {
            out: Vec::with_capacity(16 * 1024),
            charset,
            columns,
        };
        b.raw(&[0x1B, b'@']); // reiniciar
        b.raw(&[0x1C, b'.']); // salir del modo de letras chinas
        b.raw(&[0x1B, b't', charset.table()]);
        b
    }

    fn raw(&mut self, bytes: &[u8]) {
        self.out.extend_from_slice(bytes);
    }

    fn align(&mut self, a: Align) {
        self.raw(&[0x1B, b'a', a as u8]);
    }

    fn bold(&mut self, on: bool) {
        self.raw(&[0x1B, b'E', u8::from(on)]);
    }

    /// `true` = letra al doble de ancho y alto.
    fn big(&mut self, on: bool) {
        self.raw(&[0x1D, b'!', if on { 0x11 } else { 0x00 }]);
    }

    fn line(&mut self, text: &str) {
        let bytes = self.charset.encode(text);
        self.raw(&bytes);
        self.raw(b"\n");
    }

    fn wrapped(&mut self, text: &str, columns: usize, indent: &str) {
        for l in wrap(text, columns - indent.len()) {
            self.line(&format!("{indent}{l}"));
        }
    }

    fn rule(&mut self) {
        self.line(&"-".repeat(self.columns));
    }

    fn image(&mut self, img: &Mono) {
        let stride = img.width.div_ceil(8);
        let mut y = 0;
        while y < img.height {
            let to = (y + BAND).min(img.height);
            let rows = to - y;
            self.raw(&[0x1D, b'v', b'0', 0]);
            self.raw(&[stride as u8, (stride >> 8) as u8, rows as u8, (rows >> 8) as u8]);
            self.raw(&img.packed_rows(y, to));
            y = to;
        }
    }

    /// Avanza hasta la cuchilla y corta.
    fn finish(mut self) -> Vec<u8> {
        self.align(Align::Left);
        self.raw(b"\n");
        self.raw(&[0x1D, b'V', 66, 0]);
        self.out
    }
}

fn len(s: &str) -> usize {
    s.chars().count()
}

/// Parte el texto por palabras; una palabra más larga que el renglón se parte.
fn wrap(text: &str, columns: usize) -> Vec<String> {
    let mut lines = vec![String::new()];
    for word in text.split_whitespace() {
        let mut word: Vec<char> = word.chars().collect();
        let current = lines.last_mut().expect("siempre hay un renglón");
        if !current.is_empty() && len(current) + 1 + word.len() > columns {
            lines.push(String::new());
        } else if !current.is_empty() {
            current.push(' ');
        }
        while word.len() > columns {
            let rest = word.split_off(columns);
            lines.last_mut().expect("siempre hay un renglón").extend(word);
            lines.push(String::new());
            word = rest;
        }
        lines.last_mut().expect("siempre hay un renglón").extend(word);
    }
    lines
}

/// Menos letras que estas para el texto y se leería a pedazos.
const MIN_LABEL: usize = 8;

/// Texto a la izquierda y valor a la derecha, en los renglones que haga falta.
/// El valor nunca se parte: si no deja lugar para el texto, baja entero.
fn two_columns(left: &str, right: &str, columns: usize) -> Vec<String> {
    let room = columns.saturating_sub(len(right) + 1);
    if room < MIN_LABEL {
        let mut lines = wrap(left, columns);
        lines.push(format!("{right:>columns$}"));
        return lines;
    }
    let mut lines = wrap(left, room);
    let pad = columns - len(&lines[0]) - len(right);
    lines[0] = format!("{}{}{}", lines[0], " ".repeat(pad), right);
    lines
}

pub fn render(doc: &Document, head: Head, charset: Charset, logo: &Mono) -> Result<Vec<u8>, String> {
    let mut b = Builder::new(head.columns(), charset);
    b.align(Align::Center);
    b.image(logo);
    match doc {
        Document::Ticket(t) => ticket(&mut b, t, head)?,
        Document::Kitchen(k) => kitchen(&mut b, k, head)?,
    }
    Ok(b.finish())
}

/// Una página ya dibujada (el diseño de Vendix) a todo el ancho del papel, sin pasar
/// por un controlador. Más puntos que los del cabezal se perderían por los lados.
pub fn render_image(page: &Mono, head: Head) -> Vec<u8> {
    let mut b = Builder::new(head.columns(), Charset::default());
    if head.is_narrow() {
        // Por si el cabezal es más ancho de lo que dice el controlador.
        b.align(Align::Center);
    }
    b.image(&page.crop_center(head.dots));
    b.finish()
}

fn qr(b: &mut Builder, data: &str, head: Head) -> Result<(), String> {
    // Como imagen y no con el comando propio de QR: hay económicas que no lo traen.
    let img = Mono::qr(data, head.dots / 2)?;
    b.align(Align::Center);
    b.image(&img);
    Ok(())
}

fn ticket(b: &mut Builder, t: &Ticket, head: Head) -> Result<(), String> {
    let cols = b.columns;
    b.big(true);
    b.bold(true);
    b.wrapped(t.store, cols / 2, "");
    b.big(false);
    b.bold(false);
    for l in &t.header {
        b.wrapped(l, cols, "");
    }
    b.rule();
    b.bold(true);
    b.line(t.number);
    b.bold(false);
    b.line(&t.date);
    b.wrapped(&t.mark, cols, "");
    b.align(Align::Left);
    b.rule();
    b.bold(true);
    b.line("CLIENTE");
    b.bold(false);
    for l in &t.customer {
        b.wrapped(l, cols, "");
    }
    b.rule();
    for i in &t.items {
        for l in two_columns(&format!("{} x {}", i.qty, i.name), i.total, cols) {
            b.line(&l);
        }
        extras(b, i, cols);
    }
    b.rule();
    for (label, value, strong) in &t.totals {
        b.bold(*strong);
        if *strong {
            b.raw(&[0x1D, b'!', 0x01]); // doble alto
        }
        for l in two_columns(label, value, cols) {
            b.line(&l);
        }
        b.big(false);
    }
    b.bold(false);
    qr(b, t.qr, head)?;
    b.wrapped(t.qr_caption, cols, "");
    b.rule();
    for l in &t.footer {
        b.wrapped(l, cols, "");
    }
    Ok(())
}

fn extras(b: &mut Builder, i: &Item, cols: usize) {
    if let Some(d) = i.detail {
        b.wrapped(d, cols, "  ");
    }
    if let Some(n) = i.note {
        b.bold(true);
        b.wrapped(&format!("Nota: {n}"), cols, "  ");
        b.bold(false);
    }
}

fn kitchen(b: &mut Builder, k: &Kitchen, head: Head) -> Result<(), String> {
    let cols = b.columns;
    b.big(true);
    b.bold(true);
    b.wrapped(k.station, cols / 2, "");
    b.big(false);
    b.bold(false);
    b.wrapped(&k.mark, cols, "");
    b.align(Align::Left);
    for (name, value) in &k.fields {
        b.wrapped(&format!("{name}: {value}"), cols, "");
    }
    b.rule();
    for i in &k.items {
        b.big(true);
        b.bold(true);
        b.wrapped(&format!("{} {}", i.qty, i.name), cols / 2, "");
        b.big(false);
        b.bold(false);
        extras(b, i, cols);
    }
    b.rule();
    b.wrapped(&format!("Notas: {}", k.notes), cols, "");
    qr(b, k.qr, head)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{sample_kitchen, sample_ticket};
    use crate::paper::Dpi;

    fn has(bytes: &[u8], part: &[u8]) -> bool {
        bytes.windows(part.len()).any(|w| w == part)
    }

    #[test]
    fn cp850_table_is_complete() {
        assert_eq!(CP850_HIGH.chars().count(), 128);
    }

    #[test]
    fn spanish_letters_in_each_table() {
        assert_eq!(
            Charset::Pc850.encode("áéíóúñÑ¿¡"),
            [0xA0, 0x82, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0xA8, 0xAD]
        );
        assert_eq!(Charset::Wpc1252.encode("áñÑ¿"), [0xE1, 0xF1, 0xD1, 0xBF]);
        assert_eq!(Charset::Pc858.encode("ñ€"), [0xA4, 0xD5]);
        assert_eq!(Charset::Pc850.encode("“a” — 🍕"), *b"\"a\" - ?");
    }

    #[test]
    fn samples_have_no_letter_the_printer_cannot_write() {
        for doc in [
            sample_ticket("·".into(), "d".into()),
            sample_kitchen("·".into(), "d".into()),
        ] {
            let text = format!("{doc:?}");
            for charset in [Charset::Pc850, Charset::Wpc1252, Charset::Pc858] {
                let lost: String = text
                    .chars()
                    .filter(|c| *c != '?' && charset.encode_char(*c) == b'?')
                    .collect();
                assert!(lost.is_empty(), "{charset:?} no puede escribir: {lost}");
            }
        }
    }

    #[test]
    fn starts_clean_and_ends_with_a_cut() {
        let doc = sample_ticket("Prueba 1".into(), "hoy".into());
        let out = render(&doc, Head::full(80, Dpi::D203), Charset::Pc850, &Mono::blank(8, 8)).unwrap();
        assert!(out.starts_with(&[0x1B, b'@', 0x1C, b'.', 0x1B, b't', 2]));
        assert!(out.ends_with(&[0x1D, b'V', 66, 0]));
        assert!(has(&out, b"Prueba 1"));
    }

    #[test]
    fn images_travel_in_bands() {
        let out = render_image(&Mono::blank(640, 300), Head::full(80, Dpi::D203));
        assert!(has(&out, &[0x1D, b'v', b'0', 0, 72, 0, 128, 0]));
        assert!(has(&out, &[0x1D, b'v', b'0', 0, 72, 0, 44, 0]));
        let out = render_image(&Mono::blank(567, 10), Head::full(80, Dpi::D180));
        assert!(has(&out, &[0x1D, b'v', b'0', 0, 64, 0, 10, 0]));
    }

    /// Los renglones de texto de un ticket completo, con el alto y ancho de su letra.
    fn printed_lines(head: Head) -> Vec<(String, usize)> {
        let Document::Ticket(mut t) = sample_ticket("Prueba 3".into(), "2026-12-26 19:43:11".into()) else {
            unreachable!()
        };
        t.items[0].total = "$9.999.999";
        t.totals = vec![
            ("Total de productos con descuento incluido:", "$9.999.999", false),
            ("Descuento:", "-$9.999.999", false),
            ("Total:", "$9.999.999", true),
            ("Método de pago:", "Efectivo", false),
        ];
        let mut b = Builder::new(head.columns(), Charset::Pc850);
        b.out.clear();
        ticket(&mut b, &t, head).unwrap();
        let (mut lines, mut text, mut width, mut at) = (Vec::new(), String::new(), 1, 0);
        while at < b.out.len() {
            match b.out[at..] {
                [0x1D, b'v', b'0', _, wl, wh, hl, hh, ..] => {
                    let n = |l: u8, h: u8| usize::from(l) | usize::from(h) << 8;
                    assert!(n(wl, wh) * 8 <= head.dots as usize);
                    at += 8 + n(wl, wh) * n(hl, hh);
                }
                [0x1D, b'!', size, ..] => (width, at) = (usize::from(size >> 4) + 1, at + 3),
                [0x1B, _, _, ..] => at += 3,
                [b'\n', ..] => {
                    lines.push((std::mem::take(&mut text), width));
                    at += 1;
                }
                [c, ..] => {
                    // Basta un signo por letra para contar.
                    text.push(if c.is_ascii() { c as char } else { '~' });
                    at += 1;
                }
                [] => unreachable!(),
            }
        }
        lines
    }

    #[test]
    fn a_ticket_fits_every_head_and_never_splits_an_amount() {
        for (head, columns) in [
            (Head::full(80, Dpi::D203), 48),
            (Head::full(80, Dpi::D180), 42),
            (Head::full(58, Dpi::D203), 32),
            (Head::full(58, Dpi::D180), 30),
        ] {
            assert_eq!(head.columns(), columns);
            let lines = printed_lines(head);
            for (text, width) in &lines {
                assert!(len(text) * width <= columns, "{columns}: {text}");
            }
            let rules = lines.iter().filter(|(t, _)| t.starts_with("---"));
            assert!(rules.clone().count() == 5 && rules.clone().all(|(t, _)| len(t) == columns));
            // El signo y la cifra van juntos y pegados a la derecha.
            for value in ["-$9.999.999", "Efectivo"] {
                assert!(lines.iter().any(|(t, _)| t.ends_with(value) && len(t) == columns));
            }
            let amounts: Vec<_> = lines.iter().filter(|(t, _)| t.contains("9.999.999")).collect();
            assert_eq!(amounts.len(), 4);
            assert!(
                amounts
                    .iter()
                    .all(|(t, _)| t.ends_with("$9.999.999") && len(t) == columns)
            );
        }
    }

    #[test]
    fn a_value_that_leaves_no_room_goes_whole_to_its_own_line() {
        assert_eq!(two_columns("Total:", "$9.999.999", 12), ["Total:", "  $9.999.999"]);
        assert_eq!(two_columns("Total:", "$9.999.999", 10), ["Total:", "$9.999.999"]);
    }

    #[test]
    fn long_text_never_passes_the_edge() {
        for cols in [30, 32, 42, 48] {
            for l in two_columns("Empanada de pollo y champiñón con queso doble", "$13.500", cols) {
                assert!(len(&l) <= cols, "{l}");
            }
            assert!(
                wrap("supercalifragilisticoespialidososinespacios fin", 16)
                    .iter()
                    .all(|l| len(l) <= 16)
            );
        }
        assert!(two_columns("Pan", "$1", 12)[0].ends_with("$1"));
    }
}
