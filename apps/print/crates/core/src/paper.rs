//! Rollos térmicos. Mismas medidas que `libs/print-formats/schemas/geometry-data.ts`:
//! se maqueta al ancho que imprime el cabezal, nunca al ancho del papel (QUI-950).
//!
//! Los milímetros no dependen de la impresora; los puntos sí. Un rollo de 80 mm
//! son 576 puntos a 203 dpi y 512 a 180 dpi (Epson TM-T88): los mismos 72 mm.

use serde::{Deserialize, Serialize};

const MM_PER_INCH: f64 = 25.4;
/// Ancho de cada letra de la fuente A.
const LETTER_DOTS: u32 = 12;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Roll {
    #[default]
    #[serde(rename = "80")]
    Mm80,
    #[serde(rename = "58")]
    Mm58,
}

impl Roll {
    pub fn paper_mm(self) -> u32 {
        match self {
            Roll::Mm80 => 80,
            Roll::Mm58 => 58,
        }
    }
}

/// Ancho que imprime el cabezal para el papel que la tienda eligió en Vendix.
/// Fuera de los dos rollos comunes se dejan 4 mm a cada lado, como en 80 mm.
pub fn printable_mm(paper_mm: u32) -> u32 {
    match paper_mm {
        80 => 72,
        58 => 48,
        other => other.saturating_sub(8).max(30),
    }
}

/// Puntos por pulgada del cabezal.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Dpi {
    /// Casi toda térmica.
    #[default]
    #[serde(rename = "203")]
    D203,
    /// Epson TM-T88 y compatibles.
    #[serde(rename = "180")]
    D180,
}

impl Dpi {
    /// Lo que informa un controlador o Vendix. Otro número no es de una térmica de
    /// tickets (una láser dice 600) y no sirve para decidir.
    pub fn of(dots_per_inch: u32) -> Option<Self> {
        match dots_per_inch {
            178..=182 => Some(Dpi::D180),
            200..=206 => Some(Dpi::D203),
            _ => None,
        }
    }

    pub fn number(self) -> u32 {
        match self {
            Dpi::D203 => 203,
            Dpi::D180 => 180,
        }
    }

    pub fn per_mm(self) -> f64 {
        match self {
            Dpi::D203 => 8.0,
            Dpi::D180 => 180.0 / MM_PER_INCH,
        }
    }
}

/// El cabezal: cuántos puntos quema a lo ancho y qué tan juntos están.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Head {
    pub dpi: Dpi,
    pub dots: u32,
    paper_mm: u32,
}

impl Head {
    /// El de siempre para ese papel.
    pub fn full(paper_mm: u32, dpi: Dpi) -> Self {
        let dots = match (dpi, paper_mm) {
            // Medidas del manual de la TM-T88: 42 y 30 letras por renglón.
            (Dpi::D180, 80) => 512,
            (Dpi::D180, 58) => 360,
            _ => whole_bytes(f64::from(printable_mm(paper_mm)) * dpi.per_mm()),
        };
        Self { dpi, dots, paper_mm }
    }

    /// Deja menos puntos si la impresora dice que imprime más angosto. Una
    /// diferencia de hasta 2 mm es redondeo del controlador y no cuenta.
    pub fn at_most(mut self, dots: f64) -> Self {
        if dots + 2.0 * self.dpi.per_mm() < f64::from(self.dots) {
            self.dots = whole_bytes(dots);
        }
        self
    }

    /// Todo el ancho del papel, en puntos.
    pub fn paper_dots(self) -> u32 {
        (f64::from(self.paper_mm) * self.dpi.per_mm()).round() as u32
    }

    pub fn width_mm(self) -> f64 {
        f64::from(self.dots) / self.dpi.per_mm()
    }

    /// Letras por renglón con la fuente A.
    pub fn columns(self) -> usize {
        (self.dots / LETTER_DOTS) as usize
    }

    /// Imprime más angosto que lo normal para ese papel.
    pub fn is_narrow(self) -> bool {
        self.dots < Self::full(self.paper_mm, self.dpi).dots
    }

    /// Para el reporte y la ventana.
    pub fn label(self) -> String {
        format!(
            "{} dpi, {} puntos, {} letras por renglón",
            self.dpi.number(),
            self.dots,
            self.columns()
        )
    }
}

/// Las imágenes viajan de a ocho puntos.
fn whole_bytes(dots: f64) -> u32 {
    dots as u32 / 8 * 8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widths_match_common_print_heads() {
        for (paper, dpi, dots, columns, paper_dots) in [
            (80, Dpi::D203, 576, 48, 640),
            (58, Dpi::D203, 384, 32, 464),
            (80, Dpi::D180, 512, 42, 567),
            (58, Dpi::D180, 360, 30, 411),
        ] {
            let h = Head::full(paper, dpi);
            assert_eq!((h.dots, h.columns(), h.paper_dots()), (dots, columns, paper_dots));
            // El ancho en milímetros de Vendix cabe completo.
            assert!(h.width_mm() >= f64::from(printable_mm(paper)) && !h.is_narrow());
        }
        assert_eq!(printable_mm(76), 68);
        assert_eq!(Head::full(76, Dpi::D203).dots, 544);
    }

    #[test]
    fn a_narrower_head_counts_but_rounding_does_not() {
        let full = Head::full(80, Dpi::D203);
        assert_eq!(full.at_most(575.0), full);
        assert_eq!(full.at_most(640.0), full);
        let narrow = full.at_most(512.0);
        assert!(narrow.is_narrow() && narrow.dots == 512 && narrow.columns() == 42);
    }

    #[test]
    fn only_receipt_densities_are_recognized() {
        assert_eq!((Dpi::of(180), Dpi::of(203)), (Some(Dpi::D180), Some(Dpi::D203)));
        for other in [0, 96, 300, 600] {
            assert_eq!(Dpi::of(other), None);
        }
    }
}
