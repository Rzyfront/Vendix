package online.vendix.print

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import online.vendix.print.nucleo.View

/**
 * Mantiene viva la app con la pantalla apagada. No imprime: eso es de [PrintApp]. Está
 * activo solo mientras el equipo tenga una tienda vinculada.
 */
class PrintService : Service() {
    private lateinit var awake: PowerManager.WakeLock
    private lateinit var wifi: WifiManager.WifiLock

    override fun onCreate() {
        super.onCreate()
        val notice = Notices.service(this, (application as PrintApp).bridge?.view())
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(Notices.SERVICE_ID, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        } else {
            startForeground(Notices.SERVICE_ID, notice)
        }
        running = this
        starting = false
        awake = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "VendixPrint:servicio")
        @Suppress("DEPRECATION")
        wifi = applicationContext.getSystemService(WifiManager::class.java)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "VendixPrint:servicio")
        awake.acquire()
        wifi.acquire()
        // Si se desvinculó mientras arrancaba, aquí se entera.
        (application as PrintApp).changed()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_STICKY

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        running = null
        awake.release()
        wifi.release()
        super.onDestroy()
    }

    /** Todo se toca en el hilo principal. */
    companion object {
        private var running: PrintService? = null
        private var starting = false

        fun sync(app: Context, view: View) {
            val service = running
            when {
                view.linked && service != null ->
                    app.getSystemService(NotificationManager::class.java)
                        .notify(Notices.SERVICE_ID, Notices.service(app, view))
                view.linked && !starting ->
                    try {
                        app.startForegroundService(Intent(app, PrintService::class.java))
                        starting = true
                    } catch (_: IllegalStateException) {
                        // Android no deja empezar desde atrás: empieza al abrir la app.
                    }
                !view.linked -> service?.stopSelf()
            }
        }
    }
}

/** Al encender el equipo o actualizar la app. Con el proceso abierto, [PrintApp] hace el resto. */
class StartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        (context.applicationContext as PrintApp).changed()
    }
}

object Notices {
    const val SERVICE_ID = 1

    /** Empieza en la hora: al reabrirse la app, un aviso nuevo no reemplaza uno sin atender. */
    private var lastAlert = (System.currentTimeMillis() / 1000).toInt()
    private const val SERVICE = "servicio"
    private const val ALERT = "fallas"

    fun prepare(app: Context) {
        app.getSystemService(NotificationManager::class.java).createNotificationChannels(
            listOf(
                NotificationChannel(SERVICE, "Vendix Print activo", NotificationManager.IMPORTANCE_LOW),
                NotificationChannel(ALERT, "Impresiones que no salieron", NotificationManager.IMPORTANCE_HIGH),
            ),
        )
    }

    fun service(app: Context, view: View?): Notification {
        val text = when {
            view == null || (!view.online && view.problem.isEmpty()) -> "Conectando con Vendix…"
            view.online -> "Conectado a ${view.store}"
            else -> "Sin conexión con Vendix. Vuelve a intentar sola."
        }
        val notice = base(app, SERVICE).setContentTitle("Vendix Print está activo").setContentText(text).setOngoing(true)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            notice.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return notice.build()
    }

    fun alert(app: Context, title: String, text: String) {
        val long = "$text Resuélvela en Vendix."
        val notice = base(app, ALERT).setContentTitle(title).setContentText(long)
            .setStyle(Notification.BigTextStyle().bigText(long)).setAutoCancel(true)
        app.getSystemService(NotificationManager::class.java).notify(++lastAlert, notice.build())
    }

    private fun base(app: Context, channel: String): Notification.Builder {
        val open = PendingIntent.getActivity(
            app, 0, Intent(app, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(app, channel)
            .setSmallIcon(R.drawable.aviso)
            .setColor(app.getColor(R.color.primary_dark))
            .setContentIntent(open)
    }
}
