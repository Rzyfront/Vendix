//! Lo que este equipo recuerda, en un archivo de la carpeta privada de la app.

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::net::SocketAddrV4;
use std::path::Path;
use vendix_print_core::paper::{Dpi, Roll};
use vendix_print_core::queue::write_file;

pub const BLUETOOTH: &str = "Bluetooth ";
pub const USB: &str = "USB ";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Printer {
    /// Cómo la conoce Vendix; no cambia. `192.168.1.50:9100`, `Bluetooth <dirección>`
    /// o `USB <fabricante>:<modelo>`.
    pub key: String,
    pub name: String,
    /// Papel con el que se propone en Vendix y se imprime la prueba.
    #[serde(default)]
    pub roll: Roll,
    /// `None`: la que diga Vendix o 203.
    #[serde(default)]
    pub dpi: Option<Dpi>,
}

impl Printer {
    pub fn address(&self) -> Option<SocketAddrV4> {
        self.key.parse().ok()
    }

    /// El `connection` del contrato.
    pub fn connection(&self) -> &'static str {
        if self.key.starts_with(BLUETOOTH) {
            "bluetooth"
        } else if self.key.starts_with(USB) {
            "usb"
        } else {
            "network"
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Identifica esta instalación ante Vendix. Se crea una vez y no cambia.
    pub installation_id: String,
    /// Otra dirección de Vendix, para pruebas. Vacío: la de siempre.
    pub server: String,
    pub last_number: u32,
    pub printers: Vec<Printer>,
    /// Las que quizá recibieron una hoja a medias. Sobrevive a que se cierre la app: la
    /// impresora sigue esperando el resto.
    pub halfway: BTreeSet<String>,
}

impl Settings {
    /// Un archivo ausente o dañado equivale a empezar de cero.
    pub fn load(path: &Path) -> Self {
        std::fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        let text = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        write_file(path, &text)
    }

    pub fn printer(&self, key: &str) -> Option<&Printer> {
        self.printers.iter().find(|p| p.key == key)
    }

    pub fn add(&mut self, key: String, name: String, roll: Roll, dpi: Option<Dpi>) -> Result<(), String> {
        if self.printer(&key).is_some() {
            return Err("Esa impresora ya está en la lista.".into());
        }
        self.printers.push(Printer { key, name, roll, dpi });
        Ok(())
    }
}
