//! Rollos térmicos. Mismas medidas que `libs/print-formats/schemas/geometry-data.ts`:
//! se maqueta al ancho que imprime el cabezal, nunca al ancho del papel (QUI-950).

use serde::{Deserialize, Serialize};

/// Puntos por milímetro de un cabezal de 203 dpi, el de casi toda térmica.
pub const DOTS_PER_MM: u32 = 8;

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

    pub fn printable_mm(self) -> u32 {
        match self {
            Roll::Mm80 => 72,
            Roll::Mm58 => 48,
        }
    }

    pub fn paper_dots(self) -> u32 {
        self.paper_mm() * DOTS_PER_MM
    }

    pub fn printable_dots(self) -> u32 {
        self.printable_mm() * DOTS_PER_MM
    }

    /// Letras por renglón con la fuente A (12 puntos de ancho).
    pub fn columns(self) -> usize {
        (self.printable_dots() / 12) as usize
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widths_match_common_print_heads() {
        assert_eq!(Roll::Mm80.printable_dots(), 576);
        assert_eq!(Roll::Mm80.columns(), 48);
        assert_eq!(Roll::Mm58.printable_dots(), 384);
        assert_eq!(Roll::Mm58.columns(), 32);
    }
}
