//! Imágenes de un solo color, que es lo único que sabe quemar una térmica.

use qrcode::{Color, QrCode};

/// Más claro que esto queda en blanco (0 negro, 255 blanco). Con un valor más
/// alto, los puntos de la «i» y las tildes se pegan a la letra.
const BLACK_BELOW: u32 = 120;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mono {
    pub width: u32,
    pub height: u32,
    /// Un byte por punto: `true` = negro.
    dots: Vec<bool>,
}

/// Los píxeles RGBA de un PNG, para el ícono de la ventana y el del reloj.
pub fn png_rgba(png: &[u8]) -> Result<(Vec<u8>, u32, u32), String> {
    let img = image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .map_err(|e| format!("No se pudo leer la imagen: {e}"))?
        .to_rgba8();
    let (w, h) = img.dimensions();
    Ok((img.into_raw(), w, h))
}

impl Mono {
    pub fn blank(width: u32, height: u32) -> Self {
        Self {
            width,
            height,
            dots: vec![false; (width * height) as usize],
        }
    }

    pub fn get(&self, x: u32, y: u32) -> bool {
        self.dots[(y * self.width + x) as usize]
    }

    fn set(&mut self, x: u32, y: u32) {
        let at = (y * self.width + x) as usize;
        self.dots[at] = true;
    }

    /// Lee un PNG sobre fondo blanco.
    pub fn from_png(png: &[u8]) -> Result<Self, String> {
        let img = image::load_from_memory_with_format(png, image::ImageFormat::Png)
            .map_err(|e| format!("No se pudo leer la imagen: {e}"))?
            .to_rgba8();
        let mut out = Self::blank(img.width(), img.height());
        for (x, y, p) in img.enumerate_pixels() {
            let [r, g, b, a] = p.0.map(u32::from);
            let luma = (r * 299 + g * 587 + b * 114) / 1000;
            if (luma * a + 255 * (255 - a)) / 255 < BLACK_BELOW {
                out.set(x, y);
            }
        }
        Ok(out)
    }

    /// QR con su borde blanco, al mayor tamaño entero que quepa en `max_width`.
    pub fn qr(data: &str, max_width: u32) -> Result<Self, String> {
        let code = QrCode::new(data.as_bytes()).map_err(|e| format!("No se pudo armar el QR: {e}"))?;
        let cells = code.to_colors();
        let side = cells.len().isqrt() as u32;
        let quiet = 4;
        let scale = (max_width / (side + quiet * 2)).max(1);
        let size = (side + quiet * 2) * scale;
        let mut out = Self::blank(size, size);
        for (i, cell) in cells.iter().enumerate() {
            if *cell == Color::Dark {
                let (cx, cy) = (i as u32 % side + quiet, i as u32 / side + quiet);
                for y in 0..scale {
                    for x in 0..scale {
                        out.set(cx * scale + x, cy * scale + y);
                    }
                }
            }
        }
        Ok(out)
    }

    /// Recorta los lados por igual hasta `width` (del papel al área del cabezal).
    pub fn crop_center(&self, width: u32) -> Self {
        if width >= self.width {
            return self.clone();
        }
        let left = (self.width - width) / 2;
        let mut out = Self::blank(width, self.height);
        for y in 0..self.height {
            for x in 0..width {
                if self.get(x + left, y) {
                    out.set(x, y);
                }
            }
        }
        out
    }

    /// Quita lo blanco del final para no gastar papel.
    pub fn trim_bottom(mut self) -> Self {
        let last = self
            .dots
            .iter()
            .rposition(|d| *d)
            .map_or(0, |i| i as u32 / self.width + 1);
        self.height = last;
        self.dots.truncate((last * self.width) as usize);
        self
    }

    /// Pega otra imagen del mismo ancho debajo.
    pub fn append(&mut self, other: &Self) {
        assert_eq!(self.width, other.width, "las páginas deben medir lo mismo");
        self.height += other.height;
        self.dots.extend_from_slice(&other.dots);
    }

    /// Filas `from..to` como las pide `GS v 0`: 8 puntos por byte, el primero en el bit alto.
    pub fn packed_rows(&self, from: u32, to: u32) -> Vec<u8> {
        let stride = self.width.div_ceil(8) as usize;
        let mut out = vec![0_u8; stride * (to - from) as usize];
        for y in from..to {
            for x in 0..self.width {
                if self.get(x, y) {
                    out[(y - from) as usize * stride + (x / 8) as usize] |= 0x80 >> (x % 8);
                }
            }
        }
        out
    }

    pub fn to_png(&self) -> Result<Vec<u8>, String> {
        let img = image::GrayImage::from_fn(self.width, self.height, |x, y| {
            image::Luma([if self.get(x, y) { 0 } else { 255 }])
        });
        let mut out = std::io::Cursor::new(Vec::new());
        img.write_to(&mut out, image::ImageFormat::Png)
            .map_err(|e| e.to_string())?;
        Ok(out.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Mono {
        let mut m = Mono::blank(10, 3);
        m.set(0, 0);
        m.set(9, 1);
        m
    }

    #[test]
    fn packs_the_first_dot_in_the_high_bit() {
        assert_eq!(sample().packed_rows(0, 2), vec![0x80, 0x00, 0x00, 0x40]);
    }

    #[test]
    fn trims_only_the_blank_end() {
        assert_eq!(sample().trim_bottom().height, 2);
        assert_eq!(Mono::blank(8, 5).trim_bottom().height, 0);
    }

    #[test]
    fn crops_both_sides_equally() {
        let mut m = Mono::blank(640, 1);
        m.set(32, 0);
        m.set(607, 0);
        m.set(608, 0);
        let c = m.crop_center(576);
        assert!(c.get(0, 0) && c.get(575, 0));
        assert_eq!(c.packed_rows(0, 1).iter().map(|b| b.count_ones()).sum::<u32>(), 2);
    }

    #[test]
    fn png_round_trip_keeps_the_dots() {
        let m = sample();
        assert_eq!(Mono::from_png(&m.to_png().unwrap()).unwrap(), m);
    }

    #[test]
    fn qr_fits_and_keeps_its_white_border() {
        let q = Mono::qr("https://vendix.online", 240).unwrap();
        assert!(q.width <= 240 && q.width >= 160 && q.width == q.height);
        assert!((0..q.width).all(|i| !q.get(i, 0) && !q.get(0, i)));
    }
}
