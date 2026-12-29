package online.vendix.print

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Abre, envía y recibe por Bluetooth y USB. Qué se envía y qué significa lo decide el núcleo. */
class Cables(private val app: Context) {
    private interface Cable {
        fun send(bytes: ByteArray)
        fun receive(waitMs: Int): Int?
        fun close()
    }

    /** Solo lo usa el hilo que imprime. */
    private var open: Cable? = null

    fun check(key: String) {
        if (key.startsWith(BLUETOOTH)) paired(key) else allowed(key)
    }

    fun connect(key: String) {
        disconnect()
        open = if (key.startsWith(BLUETOOTH)) Radio(call(paired(key))) else plug(allowed(key))
    }

    fun send(bytes: ByteArray) = (open ?: fail("La impresora no está conectada.")).send(bytes)

    fun receive(waitMs: Int): Int? = open?.receive(waitMs)

    fun disconnect() {
        open?.close()
        open = null
    }

    // ------------------------------------------------------------- Bluetooth

    @SuppressLint("MissingPermission")
    private fun paired(key: String): BluetoothDevice {
        val adapter = app.getSystemService(BluetoothManager::class.java)?.adapter
            ?: fail("Este equipo no tiene Bluetooth.")
        if (!mayUseBluetooth(app)) fail("Falta el permiso de Bluetooth. Abre Vendix Print y dale permiso.")
        if (!adapter.isEnabled) fail("El Bluetooth está apagado.")
        return adapter.bondedDevices.firstOrNull { bluetoothKey(it) == key }
            ?: fail("Ya no está emparejada. Empareja la impresora en los ajustes de Bluetooth.")
    }

    @SuppressLint("MissingPermission")
    private fun call(device: BluetoothDevice): BluetoothSocket {
        // Algunas económicas no aceptan la conexión cifrada.
        for (open in listOf(device::createRfcommSocketToServiceRecord, device::createInsecureRfcommSocketToServiceRecord)) {
            val socket = open(SERIAL)
            try {
                socket.connect()
                return socket
            } catch (_: IOException) {
                socket.close()
            }
        }
        fail("No contesta. Revisa que esté encendida, cerca y que otro equipo no la esté usando.")
    }

    private class Radio(private val socket: BluetoothSocket) : Cable {
        private val clock = Executors.newSingleThreadScheduledExecutor()

        override fun send(bytes: ByteArray) {
            // Una impresora trabada no recibe más y `write` esperaría para siempre.
            for (start in bytes.indices step CHUNK) {
                val limit = clock.schedule({ socket.close() }, SEND_SECONDS, TimeUnit.SECONDS)
                socket.outputStream.write(bytes, start, minOf(CHUNK, bytes.size - start))
                limit.cancel(false)
            }
        }

        override fun receive(waitMs: Int): Int? {
            val limit = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(waitMs.toLong())
            while (socket.inputStream.available() == 0) {
                if (System.nanoTime() > limit) return null
                Thread.sleep(10)
            }
            return socket.inputStream.read()
        }

        override fun close() {
            clock.shutdownNow()
            socket.close()
        }
    }

    // ------------------------------------------------------------------- USB

    private fun allowed(key: String): UsbDevice {
        val device = usbPrinters(app).firstOrNull { usbKey(it) == key }
            ?: fail("Desconectada. Revisa el cable y que esté encendida.")
        if (!usb(app).hasPermission(device)) fail("Falta el permiso de USB. En Vendix Print toca «Imprimir prueba» y acéptalo.")
        return device
    }

    private fun plug(device: UsbDevice): Cable {
        val port = printerPort(device) ?: fail("Ese equipo USB no es una impresora.")
        val link = usb(app).openDevice(device) ?: fail("Android no pudo abrir la impresora. Desconecta el cable y vuelve a conectarlo.")
        if (!link.claimInterface(port, true)) {
            link.close()
            fail("Otra app está usando la impresora.")
        }
        if (port.alternateSetting != 0) link.setInterface(port)
        val ends = (0 until port.endpointCount).map(port::getEndpoint).filter { it.type == UsbConstants.USB_ENDPOINT_XFER_BULK }
        return Wired(
            link,
            port,
            ends.first { it.direction == UsbConstants.USB_DIR_OUT },
            ends.firstOrNull { it.direction == UsbConstants.USB_DIR_IN },
        )
    }

    private class Wired(
        private val link: UsbDeviceConnection,
        private val port: UsbInterface,
        private val output: UsbEndpoint,
        /** Las que no contestan no lo tienen. */
        private val input: UsbEndpoint?,
    ) : Cable {
        override fun send(bytes: ByteArray) {
            var at = 0
            while (at < bytes.size) {
                val size = minOf(CHUNK, bytes.size - at)
                val sent = link.bulkTransfer(output, bytes, at, size, TimeUnit.SECONDS.toMillis(SEND_SECONDS).toInt())
                if (sent <= 0) fail("La impresora dejó de recibir.")
                at += sent
            }
        }

        override fun receive(waitMs: Int): Int? {
            val input = input ?: return null
            val limit = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(waitMs.toLong())
            val answer = ByteArray(input.maxPacketSize)
            // Muchas contestan vacío mientras no tengan nada que decir.
            while (true) {
                val left = TimeUnit.NANOSECONDS.toMillis(limit - System.nanoTime()).toInt()
                if (left <= 0) return null
                if (link.bulkTransfer(input, answer, answer.size, left) > 0) return answer[0].toInt() and 0xFF
                Thread.sleep(5)
            }
        }

        override fun close() {
            link.releaseInterface(port)
            link.close()
        }
    }

    companion object {
        private const val BLUETOOTH = "Bluetooth "
        private const val CHUNK = 4096
        private const val SEND_SECONDS = 15L

        /** Puerto serie: el que usan las térmicas. */
        private val SERIAL = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")

        fun bluetoothKey(device: BluetoothDevice) = "$BLUETOOTH${device.address}"

        fun usbKey(device: UsbDevice) = "USB %04X:%04X".format(device.vendorId, device.productId)

        fun mayUseBluetooth(app: Context) = Build.VERSION.SDK_INT < Build.VERSION_CODES.S ||
            app.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED

        fun usb(app: Context): UsbManager = app.getSystemService(UsbManager::class.java)

        fun usbPrinters(app: Context) = usb(app).deviceList.values.filter { printerPort(it) != null }

        /** Por dónde se le escribe. Muchas Epson TM no se anuncian como impresora sino como
         *  equipo del fabricante, y reciben lo mismo. */
        private fun printerPort(device: UsbDevice): UsbInterface? {
            val ports = (0 until device.interfaceCount).map(device::getInterface).filter { port ->
                (0 until port.endpointCount).map(port::getEndpoint).any {
                    it.type == UsbConstants.USB_ENDPOINT_XFER_BULK && it.direction == UsbConstants.USB_DIR_OUT
                }
            }
            // El protocolo 4 es impresión por internet.
            return ports.firstOrNull { it.interfaceClass == UsbConstants.USB_CLASS_PRINTER && it.interfaceProtocol != 4 }
                ?: ports.firstOrNull { it.interfaceClass == UsbConstants.USB_CLASS_VENDOR_SPEC }
        }
    }
}
