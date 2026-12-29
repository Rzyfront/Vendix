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

struct Cable<'a> {
    android: &'a dyn Android,
    usb: bool,
    /// Por Bluetooth contestaba y dejó de hacerlo: cerrar puede botar el final de la hoja.
    stuck: bool,
}

impl Wire for Cable<'_> {
    fn write(&mut self, bytes: &[u8]) -> bool {
        self.android.send(bytes.to_vec()).is_ok()
    }

    fn read(&mut self, wait: Duration) -> Option<u8> {
        self.android.receive(wait.as_millis() as u32).ok().flatten()
    }

    /// Cerrar Bluetooth bota lo que falte por llegar a la impresora.
    fn settle(&mut self, state: Health, sent: usize) {
        if state != Health::Silent {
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
    };
    let result = deliver(&mut cable, bytes);
    let _ = android.disconnect();
    result.map(|_| cable.stuck)
}
