package online.vendix.print

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.NotificationManager
import android.app.PendingIntent
import android.bluetooth.BluetoothClass
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.View
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import online.vendix.print.nucleo.Bridge
import online.vendix.print.nucleo.Line
import online.vendix.print.nucleo.PrinterView
import online.vendix.print.nucleo.View as Status

/** La pantalla: muestra [Status] y pasa lo que la persona toca. Cerrarla no detiene nada. */
class MainActivity : Activity() {
    private val app get() = application as PrintApp
    private val bridge: Bridge? get() = app.bridge
    private val memory by lazy { getSharedPreferences("pantalla", MODE_PRIVATE) }

    /** Lo último dibujado: redibujar igual le quitaría el foco a quien usa TalkBack. */
    private var printers: List<Any>? = null
    private var journal: List<Line>? = null

    /** Conexiones USB a las que ya se les pidió permiso; cambian al reconectar el cable. */
    private val asked = mutableSetOf<String>()

    private val onUsbAnswer = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            bridge?.refresh()
        }
    }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        setContentView(R.layout.pantalla)
        val filter = IntentFilter(USB_ANSWER)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(onUsbAnswer, filter, RECEIVER_NOT_EXPORTED)
        } else {
            @SuppressLint("UnspecifiedRegisterReceiverFlag")
            registerReceiver(onUsbAnswer, filter)
        }
        click(R.id.vincular) { pair() }
        find<EditText>(R.id.codigo).setOnEditorActionListener { _, _, _ -> pair().let { true } }
        click(R.id.desvincular) { unlink() }
        click(R.id.agregar) { add() }
        // En los ajustes y no con la pregunta de Android, que no sale más si ya la rechazaron.
        click(R.id.avisos_abrir) {
            go(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
        }
    }

    override fun onResume() {
        super.onResume()
        app.screen = ::show
        bridge?.refresh()
        app.changed()
        askForUsb()
    }

    override fun onPause() {
        app.screen = null
        super.onPause()
    }

    override fun onDestroy() {
        unregisterReceiver(onUsbAnswer)
        super.onDestroy()
    }

    // ---------------------------------------------------------------- dibujar

    private fun show(s: Status) {
        val (link, style) = when {
            !s.linked -> "Sin vincular" to Tone.GREY
            s.online -> "Conectado" to Tone.GOOD
            s.problem.isEmpty() -> "Conectando…" to Tone.GREY
            else -> "Sin conexión" to Tone.BAD
        }
        chip(find(R.id.conexion), link, style)

        find<TextView>(R.id.aviso).apply {
            text = if (s.testing) "Imprimiendo la prueba…" else s.notice.ifEmpty { s.problem }
            visibility = visible(text.isNotEmpty())
            val bad = !s.testing && (s.failed || s.notice.isEmpty())
            setBackgroundResource(if (bad) R.drawable.aviso_mal else R.drawable.aviso_bien)
            setTextColor(getColor(if (bad) R.color.error else R.color.primary_dark))
        }

        find<View>(R.id.sin_vincular).visibility = visible(!s.linked)
        find<View>(R.id.vinculado).visibility = visible(s.linked)
        find<TextView>(R.id.vincular).apply {
            isEnabled = !s.pairing
            text = if (s.pairing) "Vinculando…" else "Vincular"
        }
        find<TextView>(R.id.tienda).text = s.store
        find<TextView>(R.id.equipo).text = "Este equipo: ${s.name}" + when (s.openSheets) {
            0u -> ""
            1u -> " · 1 impresión en curso"
            else -> " · ${s.openSheets} impresiones en curso"
        }
        find<TextView>(R.id.version).text = "Versión ${s.version}"
        val notices = getSystemService(NotificationManager::class.java).areNotificationsEnabled()
        find<View>(R.id.avisos).visibility = visible(s.linked && !notices)
        showBattery(s.linked)

        val drawn = s.printers + s.testing
        if (drawn != printers) {
            printers = drawn
            fill(R.id.impresoras, s.printers, "Agrega tu impresora de tickets.") { printer(it, s.testing) }
        }
        if (s.journal != journal) {
            journal = s.journal
            fill(R.id.registro, s.journal, "Aquí queda cada impresión y cada falla.", ::line)
        }
    }

    private fun printer(p: PrinterView, testing: Boolean): View =
        layoutInflater.inflate(R.layout.impresora, find(R.id.impresoras), false).apply {
            findViewById<TextView>(R.id.nombre).text = p.name
            chip(findViewById(R.id.estado), p.state, if (p.ready) Tone.GOOD else Tone.BAD)
            findViewById<TextView>(R.id.en_vendix).text = p.inVendix?.let { "En Vendix: $it" } ?: p.key
            findViewById<TextView>(R.id.ajustar).apply {
                text = "${p.paperMm} mm"
                contentDescription = "Papel y resolución de ${p.name}: ${p.paperMm} mm"
                setOnClickListener { adjust(p) }
            }
            findViewById<View>(R.id.probar).apply {
                isEnabled = !testing
                contentDescription = "Imprimir prueba en ${p.name}"
                setOnClickListener {
                    val blocked = Cables.usbPrinters(context)
                        .firstOrNull { Cables.usbKey(it) == p.key && !Cables.usb(context).hasPermission(it) }
                    if (blocked == null) bridge?.test(p.key) else askForUsb(blocked, insist = true)
                }
            }
            findViewById<View>(R.id.quitar).apply {
                contentDescription = "Quitar ${p.name}"
                setOnClickListener {
                    confirm("¿Quitar ${p.name}?", "Lo que Vendix le mande a esta impresora no saldrá.", "Quitar") {
                        bridge?.remove(p.key)
                    }
                }
            }
        }

    private fun line(l: Line): View = TextView(this).apply {
        text = "${l.date}\n${l.text}"
        textSize = 13f
        setTextColor(getColor(if (l.bad) R.color.error else R.color.text))
        setPadding(0, px(10), 0, 0)
    }

    private fun <T> fill(id: Int, items: List<T>, empty: String, draw: (T) -> View) {
        val list = find<LinearLayout>(id)
        list.removeAllViews()
        items.forEach { list.addView(draw(it)) }
        if (items.isEmpty()) {
            list.addView(TextView(this).apply {
                text = empty
                setTextColor(getColor(R.color.muted))
                setPadding(0, px(10), 0, 0)
            })
        }
    }

    private enum class Tone(val background: Int, val color: Int) {
        GOOD(R.drawable.chip, R.color.primary_dark),
        GREY(R.drawable.chip_gris, R.color.muted),
        BAD(R.drawable.chip_mal, R.color.error),
    }

    private fun chip(view: TextView, text: String, tone: Tone) {
        view.text = text
        view.setBackgroundResource(tone.background)
        view.setTextColor(getColor(tone.color))
    }

    // --------------------------------------------------------------- batería

    /** Primero el permiso de Android; después, el ajuste propio de algunas marcas. */
    @SuppressLint("BatteryLife")
    private fun showBattery(linked: Boolean) {
        val exempt = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        val brand = Build.MANUFACTURER.lowercase() in STRICT_BRANDS && !memory.getBoolean(BRAND_DONE, false)
        find<View>(R.id.bateria).visibility = visible(linked && (!exempt || brand))
        find<View>(R.id.bateria_listo).visibility = visible(exempt)
        val open = find<TextView>(R.id.bateria_abrir)
        if (!exempt) {
            find<TextView>(R.id.bateria_texto).text = "Para que imprima con la pantalla apagada, permite que siga en segundo plano."
            open.text = "Permitir"
            open.setOnClickListener {
                go(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
            }
        } else {
            find<TextView>(R.id.bateria_texto).text =
                "Los equipos ${Build.MANUFACTURER} cierran las apps por su cuenta. En los ajustes de Vendix Print activa «Inicio automático» y pon la batería «Sin restricciones»."
            open.text = "Abrir ajustes"
            open.setOnClickListener {
                go(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            }
            click(R.id.bateria_listo) {
                memory.edit().putBoolean(BRAND_DONE, true).apply()
                app.changed()
            }
        }
    }

    // --------------------------------------------------------------- vínculo

    private fun pair() {
        val field = find<EditText>(R.id.codigo)
        val code = field.text.toString().trim()
        if (code.isEmpty()) return
        getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(field.windowToken, 0)
        bridge?.pair(code)
        field.text.clear()
        // Para el aviso fijo y el de una hoja que no salió.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), ASK_NOTICES)
        }
    }

    private fun unlink() = confirm(
        "¿Quitar el vínculo?",
        "Este equipo dejará de imprimir lo de esta tienda. Quítalo también en Vendix para que no le siga mandando hojas.",
        "Quitar vínculo",
    ) { bridge?.unlink() }

    // ------------------------------------------------------------ impresoras

    private fun add() {
        AlertDialog.Builder(this).setTitle("¿Cómo está conectada?")
            .setItems(arrayOf("Red o wifi", "Bluetooth", "Cable USB")) { _, choice ->
                when (choice) {
                    0 -> addNetwork()
                    1 -> addBluetooth()
                    else -> addUsb()
                }
            }
            .show()
    }

    private fun addNetwork() {
        val ip = field("Dirección IP, por ejemplo 192.168.1.50", InputType.TYPE_CLASS_PHONE)
        val port = field("Puerto", InputType.TYPE_CLASS_NUMBER).apply { setText("9100") }
        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(px(24), px(8), px(24), 0)
            addView(ip)
            addView(port)
        }
        AlertDialog.Builder(this).setTitle("Impresora de red").setView(form)
            .setPositiveButton("Seguir") { _, _ ->
                choosePaper("¿Qué papel usa?") { mm, dpi ->
                    bridge?.addNetwork(ip.text.toString(), port.text.toString(), mm, dpi)
                }
            }
            .setNegativeButton("Volver", null)
            .show()
    }

    private fun field(label: String, type: Int) = EditText(this).apply {
        hint = label
        inputType = type
    }

    @SuppressLint("MissingPermission")
    private fun addBluetooth() {
        if (!Cables.mayUseBluetooth(this)) {
            requestPermissions(arrayOf(Manifest.permission.BLUETOOTH_CONNECT), ASK_BLUETOOTH)
            return
        }
        val adapter = getSystemService(BluetoothManager::class.java)?.adapter
            ?: return toast("Este equipo no tiene Bluetooth.")
        val devices = if (adapter.isEnabled) adapter.bondedDevices.filter { it.bluetoothClass?.majorDeviceClass !in NEVER_PRINTERS } else emptyList()
        choose("Impresora Bluetooth", "Enciende el Bluetooth y empareja la impresora. El PIN casi siempre es 0000 o 1234.", devices, ::radioName) {
            choosePaper("¿Qué papel usa?") { mm, dpi -> bridge?.addCable(Cables.bluetoothKey(it), radioName(it), mm, dpi) }
        }.setNeutralButton("Emparejar otra") { _, _ -> go(Intent(Settings.ACTION_BLUETOOTH_SETTINGS)) }.show()
    }

    @SuppressLint("MissingPermission")
    private fun radioName(device: BluetoothDevice) = device.name ?: device.address

    private fun addUsb() {
        val devices = Cables.usbPrinters(this)
        choose("Impresora USB", "No se ve ninguna impresora. Conéctala con el adaptador, enciéndela y vuelve a intentar.", devices, ::cableName) {
            choosePaper("¿Qué papel usa?") { mm, dpi ->
                bridge?.addCable(Cables.usbKey(it), cableName(it), mm, dpi)
                askForUsb(it, insist = true)
            }
        }.show()
    }

    private fun cableName(device: UsbDevice) = device.productName?.trim()?.ifEmpty { null } ?: "Impresora USB"

    private fun <T> choose(title: String, empty: String, options: List<T>, name: (T) -> String, use: (T) -> Unit) =
        AlertDialog.Builder(this).setTitle(title).setNegativeButton("Volver", null).apply {
            if (options.isEmpty()) setMessage(empty)
            else setItems(options.map(name).toTypedArray()) { _, i -> use(options[i]) }
        }

    /** Las agregadas pierden el permiso al desconectar el cable. */
    private fun askForUsb() {
        val known = bridge?.view()?.printers.orEmpty().map { it.key }
        Cables.usbPrinters(this).filter { Cables.usbKey(it) in known }.forEach { askForUsb(it) }
    }

    /** [insist]: lo pidió la persona; se pregunta aunque antes haya dicho que no. */
    private fun askForUsb(device: UsbDevice, insist: Boolean = false) {
        val usb: UsbManager = Cables.usb(this)
        if (usb.hasPermission(device) || (!asked.add(device.deviceName) && !insist)) return
        // Android escribe la respuesta en este aviso, que solo puede llegar a esta app.
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
        val answer = Intent(USB_ANSWER).setPackage(packageName)
        usb.requestPermission(device, PendingIntent.getBroadcast(this, 0, answer, flags))
    }

    private fun adjust(p: PrinterView) =
        choosePaper("Papel de ${p.name}", p.paperMm to p.dpi) { mm, dpi -> bridge?.adjust(p.key, mm, dpi) }

    private fun choosePaper(title: String, current: Pair<UInt, UInt?>? = null, use: (UInt, UInt?) -> Unit) {
        // Papel y resolución: `null` es automática.
        val options = listOf(80u to null, 58u to null, 80u to 203u, 58u to 203u, 80u to 180u, 58u to 180u)
        val names = options.map { (mm, dpi) ->
            "$mm mm" + when (dpi) {
                null -> " · automático"
                180u -> " · 180 dpi" + if (mm == 80u) " (Epson TM-T88)" else ""
                else -> " · $dpi dpi"
            }
        }
        AlertDialog.Builder(this).setTitle(title)
            .setSingleChoiceItems(names.toTypedArray(), options.indexOf(current)) { dialog, i ->
                dialog.dismiss()
                use(options[i].first, options[i].second)
            }
            .setNegativeButton("Volver", null)
            .show()
    }

    override fun onRequestPermissionsResult(code: Int, names: Array<out String>, results: IntArray) {
        if (code != ASK_BLUETOOTH) return
        if (results.firstOrNull() == PackageManager.PERMISSION_GRANTED) {
            addBluetooth()
        } else {
            confirm(
                "Falta el permiso",
                "Para imprimir por Bluetooth, permite «Dispositivos cercanos» en los ajustes de la app.",
                "Abrir ajustes",
            ) { go(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }
        }
    }

    // ------------------------------------------------------------------ apoyo

    private fun <T : View> find(id: Int): T = findViewById(id)

    private fun click(id: Int, action: () -> Unit) = find<View>(id).setOnClickListener { action() }

    private fun visible(yes: Boolean) = if (yes) View.VISIBLE else View.GONE

    private fun px(dp: Int) = (dp * resources.displayMetrics.density).toInt()

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    private fun go(intent: Intent) {
        try {
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            toast("Este equipo no tiene esa pantalla de ajustes.")
        }
    }

    private fun confirm(title: String, text: String, yes: String, action: () -> Unit) {
        AlertDialog.Builder(this).setTitle(title).setMessage(text)
            .setPositiveButton(yes) { _, _ -> action() }
            .setNegativeButton("Volver", null)
            .show()
    }

    private companion object {
        const val USB_ANSWER = "online.vendix.print.USB"
        const val ASK_NOTICES = 1
        const val ASK_BLUETOOTH = 2
        const val BRAND_DONE = "marca_lista"

        /** Audífonos, parlantes y relojes. Lo demás se muestra: hay económicas que no dicen qué son. */
        val NEVER_PRINTERS = setOf(BluetoothClass.Device.Major.AUDIO_VIDEO, BluetoothClass.Device.Major.WEARABLE)

        /** Marcas que cierran apps aunque tengan el permiso de Android. */
        val STRICT_BRANDS = setOf(
            "xiaomi", "redmi", "poco", "huawei", "honor", "oppo", "realme", "oneplus", "vivo",
            "samsung", "tecno", "infinix", "itel", "meizu", "asus", "lenovo",
        )
    }
}
