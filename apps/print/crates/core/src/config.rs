//! Ajustes de este equipo, en un archivo JSON propio del usuario de Windows.

use crate::escpos::Charset;
use crate::job::{Record, Target};
use crate::paper::{Dpi, Roll};
use crate::queue::write_file;
use crate::route::Way;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

/// Pruebas que se conservan para el reporte.
const KEEP: usize = 60;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Choice {
    pub roll: Roll,
    pub charset: Charset,
    /// Impresora de Windows a la que se le mandan los puntos directo, sin su
    /// controlador. Para térmicas cuyo controlador no corta o cambia el papel.
    pub direct: bool,
    /// Siempre por su controlador, aunque la app escogería otra cosa. Sin `direct`
    /// ni `driver` decide la app en cada hoja.
    pub driver: bool,
    /// Resolución del cabezal. `None`: la que diga Vendix, el controlador o 203.
    pub dpi: Option<Dpi>,
}

impl Choice {
    pub fn way(self) -> Way {
        match self {
            Choice { direct: true, .. } => Way::Direct,
            Choice { driver: true, .. } => Way::Driver,
            _ => Way::Auto,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Identificadores (`Target::id`) de las impresoras de red agregadas.
    pub network: Vec<String>,
    pub choices: BTreeMap<String, Choice>,
    /// El inicio con Windows se activa solo la primera vez; después manda la persona.
    pub autostart_done: bool,
    /// Identifica esta instalación ante Vendix. Se crea una vez y no cambia.
    pub installation_id: String,
    /// Otra dirección de Vendix, para pruebas. Vacío: la de siempre.
    pub server: String,
    pub last_number: u32,
    pub records: Vec<Record>,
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

    pub fn choice(&self, id: &str) -> Choice {
        self.choices.get(id).copied().unwrap_or_default()
    }

    pub fn add_network(&mut self, target: &Target) -> Result<(), String> {
        let id = target.id();
        if self.network.contains(&id) {
            return Err("Esa impresora ya está en la lista".into());
        }
        self.network.push(id);
        Ok(())
    }

    pub fn remove_network(&mut self, id: &str) {
        self.network.retain(|n| n != id);
        self.choices.remove(id);
    }

    pub fn next_number(&mut self) -> u32 {
        self.last_number += 1;
        self.last_number
    }

    pub fn add_record(&mut self, record: Record) {
        self.records.push(record);
        let extra = self.records.len().saturating_sub(KEEP);
        self.records.drain(..extra);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::job::network;

    #[test]
    fn saves_and_loads() {
        let path = std::env::temp_dir().join(format!("vendix-print-{}.json", std::process::id()));
        let mut s = Settings::default();
        let t = network("10.0.0.5", "9100").unwrap();
        s.add_network(&t).unwrap();
        assert!(s.add_network(&t).is_err());
        let narrow = Choice {
            roll: Roll::Mm58,
            charset: Charset::Wpc1252,
            direct: false,
            driver: true,
            dpi: Some(Dpi::D180),
        };
        s.choices.insert(t.id(), narrow);
        assert_eq!(s.next_number(), 1);
        s.save(&path).unwrap();
        assert_eq!(Settings::load(&path), s);

        assert_eq!(Settings::load(&path).choice(&t.id()).way(), Way::Driver);

        std::fs::write(&path, b"{ roto").unwrap();
        assert_eq!(Settings::load(&path), Settings::default());
        std::fs::remove_file(&path).unwrap();

        // Los ajustes de la versión de prueba (0.1.0) siguen sirviendo.
        let old = r#"{"network":["red:10.0.0.5:9100"],"choices":{"win:A":{"roll":"58","charset":"pc850"}},"autostart_done":true,"last_number":4,"records":[]}"#;
        let old: Settings = serde_json::from_str(old).unwrap();
        assert!(old.autostart_done && old.installation_id.is_empty());
        assert_eq!((old.choice("win:A").roll, old.last_number), (Roll::Mm58, 4));
        assert_eq!(old.choice("win:A").dpi, None);

        // Quien ya había puesto «Directo» lo conserva; lo demás pasa a automático.
        let old = r#"{"choices":{"win:A":{"direct":true},"win:B":{"roll":"58","charset":"pc850","direct":false}}}"#;
        let old: Settings = serde_json::from_str(old).unwrap();
        assert_eq!(
            (old.choice("win:A").way(), old.choice("win:B").way()),
            (Way::Direct, Way::Auto)
        );

        s.remove_network(&t.id());
        assert!(s.network.is_empty() && s.choice(&t.id()) == Choice::default());
    }
}
