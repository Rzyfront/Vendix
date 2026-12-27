//! Qué se imprime, dónde y qué pasó. Es la única puerta hacia la impresión:
//! las dos vías reciben el mismo `Job` y devuelven el mismo `Record`.

use crate::api::Outcome;
use crate::document::{Document, sample_kitchen, sample_ticket};
use crate::escpos::Charset;
use crate::paper::{Dpi, Roll};
use crate::route::Way;
use serde::{Deserialize, Serialize};
use std::net::Ipv4Addr;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DocKind {
    Ticket,
    Comanda,
}

impl DocKind {
    pub fn label(self) -> &'static str {
        match self {
            DocKind::Ticket => "Ticket",
            DocKind::Comanda => "Comanda",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Via {
    /// El HTML de Vendix, impreso en silencio por WebView2.
    Diseno,
    /// Armado por la app en ESC/POS.
    Rapida,
}

impl Via {
    pub fn label(self) -> &'static str {
        match self {
            Via::Diseno => "Diseño",
            Via::Rapida => "Rápida",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// Instalada en Windows, por su nombre.
    Windows(String),
    /// De red, sin instalarla en Windows.
    Network(Ipv4Addr, u16),
}

impl Target {
    /// Identificador estable para ajustes y mensajes de la ventana.
    pub fn id(&self) -> String {
        match self {
            Target::Windows(name) => format!("win:{name}"),
            Target::Network(ip, port) => format!("red:{ip}:{port}"),
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        if let Some(name) = id.strip_prefix("win:") {
            return (!name.is_empty()).then(|| Target::Windows(name.to_owned()));
        }
        let (ip, port) = id.strip_prefix("red:")?.split_once(':')?;
        network(ip, port).ok()
    }

    /// Cómo se llama en Vendix. La tienda lo ve, así que va sin prefijos.
    pub fn key(&self) -> String {
        match self {
            Target::Windows(name) => name.clone(),
            Target::Network(ip, port) => format!("{ip}:{port}"),
        }
    }

    /// La impresora de un trabajo de Vendix. Es de red solo si está agregada aquí
    /// (`networks` son sus `id`); si no, es una de Windows.
    pub fn from_key(key: &str, networks: &[String]) -> Self {
        networks
            .iter()
            .filter_map(|id| Self::from_id(id))
            .find(|t| t.key() == key)
            .unwrap_or_else(|| Target::Windows(key.to_owned()))
    }

    pub fn label(&self) -> String {
        match self {
            Target::Windows(name) => name.clone(),
            Target::Network(ip, port) => format!("Red {ip}:{port}"),
        }
    }
}

/// Lee lo que la persona escribió en «Agregar impresora de red».
pub fn network(ip: &str, port: &str) -> Result<Target, String> {
    let ip: Ipv4Addr = ip
        .trim()
        .parse()
        .map_err(|_| "La dirección debe tener cuatro números, por ejemplo 192.168.1.50".to_owned())?;
    let port: u16 = port
        .trim()
        .parse()
        .ok()
        .filter(|p| *p != 0)
        .ok_or("El puerto debe ser un número; casi siempre es 9100")?;
    Ok(Target::Network(ip, port))
}

#[derive(Clone, Debug)]
pub struct Job {
    pub number: u32,
    pub doc: DocKind,
    pub via: Via,
    pub roll: Roll,
    pub charset: Charset,
    /// Resolución elegida aquí o en Vendix.
    pub dpi: Option<Dpi>,
    pub target: Target,
    /// Solo cuenta en una impresora instalada en Windows, con el diseño de Vendix.
    pub way: Way,
    pub date: String,
}

impl Job {
    pub fn title(&self) -> String {
        format!(
            "Prueba {} · {} · {} mm",
            self.number,
            self.via.label(),
            self.roll.paper_mm()
        )
    }

    pub fn document(&self) -> Document {
        match self.doc {
            DocKind::Ticket => sample_ticket(self.title(), self.date.clone()),
            DocKind::Comanda => sample_kitchen(self.title(), self.date.clone()),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Opinion {
    #[default]
    Pendiente,
    Bien,
    Mal,
}

/// Por qué no se imprimió.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fault {
    pub text: String,
    /// Pudo salir papel: no se debe repetir sin mirar.
    pub doubtful: bool,
}

impl Fault {
    pub fn doubtful(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            doubtful: true,
        }
    }
}

/// Lo normal es que un error ocurra antes de mandar algo a la impresora.
impl From<String> for Fault {
    fn from(text: String) -> Self {
        Self { text, doubtful: false }
    }
}

impl From<&str> for Fault {
    fn from(text: &str) -> Self {
        text.to_owned().into()
    }
}

impl From<Fault> for Outcome {
    fn from(f: Fault) -> Self {
        if f.doubtful {
            Outcome::Duda(f.text)
        } else {
            Outcome::Fallo(f.text)
        }
    }
}

/// Lo que se midió en una prueba.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Measures {
    /// Armar el documento.
    pub prepare_ms: u64,
    /// Entregarlo a Windows o a la impresora de red.
    pub send_ms: u64,
    /// Hasta que la cola de Windows quedó vacía.
    pub queue_ms: Option<u64>,
    /// Tamaño de lo enviado, cuando lo arma la app.
    pub bytes: Option<usize>,
    pub notes: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub number: u32,
    pub date: String,
    pub printer: String,
    pub doc: DocKind,
    pub via: Via,
    pub roll: Roll,
    pub charset: Charset,
    pub error: Option<String>,
    pub measures: Measures,
    #[serde(default)]
    pub opinion: Opinion,
    #[serde(default)]
    pub comment: String,
}

impl Record {
    pub fn new(job: &Job, result: Result<Measures, Fault>) -> Self {
        let (measures, error) = match result {
            Ok(m) => (m, None),
            Err(e) => (Measures::default(), Some(e.text)),
        };
        Self {
            number: job.number,
            date: job.date.clone(),
            printer: job.target.label(),
            doc: job.doc,
            via: job.via,
            roll: job.roll,
            charset: job.charset,
            error,
            measures,
            opinion: Opinion::default(),
            comment: String::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_survive_a_round_trip() {
        for t in [
            Target::Windows("POS-80: caja".into()),
            Target::Network(Ipv4Addr::new(192, 168, 1, 50), 9100),
        ] {
            assert_eq!(Target::from_id(&t.id()), Some(t));
        }
        for bad in ["", "win:", "red:1.2.3:9100", "red:1.2.3.4:0", "otra:x"] {
            assert_eq!(Target::from_id(bad), None, "{bad}");
        }
    }

    #[test]
    fn finds_the_printer_vendix_names() {
        let networks = vec!["red:192.168.1.50:9100".to_owned()];
        let net = network("192.168.1.50", "9100").unwrap();
        assert_eq!(Target::from_key(&net.key(), &networks), net);
        assert_eq!(Target::from_key("Cocina", &networks), Target::Windows("Cocina".into()));
        // Ya no está agregada: no se manda a una dirección que nadie autorizó aquí.
        assert!(matches!(Target::from_key("192.168.1.50:9100", &[]), Target::Windows(_)));
    }

    #[test]
    fn explains_a_bad_address() {
        assert!(network(" 192.168.1.50 ", " 9100 ").is_ok());
        assert!(network("192.168.1", "9100").unwrap_err().contains("cuatro números"));
        assert!(network("192.168.1.50", "70000").unwrap_err().contains("9100"));
    }
}
