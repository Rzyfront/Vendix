package online.vendix.print

import online.vendix.print.nucleo.Android
import online.vendix.print.nucleo.Trouble
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Una falla que se le puede mostrar a la persona. */
fun fail(text: String): Nothing = throw Trouble.Failed(text)

/** Lo que el núcleo le pide a Android. Lo llama desde sus hilos, nunca desde el principal. */
class AndroidHost(private val app: PrintApp) : Android {
    private val renderer = Renderer(app)
    private val cables = Cables(app)

    /** Nada puede escapar hacia el núcleo sin convertirse en una falla suya. */
    private inline fun <T> guard(what: () -> T): T =
        try {
            what()
        } catch (e: Trouble) {
            throw e
        } catch (e: Throwable) {
            fail("Android no pudo hacerlo: ${e.message ?: e.javaClass.simpleName}")
        }

    override fun load(html: String, script: String) = guard { renderer.load(html, script) }

    override fun draw(widthMils: UInt, heightMils: UInt, width: UInt, height: UInt) = guard {
        renderer.draw(widthMils.toInt(), heightMils.toInt(), width.toInt(), height.toInt())
    }

    override fun check(key: String) = guard { cables.check(key) }

    override fun connect(key: String) = guard { cables.connect(key) }

    override fun send(bytes: ByteArray) = guard { cables.send(bytes) }

    override fun receive(waitMs: UInt) = guard { cables.receive(waitMs.toInt())?.toUByte() }

    override fun disconnect() = guard { cables.disconnect() }

    override fun protect(bytes: ByteArray) = guard { Vault.protect(bytes) }

    override fun unprotect(bytes: ByteArray) = guard { Vault.unprotect(bytes) }

    override fun now(): String = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date())

    override fun changed() = app.changed()

    override fun alert(title: String, text: String) = guard { Notices.alert(app, title, text) }
}
