//! Datos del equipo: carpeta propia, hora local, versión de Windows, copia única.

use std::path::PathBuf;
use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError, HANDLE, HLOCAL, LocalFree, WAIT_OBJECT_0};
use windows::Win32::Security::Cryptography::{
    CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
};
use windows::Win32::System::Recovery::{REGISTER_APPLICATION_RESTART_FLAGS, RegisterApplicationRestart};
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::System::Threading::{CreateEventW, INFINITE, SetEvent, WaitForSingleObject};
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize};
use windows::core::{GUID, HSTRING, PCWSTR, w};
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

pub fn computer_name() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "PC con Windows".into())
}

/// Identificador al azar para esta instalación.
pub fn new_id() -> Result<String, String> {
    GUID::new().map(|g| format!("{g:?}")).map_err(|e| e.message())
}

/// Si Windows cierra la app para actualizarla, o si falla, la vuelve a abrir junto
/// al reloj. Sin esto una actualización dejaría la cocina sin imprimir.
pub fn reopen_after_update(arguments: &str) {
    let _ = unsafe { RegisterApplicationRestart(&HSTRING::from(arguments), REGISTER_APPLICATION_RESTART_FLAGS(0)) };
}

fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr().cast_mut(),
    }
}

/// Copia lo que entregó Windows y libera su memoria.
fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
    // SAFETY: Windows reservó `cbData` bytes en `pbData` y ahora son nuestros.
    unsafe {
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(Some(HLOCAL(out.pbData.cast())));
        bytes
    }
}

/// Cifra con la cuenta de Windows de la persona.
pub fn protect(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptProtectData(
            &blob(bytes),
            PCWSTR::null(),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )
    }
    .map_err(|e| format!("Windows no pudo proteger el vínculo: {}", e.message()))?;
    Ok(take(out))
}

pub fn unprotect(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut out = CRYPT_INTEGER_BLOB::default();
    unsafe {
        CryptUnprotectData(
            &blob(bytes),
            None,
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out,
        )
    }
    .ok()?;
    Some(take(out))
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
