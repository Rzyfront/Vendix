//! Impresoras instaladas en Windows y envío directo de bytes a su cola.

use serde::Serialize;
use std::time::{Duration, Instant};
use vendix_print_core::job::Fault;
use vendix_print_core::layout::DriverPage;
use windows::Win32::Graphics::Gdi::{
    CreateICW, DEVMODEW, DM_IN_BUFFER, DM_ORIENTATION, DM_OUT_BUFFER, DM_PAPERLENGTH, DM_PAPERWIDTH, DMORIENT_PORTRAIT,
    DeleteDC, GetDeviceCaps, HORZRES, LOGPIXELSX, LOGPIXELSY, PHYSICALHEIGHT, PHYSICALOFFSETX, PHYSICALWIDTH,
};
use windows::Win32::Graphics::Printing::{
    AbortPrinter, ClosePrinter, DOC_INFO_1W, DRIVER_INFO_8W, DocumentPropertiesW, EndDocPrinter, EndPagePrinter,
    EnumJobsW, EnumPrintersW, GetPrinterDriverW, GetPrinterW, JOB_CONTROL_DELETE, JOB_INFO_1W, JOB_STATUS_BLOCKED_DEVQ,
    JOB_STATUS_COMPLETE, JOB_STATUS_DELETED, JOB_STATUS_DELETING, JOB_STATUS_ERROR, JOB_STATUS_OFFLINE,
    JOB_STATUS_PAPEROUT, JOB_STATUS_PRINTED, JOB_STATUS_PRINTING, JOB_STATUS_USER_INTERVENTION, OpenPrinterW,
    PRINTER_ATTRIBUTE_WORK_OFFLINE, PRINTER_DRIVER_XPS, PRINTER_ENUM_CONNECTIONS, PRINTER_ENUM_LOCAL, PRINTER_HANDLE,
    PRINTER_INFO_2W, PRINTER_STATUS_DOOR_OPEN, PRINTER_STATUS_ERROR, PRINTER_STATUS_NOT_AVAILABLE,
    PRINTER_STATUS_OFFLINE, PRINTER_STATUS_PAPER_JAM, PRINTER_STATUS_PAPER_OUT, PRINTER_STATUS_PAUSED, SetJobW,
    StartDocPrinterW, StartPagePrinter, WritePrinter,
};
use windows::Win32::Storage::Xps::{DC_PAPERS, DeviceCapabilitiesW};
use windows::Win32::UI::WindowsAndMessaging::IDOK;
use windows::core::{HSTRING, PCWSTR, PWSTR};

/// Algunos controladores lo dejan puesto aunque impriman: no basta para negarse.
const VAGUE_ERROR: &str = "Windows reporta un error";
/// Cuánto se espera a que la impresora se recupere sola.
const STUCK: Duration = Duration::from_secs(8);
/// Una hoja que no termina en este tiempo, aunque Windows no diga por qué.
pub const TOO_LONG: Duration = Duration::from_secs(90);
/// Un documento de varias hojas sale página por página. Vendix espera diez minutos.
pub const PAGES_TOO_LONG: Duration = Duration::from_secs(8 * 60);

#[derive(Clone, Debug, Serialize)]
pub struct WinPrinter {
    pub name: String,
    pub driver: String,
    pub port: String,
    pub ready: bool,
    pub status: String,
    pub page: Option<DriverPage>,
    /// Puntos por pulgada a lo ancho, según el controlador. 0: no lo dice.
    pub dpi: u32,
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
        (PRINTER_STATUS_ERROR, VAGUE_ERROR),
    ] {
        if info.Status & bit != 0 {
            return Err(name);
        }
    }
    Ok(())
}

/// Medidas del papel y puntos por pulgada a lo ancho, según el controlador.
fn driver_page(name: &HSTRING, devmode: *const DEVMODEW) -> Option<(DriverPage, u32)> {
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
        let (dpi_x, dpi_y) = (cap(LOGPIXELSX), cap(LOGPIXELSY));
        let mm = |dots: f64, dpi: f64| (dots / dpi * 25.4 * 10.0).round() / 10.0;
        let page = (dpi_x > 0.0 && dpi_y > 0.0).then(|| {
            let page = DriverPage {
                paper_width_mm: mm(cap(PHYSICALWIDTH), dpi_x),
                paper_height_mm: mm(cap(PHYSICALHEIGHT), dpi_y),
                printable_width_mm: mm(cap(HORZRES), dpi_x),
                left_offset_mm: mm(cap(PHYSICALOFFSETX), dpi_x),
            };
            (page, dpi_x as u32)
        });
        let _ = DeleteDC(dc);
        page
    }
}

fn describe(i: &PRINTER_INFO_2W) -> WinPrinter {
    let name = text(i.pPrinterName);
    let state = status(i);
    let (page, dpi) = driver_page(&HSTRING::from(&name), i.pDevMode).unzip();
    WinPrinter {
        driver: text(i.pDriverName),
        port: text(i.pPortName),
        ready: state.is_ok(),
        status: state.err().unwrap_or("Lista").into(),
        page,
        dpi: dpi.unwrap_or_default(),
        name,
    }
}

/// Una impresora, como está ahora mismo.
pub fn find(name: &str) -> Result<WinPrinter, String> {
    Printer::open(name)?
        .info(describe)
        .ok_or_else(|| format!("Windows no informa cómo está la impresora «{name}»."))
}

/// El papel que usaría el controlador si se le pide una página de esa medida. Se
/// pregunta igual que WebView2 al imprimir, pero sin mandar nada: muchos aceptan el
/// pedido y devuelven su propio papel sin avisar.
pub fn accepted(p: &WinPrinter, width_mm: f64, height_mm: f64) -> Option<DriverPage> {
    let printer = Printer::open(&p.name).ok()?;
    let name = HSTRING::from(&p.name);
    let tenths = |mm: f64| (mm * 10.0).round().min(f64::from(i16::MAX)) as i16;
    unsafe {
        // Un controlador viejo sin lista de papeles puede cerrar la app al preguntarle;
        // Chromium hace esta misma revisión.
        if DeviceCapabilitiesW(&name, &HSTRING::from(&p.port), DC_PAPERS, None, None) <= 0 {
            return None;
        }
        let size = DocumentPropertiesW(None, printer.0, &name, None, None, 0);
        if size < size_of::<DEVMODEW>() as i32 {
            return None;
        }
        // Holgura: algunos controladores escriben más de lo que piden.
        let room = size as u32 * 2 + 8192;
        let (mut asked, mut got) = (Buffer::new(room), Buffer::new(room));
        let asked = asked.0.as_mut_ptr().cast::<DEVMODEW>();
        let got = got.0.as_mut_ptr().cast::<DEVMODEW>();
        if DocumentPropertiesW(None, printer.0, &name, Some(asked), None, DM_OUT_BUFFER.0) != IDOK.0 {
            return None;
        }
        // SAFETY: Windows llenó la estructura al inicio del bloque, que está alineado.
        let page = &mut (*asked).Anonymous1.Anonymous1;
        page.dmOrientation = DMORIENT_PORTRAIT as i16;
        page.dmPaperWidth = tenths(width_mm);
        page.dmPaperLength = tenths(height_mm);
        (*asked).dmFields |= DM_ORIENTATION | DM_PAPERWIDTH | DM_PAPERLENGTH;
        let mode = (DM_IN_BUFFER | DM_OUT_BUFFER).0;
        if DocumentPropertiesW(None, printer.0, &name, Some(got), Some(asked), mode) != IDOK.0 {
            return None;
        }
        driver_page(&name, got).map(|(page, _)| page)
    }
}

/// Los controladores modernos (versión 4 o XPS) se tragan los bytes directos: Windows
/// dice que imprimió y no sale nada. Si no se puede saber, se responde que no.
pub fn passes_raw(name: &str) -> bool {
    let Ok(printer) = Printer::open(name) else { return false };
    let mut needed = 0;
    let _ = unsafe { GetPrinterDriverW(printer.0, PCWSTR::null(), 8, None, &mut needed) };
    if needed == 0 {
        return false;
    }
    let mut buffer = Buffer::new(needed);
    let read = unsafe { GetPrinterDriverW(printer.0, PCWSTR::null(), 8, Some(buffer.bytes()), &mut needed) };
    if !read.as_bool() {
        return false;
    }
    // SAFETY: Windows llenó una estructura al inicio del bloque, que está alineado.
    let info = unsafe { &*buffer.0.as_ptr().cast::<DRIVER_INFO_8W>() };
    info.cVersion < 4 && info.dwPrinterDriverAttributes & PRINTER_DRIVER_XPS == 0
}

/// La impresora, si se le puede mandar algo. Con ella apagada o sin papel la hoja
/// quedaría en la cola de Windows y saldría después, por sorpresa.
pub fn ready(name: &str) -> Result<WinPrinter, Fault> {
    let p = find(name)?;
    if p.ready || p.status == VAGUE_ERROR {
        Ok(p)
    } else {
        Err(format!("No se envió: {}.", p.status.to_lowercase()).into())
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
    let mut out: Vec<WinPrinter> = infos.iter().map(describe).collect();
    out.sort_by_key(|p| p.name.to_lowercase());
    Ok(out)
}

struct QueuedJob {
    id: u32,
    document: String,
    status: u32,
}

impl QueuedJob {
    fn is(&self, bits: u32) -> bool {
        self.status & bits != 0
    }

    fn trouble(&self) -> Option<&'static str> {
        [
            (JOB_STATUS_PAPEROUT, "Sin papel"),
            (JOB_STATUS_OFFLINE, "Sin conexión"),
            (JOB_STATUS_USER_INTERVENTION, "La impresora necesita atención"),
            (JOB_STATUS_ERROR | JOB_STATUS_BLOCKED_DEVQ, "La impresora no responde"),
        ]
        .into_iter()
        .find_map(|(bits, name)| self.is(bits).then_some(name))
    }
}

fn unsure() -> Fault {
    Fault::doubtful("Windows dejó de informar qué pasó. Mira si salió en el papel.")
}

/// Trabajos de la cola con ese nombre de documento que todavía pueden salir.
pub fn jobs_named(name: &str, document: &str) -> Result<Vec<u32>, Fault> {
    let printer = Printer::open(name).map_err(|_| unsure())?;
    printer.named(document).ok_or_else(unsure)
}

/// Quita de la cola de Windows la hoja que quedó de antes de cerrarse la app.
/// `false`: no se pudo comprobar que ya no esté.
pub fn withdraw(name: &str, document: &str) -> bool {
    let Ok(printer) = Printer::open(name) else { return false };
    printer
        .named(document)
        .is_some_and(|ids| ids.is_empty() || printer.remove(&ids))
}

/// Espera a que esos trabajos salgan de la cola de Windows. Si se atascan los
/// quita: no deben salir solos más tarde, cuando alguien ya los mandó a otra parte.
/// `sent` son los que se enviaron: si en la cola hay menos, alguno ya salió.
pub fn settle(name: &str, ids: &[u32], sent: usize, limit: Duration) -> Result<(), Fault> {
    let printer = Printer::open(name).map_err(|_| unsure())?;
    let start = Instant::now();
    let mut stuck: Option<Instant> = None;
    let mut started = false;
    let why = loop {
        let jobs = printer.jobs().ok_or_else(unsure)?;
        let mine: Vec<&QueuedJob> = jobs
            .iter()
            .filter(|j| ids.contains(&j.id) && !j.is(JOB_STATUS_PRINTED | JOB_STATUS_COMPLETE))
            .collect();
        if mine.is_empty() {
            return Ok(());
        }
        if mine.iter().any(|j| j.is(JOB_STATUS_DELETING | JOB_STATUS_DELETED)) {
            return Err(Fault::doubtful(
                "Alguien la quitó de la cola de Windows. Mira si alcanzó a salir.",
            ));
        }
        started |= mine.len() < sent || mine.iter().any(|j| j.is(JOB_STATUS_PRINTING));
        let trouble = mine
            .iter()
            .find_map(|j| j.trouble())
            .or_else(|| printer.state().and_then(|(s, _)| s.err()));
        match trouble {
            Some(why) if stuck.get_or_insert_with(Instant::now).elapsed() > STUCK => break why,
            None if start.elapsed() > limit => break "La impresora no termina",
            Some(_) => {}
            None => stuck = None,
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    if !printer.remove(ids) {
        return Err(Fault::doubtful(format!(
            "{why}. Sigue en la cola de Windows y puede salir después: bórrala allí antes de repetir."
        )));
    }
    if started {
        return Err(Fault::doubtful(format!(
            "{why}. Mira si alcanzó a salir algo antes de repetir."
        )));
    }
    Err(format!("{why}. No salió y se quitó de la cola de Windows.").into())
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

    fn info<T>(&self, read: impl FnOnce(&PRINTER_INFO_2W) -> T) -> Option<T> {
        let mut needed = 0;
        let _ = unsafe { GetPrinterW(self.0, 2, None, &mut needed) };
        if needed == 0 {
            return None;
        }
        let mut buffer = Buffer::new(needed);
        unsafe { GetPrinterW(self.0, 2, Some(buffer.bytes()), &mut needed) }.ok()?;
        // SAFETY: Windows llenó una estructura al inicio del bloque, que está alineado.
        Some(read(unsafe { &*buffer.0.as_ptr().cast::<PRINTER_INFO_2W>() }))
    }

    /// Estado y trabajos en espera.
    fn state(&self) -> Option<(Result<(), &'static str>, u32)> {
        self.info(|i| (status(i), i.cJobs))
    }

    /// Los trabajos de la cola. `None`: Windows no contestó.
    fn jobs(&self) -> Option<Vec<QueuedJob>> {
        let (mut needed, mut count) = (0, 0);
        let first = unsafe { EnumJobsW(self.0, 0, 500, 1, None, &mut needed, &mut count) };
        if needed == 0 {
            return first.is_ok().then(Vec::new);
        }
        // Holgura por si entra otro trabajo entre las dos preguntas.
        let mut buffer = Buffer::new(needed + 4096);
        unsafe { EnumJobsW(self.0, 0, 500, 1, Some(buffer.bytes()), &mut needed, &mut count) }.ok()?;
        // SAFETY: Windows llenó `count` estructuras al inicio del bloque, que está alineado.
        let infos = unsafe { std::slice::from_raw_parts(buffer.0.as_ptr().cast::<JOB_INFO_1W>(), count as usize) };
        let read = |j: &JOB_INFO_1W| QueuedJob {
            id: j.JobId,
            document: text(j.pDocument),
            status: j.Status,
        };
        Some(infos.iter().map(read).collect())
    }

    fn named(&self, document: &str) -> Option<Vec<u32>> {
        let pending = |j: &&QueuedJob| j.document.contains(document) && !j.is(JOB_STATUS_PRINTED | JOB_STATUS_COMPLETE);
        Some(self.jobs()?.iter().filter(pending).map(|j| j.id).collect())
    }

    /// Quita esos trabajos. `false`: siguen en la cola o Windows no contesta.
    fn remove(&self, ids: &[u32]) -> bool {
        for id in ids {
            let _ = unsafe { SetJobW(self.0, *id, 0, None, JOB_CONTROL_DELETE) };
        }
        let end = Instant::now() + Duration::from_secs(5);
        loop {
            let left = self.jobs().is_none_or(|jobs| jobs.iter().any(|j| ids.contains(&j.id)));
            if !left || Instant::now() > end {
                return !left;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

impl Drop for Printer {
    fn drop(&mut self) {
        let _ = unsafe { ClosePrinter(self.0) };
    }
}

/// Manda los bytes tal cual: el controlador no los toca. Devuelve el trabajo.
pub fn send_raw(name: &str, title: &str, bytes: &[u8]) -> Result<u32, Fault> {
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
        let job = StartDocPrinterW(printer.0, 1, &doc);
        if job == 0 {
            return Err(failed("inicio").into());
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
        if result.is_err() {
            let _ = AbortPrinter(printer.0);
        } else if !EndDocPrinter(printer.0).as_bool() {
            result = Err(failed("cierre"));
        }
        // Windows pudo ir imprimiendo lo que ya tenía.
        result.map(|()| job).map_err(Fault::doubtful)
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
