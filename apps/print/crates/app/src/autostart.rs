//! Abrir con Windows. Hay dos mecanismos porque el paquete de la tienda no puede
//! escribir en el registro, y el `.exe` suelto no tiene tarea de inicio.

use crate::system::on_worker;
use windows::ApplicationModel::Activation::ActivationKind;
use windows::ApplicationModel::{AppInstance, StartupTask, StartupTaskState};
use windows::Win32::Foundation::APPMODEL_ERROR_NO_PACKAGE;
use windows::Win32::Storage::Packaging::Appx::GetCurrentPackageFullName;
use windows::core::HSTRING;
use windows_registry::CURRENT_USER;

/// Con esto Windows la abre solo junto al reloj, sin ventana.
pub const BACKGROUND_FLAG: &str = "--segundo-plano";
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// Aquí anota Windows lo que la persona apagó en el Administrador de tareas o en
/// Configuración → Inicio, sin tocar la entrada de `Run`.
const APPROVED_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
const NAME: &str = "VendixPrint";

pub fn is_packaged() -> bool {
    let mut len = 0;
    unsafe { GetCurrentPackageFullName(&mut len, None) != APPMODEL_ERROR_NO_PACKAGE }
}

/// ¿La abrió Windows al iniciar sesión (y no la persona)?
pub fn launched_by_windows() -> bool {
    if std::env::args().any(|a| a == BACKGROUND_FLAG) {
        return true;
    }
    is_packaged()
        && AppInstance::GetActivatedEventArgs()
            .and_then(|a| a.Kind())
            .is_ok_and(|k| k == ActivationKind::StartupTask)
}

fn task() -> windows::core::Result<StartupTask> {
    StartupTask::GetAsync(&HSTRING::from(NAME))?.join()
}

fn is_on(state: StartupTaskState) -> bool {
    state == StartupTaskState::Enabled || state == StartupTaskState::EnabledByPolicy
}

pub fn enabled() -> bool {
    if is_packaged() {
        return on_worker(|| task().and_then(|t| t.State()).is_ok_and(is_on)).unwrap_or(false);
    }
    CURRENT_USER.open(RUN_KEY).and_then(|k| k.get_string(NAME)).is_ok() && !blocked()
}

/// El primer byte es impar cuando está apagado.
fn blocked() -> bool {
    CURRENT_USER
        .open(APPROVED_KEY)
        .and_then(|k| k.get_value(NAME))
        .is_ok_and(|v| v.first().is_some_and(|b| b % 2 == 1))
}

/// La persona lo pidió en la app: también quita el bloqueo de Windows.
pub fn choose(on: bool) -> Result<(), String> {
    if on && !is_packaged() && blocked() {
        CURRENT_USER
            .create(APPROVED_KEY)
            .and_then(|k| k.remove_value(NAME))
            .map_err(|e| e.message())?;
    }
    set(on)
}

pub fn set(on: bool) -> Result<(), String> {
    if is_packaged() {
        return on_worker(move || {
            let task = task().map_err(|e| e.message())?;
            if !on {
                return task.Disable().map_err(|e| e.message());
            }
            let state = task
                .RequestEnableAsync()
                .and_then(|r| r.join())
                .map_err(|e| e.message())?;
            if is_on(state) {
                Ok(())
            } else {
                Err("Windows lo tiene desactivado. Actívalo en Configuración → Aplicaciones → Inicio.".into())
            }
        })?;
    }
    let key = CURRENT_USER.create(RUN_KEY).map_err(|e| e.message())?;
    if on {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        key.set_string(NAME, format!("\"{}\" {BACKGROUND_FLAG}", exe.display()))
            .map_err(|e| e.message())
    } else if key.get_string(NAME).is_ok() {
        key.remove_value(NAME).map_err(|e| e.message())
    } else {
        Ok(())
    }
}
