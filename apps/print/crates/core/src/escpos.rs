//! Vía «Rápida»: la app arma el ticket en el idioma de la impresora (ESC/POS).

use crate::document::{Document, Item, Kitchen, Ticket};
use crate::mono::Mono;
use crate::paper::Roll;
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
const BAND: u32 = 128;

struct Builder {
    out: Vec<u8>,
    charset: Charset,
    columns: usize,
}

impl Builder {
    fn new(roll: Roll, charset: Charset) -> Self {
        let mut b = Self {
            out: Vec::with_capacity(16 * 1024),
            charset,
            columns: roll.columns(),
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

/// Texto a la izquierda y valor a la derecha, en los renglones que haga falta.
fn two_columns(left: &str, right: &str, columns: usize) -> Vec<String> {
    let room = columns - len(right) - 1;
    let mut lines = wrap(left, room);
    let pad = columns - len(&lines[0]) - len(right);
    lines[0] = format!("{}{}{}", lines[0], " ".repeat(pad), right);
    lines
}

pub fn render(doc: &Document, roll: Roll, charset: Charset, logo: &Mono) -> Result<Vec<u8>, String> {
    let mut b = Builder::new(roll, charset);
    b.align(Align::Center);
    b.image(logo);
    match doc {
        Document::Ticket(t) => ticket(&mut b, t, roll)?,
        Document::Kitchen(k) => kitchen(&mut b, k, roll)?,
    }
    Ok(b.finish())
}

/// Una página ya dibujada (el diseño de Vendix) para impresoras de red, que no
/// tienen controlador de Windows que la dibuje.
pub fn render_image(page: &Mono, roll: Roll) -> Vec<u8> {
    let mut b = Builder::new(roll, Charset::default());
    b.image(page);
    b.finish()
}

fn qr(b: &mut Builder, data: &str, roll: Roll) -> Result<(), String> {
    // Como imagen y no con el comando propio de QR: hay económicas que no lo traen.
    let img = Mono::qr(data, roll.printable_dots() / 2)?;
    b.align(Align::Center);
    b.image(&img);
    Ok(())
}

fn ticket(b: &mut Builder, t: &Ticket, roll: Roll) -> Result<(), String> {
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
    qr(b, t.qr, roll)?;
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

fn kitchen(b: &mut Builder, k: &Kitchen, roll: Roll) -> Result<(), String> {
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
    qr(b, k.qr, roll)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{sample_kitchen, sample_ticket};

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
        let out = render(&doc, Roll::Mm80, Charset::Pc850, &Mono::blank(8, 8)).unwrap();
        assert!(out.starts_with(&[0x1B, b'@', 0x1C, b'.', 0x1B, b't', 2]));
        assert!(out.ends_with(&[0x1D, b'V', 66, 0]));
        assert!(has(&out, b"Prueba 1"));
    }

    #[test]
    fn images_travel_in_bands() {
        let out = render_image(&Mono::blank(576, 300), Roll::Mm80);
        assert!(has(&out, &[0x1D, b'v', b'0', 0, 72, 0, 128, 0]));
        assert!(has(&out, &[0x1D, b'v', b'0', 0, 72, 0, 44, 0]));
    }

    #[test]
    fn long_text_never_passes_the_edge() {
        for cols in [32, 48] {
            for l in two_columns("Empanada de pollo y champiñón con queso doble", "$13.500", cols) {
                assert!(len(&l) <= cols, "{l}");
            }
            assert!(
                wrap("supercalifragilisticoespialidososinespacios fin", 16)
                    .iter()
                    .all(|l| len(l) <= 16)
            );
        }
        assert!(two_columns("Pan", "$1", 10)[0].ends_with("$1"));
    }
}
