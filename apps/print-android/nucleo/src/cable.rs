//! Impresoras por Bluetooth y USB. El trato con la impresora es el de las de red
//! (`vendix_print_core::net`); Android solo abre, envía y recibe.

use crate::Android;
use crate::settings::USB;
use std::time::Duration;
use vendix_print_core::job::Fault;
use vendix_print_core::net::{Health, Wire, deliver};

/// Lo que puede tardar en salir un tiquete largo que ya está en la impresora.
const PRINTING: Duration = Duration::from_secs(10);
/// Por USB ya la recibió completa: solo se espera para ver si se acabó el papel. Algunas
/// económicas no contestan esta pregunta y no deben demorar la siguiente hoja.
const PRINTING_USB: Duration = Duration::from_secs(3);
/// Lo que Android puede tener todavía en camino por Bluetooth, y lo que quema por
/// segundo una impresora lenta.
const BUFFER: usize = 64 * 1024;
const BYTES_PER_MS: u64 = 20;
/// Espera corta para botar respuestas viejas, y cuántas como mucho.
const LEFTOVER: Duration = Duration::from_millis(50);
const LEFTOVERS: usize = 32;

struct Cable<'a> {
    android: &'a dyn Android,
    usb: bool,
    /// Por Bluetooth contestaba y dejó de hacerlo: cerrar puede botar el final de la hoja.
    stuck: bool,
    /// Contestó algo después de recibir la hoja.
    heard: bool,
    /// Después de la hoja ya no recibió ni una pregunta.
    cut: bool,
}

impl Cable<'_> {
    /// Una respuesta atrasada se leería como si fuera la de la pregunta siguiente.
    fn forget_leftovers(&mut self) {
        for _ in 0..LEFTOVERS {
            if self.read(LEFTOVER).is_none() {
                break;
            }
        }
    }
}

impl Wire for Cable<'_> {
    fn write(&mut self, bytes: &[u8]) -> bool {
        let sent = self.android.send(bytes.to_vec()).is_ok();
        self.cut |= !sent;
        sent
    }

    fn read(&mut self, wait: Duration) -> Option<u8> {
        let answer = self.android.receive(wait.as_millis() as u32).ok().flatten();
        self.heard |= answer.is_some();
        answer
    }

    /// Cerrar Bluetooth bota lo que falte por llegar a la impresora.
    fn settle(&mut self, state: Health, sent: usize) {
        if state != Health::Silent {
            self.forget_leftovers();
            (self.heard, self.cut) = (false, false);
            // `GS r 1`: a diferencia de `DLE EOT`, contesta cuando le llega el turno,
            // es decir, después de imprimir todo lo anterior.
            let wait = if self.usb { PRINTING_USB } else { PRINTING };
            let answered = self.write(&[0x1D, b'r', 1]) && self.read(wait).is_some();
            self.stuck = !self.usb && !answered;
        } else if !self.usb {
            std::thread::sleep(Duration::from_millis(500 + sent.min(BUFFER) as u64 / BYTES_PER_MS));
        }
    }
}

/// `true`: se envió, pero a la impresora puede faltarle el final.
pub fn send(android: &dyn Android, key: &str, bytes: &[u8]) -> Result<bool, Fault> {
    android.connect(key.to_owned()).map_err(String::from)?;
    let mut cable = Cable {
        android,
        usb: key.starts_with(USB),
        stuck: false,
        heard: false,
        cut: false,
    };
    // Si el papel se acabó en la hoja anterior, su respuesta llega al cambiar el rollo.
    cable.forget_leftovers();
    let result = deliver(&mut cable, bytes);
    let _ = android.disconnect();
    // Contestaba y se calló: por Bluetooth, el final pudo quedarse en Android. Por USB ya lo
    // tenía todo, y solo es una duda si además dejó de recibir.
    if result? != Health::Silent && !cable.heard && (!cable.usb || cable.cut) {
        return Err(Fault::doubtful(
            "La impresora dejó de contestar al final. Mira si la hoja salió completa antes de repetir.",
        ));
    }
    Ok(cable.stuck)
}
