//! Impresoras instaladas en Windows y envío directo de bytes a su cola.

use serde::Serialize;
use std::time::{Duration, Instant};
use vendix_print_core::layout::DriverPage;
use windows::Win32::Graphics::Gdi::{
    CreateICW, DEVMODEW, DeleteDC, GetDeviceCaps, HORZRES, LOGPIXELSX, PHYSICALOFFSETX, PHYSICALWIDTH,
};
use windows::Win32::Graphics::Printing::{
    ClosePrinter, DOC_INFO_1W, EndDocPrinter, EndPagePrinter, EnumPrintersW, GetPrinterW, OpenPrinterW,
    PRINTER_ATTRIBUTE_WORK_OFFLINE, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL, PRINTER_HANDLE, PRINTER_INFO_2W,
    PRINTER_STATUS_DOOR_OPEN, PRINTER_STATUS_ERROR, PRINTER_STATUS_NOT_AVAILABLE, PRINTER_STATUS_OFFLINE,
    PRINTER_STATUS_PAPER_JAM, PRINTER_STATUS_PAPER_OUT, PRINTER_STATUS_PAUSED, StartDocPrinterW, StartPagePrinter,
    WritePrinter,
};
use windows::core::{HSTRING, PCWSTR, PWSTR};

#[derive(Clone, Debug, Serialize)]
pub struct WinPrinter {
    pub name: String,
    pub driver: String,
    pub port: String,
    pub ready: bool,
    pub status: String,
    pub page: Option<DriverPage>,
}

/// Memoria alineada para las estructuras que devuelve la cola de impresión.
struct Buffer(Vec<u64>);

impl Buffer {
    fn new(bytes: u32) -> Self {
        Self(vec![0; (bytes as usize).div_ceil(8)])
    }

    fn bytes(&mut self) -> &mut [u8] {
        // SAFETY: es la misma memoria, vista por bytes.
        unsafe { std::slice::from_raw_parts_mut(self.0.as_mut_ptr().cast(), self.0.len() * 8) }
    }
}

fn text(p: PWSTR) -> String {
    if p.is_null() {
        return String::new();
    }
    // SAFETY: Windows entrega textos terminados en cero dentro del mismo bloque.
    unsafe { p.to_string() }.unwrap_or_default()
}

fn status(info: &PRINTER_INFO_2W) -> Result<(), &'static str> {
    if info.Attributes & PRINTER_ATTRIBUTE_WORK_OFFLINE != 0 {
        return Err("Sin conexión");
    }
    for (bit, name) in [
        (PRINTER_STATUS_PAPER_OUT, "Sin papel"),
        (PRINTER_STATUS_DOOR_OPEN, "Tapa abierta"),
        (PRINTER_STATUS_PAPER_JAM, "Papel atascado"),
        (PRINTER_STATUS_OFFLINE, "Sin conexión"),
        (PRINTER_STATUS_NOT_AVAILABLE, "No disponible"),
        (PRINTER_STATUS_PAUSED, "En pausa"),
        (PRINTER_STATUS_ERROR, "Windows reporta un error"),
    ] {
        if info.Status & bit != 0 {
            return Err(name);
        }
    }
    Ok(())
}

/// Medidas del papel según el controlador.
fn driver_page(name: &HSTRING, devmode: *const DEVMODEW) -> Option<DriverPage> {
    unsafe {
        let dc = CreateICW(
            PCWSTR::null(),
            name,
            PCWSTR::null(),
            (!devmode.is_null()).then_some(devmode),
        );
        if dc.is_invalid() {
            return None;
        }
        let cap = |index| f64::from(GetDeviceCaps(Some(dc), index));
        let dpi = cap(LOGPIXELSX);
        let mm = |dots: f64| (dots / dpi * 25.4 * 10.0).round() / 10.0;
        let page = (dpi > 0.0).then(|| DriverPage {
            paper_width_mm: mm(cap(PHYSICALWIDTH)),
            printable_width_mm: mm(cap(HORZRES)),
            left_offset_mm: mm(cap(PHYSICALOFFSETX)),
        });
        let _ = DeleteDC(dc);
        page
    }
}

pub fn list() -> Result<Vec<WinPrinter>, String> {
    let flags = PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS;
    let (mut needed, mut count) = (0, 0);
    // La primera llamada solo pregunta cuánta memoria hace falta.
    let _ = unsafe { EnumPrintersW(flags, PCWSTR::null(), 2, None, &mut needed, &mut count) };
    if needed == 0 {
        return Ok(Vec::new());
    }
    let mut buffer = Buffer::new(needed);
    unsafe { EnumPrintersW(flags, PCWSTR::null(), 2, Some(buffer.bytes()), &mut needed, &mut count) }
        .map_err(|e| format!("Windows no entregó la lista de impresoras: {}", e.message()))?;
    // SAFETY: Windows llenó `count` estructuras al inicio del bloque, que está alineado.
    let infos = unsafe { std::slice::from_raw_parts(buffer.0.as_ptr().cast::<PRINTER_INFO_2W>(), count as usize) };
    let mut out: Vec<WinPrinter> = infos
        .iter()
        .map(|i| {
            let name = text(i.pPrinterName);
            let state = status(i);
            WinPrinter {
                driver: text(i.pDriverName),
                port: text(i.pPortName),
                ready: state.is_ok(),
                status: state.err().unwrap_or("Lista").into(),
                page: driver_page(&HSTRING::from(&name), i.pDevMode),
                name,
            }
        })
        .collect();
    out.sort_by_key(|p| p.name.to_lowercase());
    Ok(out)
}

/// Cierra la impresora pase lo que pase.
struct Printer(PRINTER_HANDLE);

impl Printer {
    fn open(name: &str) -> Result<Self, String> {
        let mut h = PRINTER_HANDLE::default();
        unsafe { OpenPrinterW(&HSTRING::from(name), &mut h, None) }
            .map_err(|_| format!("Windows no encuentra la impresora «{name}». Toca «Actualizar lista»."))?;
        Ok(Self(h))
    }

    /// Estado y trabajos en espera.
    fn state(&self) -> Option<(Result<(), &'static str>, u32)> {
        let mut needed = 0;
        let _ = unsafe { GetPrinterW(self.0, 2, None, &mut needed) };
        if needed == 0 {
            return None;
        }
        let mut buffer = Buffer::new(needed);
        unsafe { GetPrinterW(self.0, 2, Some(buffer.bytes()), &mut needed) }.ok()?;
        // SAFETY: Windows llenó una estructura al inicio del bloque, que está alineado.
        let info = unsafe { &*buffer.0.as_ptr().cast::<PRINTER_INFO_2W>() };
        Some((status(info), info.cJobs))
    }
}

impl Drop for Printer {
    fn drop(&mut self) {
        let _ = unsafe { ClosePrinter(self.0) };
    }
}

/// Manda los bytes tal cual: el controlador no los toca.
pub fn send_raw(name: &str, title: &str, bytes: &[u8]) -> Result<(), String> {
    let failed = |step: &str| {
        format!(
            "Windows no aceptó el trabajo ({step}): {}",
            windows::core::Error::from_thread().message()
        )
    };
    let printer = Printer::open(name)?;
    let mut title: Vec<u16> = title.encode_utf16().chain([0]).collect();
    let mut kind: Vec<u16> = "RAW".encode_utf16().chain([0]).collect();
    let doc = DOC_INFO_1W {
        pDocName: PWSTR(title.as_mut_ptr()),
        pOutputFile: PWSTR::null(),
        pDatatype: PWSTR(kind.as_mut_ptr()),
    };
    unsafe {
        if StartDocPrinterW(printer.0, 1, &doc) == 0 {
            return Err(failed("inicio"));
        }
        let mut result = Ok(());
        if StartPagePrinter(printer.0).as_bool() {
            let mut rest = bytes;
            while !rest.is_empty() {
                let mut written = 0;
                let ok = WritePrinter(printer.0, rest.as_ptr().cast(), rest.len() as u32, &mut written);
                if !ok.as_bool() || written == 0 {
                    result = Err(failed("envío"));
                    break;
                }
                rest = &rest[written as usize..];
            }
            let _ = EndPagePrinter(printer.0);
        } else {
            result = Err(failed("página"));
        }
        if !EndDocPrinter(printer.0).as_bool() && result.is_ok() {
            result = Err(failed("cierre"));
        }
        result
    }
}

/// Espera a que Windows termine de pasarle los trabajos a la impresora.
/// `Err` trae lo que se sabe si no terminó a tiempo.
pub fn wait_queue(name: &str, limit: Duration) -> Result<u64, String> {
    let start = Instant::now();
    let printer = Printer::open(name)?;
    loop {
        let state = printer.state();
        if let Some((_, 0)) = state {
            return Ok(start.elapsed().as_millis() as u64);
        }
        if start.elapsed() > limit {
            let why = match state {
                Some((Err(why), _)) => why,
                _ => "no se sabe por qué",
            };
            return Err(format!(
                "El trabajo sigue en la cola de Windows ({why}). Saldrá cuando la impresora responda; no lo repitas."
            ));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}
