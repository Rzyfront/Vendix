//! Datos del equipo: carpeta propia, hora local, versión de Windows, copia única.

use std::path::PathBuf;
use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError, HANDLE, WAIT_OBJECT_0};
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::System::Threading::{CreateEventW, INFINITE, SetEvent, WaitForSingleObject};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
use windows::core::w;
use windows_registry::LOCAL_MACHINE;

/// `%LOCALAPPDATA%\VendixPrint`. Instalada como paquete, Windows la redirige a la suya.
pub fn data_dir() -> Result<PathBuf, String> {
    let base = std::env::var_os("LOCALAPPDATA").ok_or("Windows no informó la carpeta del usuario")?;
    let dir = PathBuf::from(base).join("VendixPrint");
    std::fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear la carpeta de la app: {e}"))?;
    Ok(dir)
}

pub fn now() -> String {
    let t = unsafe { GetLocalTime() };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond
    )
}

pub fn windows_version() -> String {
    let Ok(key) = LOCAL_MACHINE.open(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion") else {
        return "desconocida".into();
    };
    let read = |name: &str| key.get_string(name).unwrap_or_default();
    let build = read("CurrentBuild");
    let mut name = read("ProductName");
    // Windows 11 sigue diciendo «Windows 10» en ese dato.
    if build.parse::<u32>().is_ok_and(|b| b >= 22_000) {
        name = name.replace("Windows 10", "Windows 11");
    }
    format!("{name} {} (compilación {build})", read("DisplayVersion"))
}

/// Las funciones modernas de Windows se esperan en un hilo aparte: esperar en el
/// de la ventana la congelaría.
pub fn on_worker<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    std::thread::spawn(move || {
        let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
        f()
    })
    .join()
    .map_err(|_| "Falló una función de Windows".to_owned())
}

/// Señal con nombre: existe mientras haya una copia abierta y sirve para pedirle
/// que muestre su ventana.
pub struct SingleInstance(HANDLE);

// SAFETY: un identificador de evento se puede usar desde cualquier hilo.
unsafe impl Send for SingleInstance {}

impl SingleInstance {
    /// `None` si ya había otra copia; con `show`, se le pide que muestre su ventana.
    pub fn acquire(show: bool) -> Result<Option<Self>, String> {
        unsafe {
            let event = CreateEventW(None, false, false, w!("Local\\VendixPrint.Mostrar")).map_err(|e| e.message())?;
            if GetLastError() != ERROR_ALREADY_EXISTS {
                return Ok(Some(Self(event)));
            }
            if show {
                SetEvent(event).map_err(|e| e.message())?;
            }
            Ok(None)
        }
    }

    /// Llama a `f` cada vez que otra copia pide mostrar la ventana.
    pub fn listen(self, f: impl Fn() + Send + 'static) {
        std::thread::spawn(move || {
            let this = self;
            while unsafe { WaitForSingleObject(this.0, INFINITE) } == WAIT_OBJECT_0 {
                f();
            }
        });
    }
}
