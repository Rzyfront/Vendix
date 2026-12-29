package online.vendix.print

import android.app.Application
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import online.vendix.print.nucleo.Bridge
import online.vendix.print.nucleo.Device
import online.vendix.print.nucleo.View
import java.util.UUID

/**
 * Lo que imprime vive aquí, con el proceso. El servicio solo evita que Android lo cierre
 * y la pantalla solo lo muestra.
 */
class PrintApp : Application() {
    private val main = Handler(Looper.getMainLooper())

    /** `null` un instante, mientras arranca. */
    @Volatile
    var bridge: Bridge? = null
        private set

    /** La pantalla, si está abierta. */
    var screen: ((View) -> Unit)? = null

    override fun onCreate() {
        super.onCreate()
        Notices.prepare(this)
        val name = Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME) ?: Build.MODEL
        val system = "Android ${Build.VERSION.RELEASE} (${Build.MANUFACTURER} ${Build.MODEL})"
        // `noBackupFilesDir`: una copia de seguridad no debe llevar el vínculo a otro equipo.
        bridge = Bridge.open(
            noBackupFilesDir.path,
            Device(name, system, UUID.randomUUID().toString()),
            AndroidHost(this),
        )
        changed()
    }

    fun changed() {
        main.post {
            val view = bridge?.view() ?: return@post
            PrintService.sync(this, view)
            screen?.invoke(view)
        }
    }
}
