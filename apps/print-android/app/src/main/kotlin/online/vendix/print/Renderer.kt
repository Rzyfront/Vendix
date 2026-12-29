package online.vendix.print

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.print.PdfWriter
import android.print.PrintAttributes
import android.util.AndroidRuntimeException
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * El HTML de Vendix convertido en imagen, sin ventana: un WebView que nadie ve lo vuelve
 * PDF, igual que WebView2 en Windows, y Android dibuja el PDF a los puntos del cabezal.
 *
 * Se usa desde un solo hilo, que no es el principal.
 */
class Renderer(private val app: Context) {
    private class Page(val url: String, val html: ByteArray) {
        val ready = CountDownLatch(1)
    }

    private val main = Handler(Looper.getMainLooper())
    private var count = 0

    @Volatile
    private var page: Page? = null

    /** Solo se toca en el hilo principal. */
    private var web: WebView? = null
    private val close = Runnable {
        web?.destroy()
        web = null
    }

    fun load(html: String, script: String): Double {
        val next = Page("$ORIGIN/${++count}", (html + LETTERS).toByteArray())
        page = next
        onMain {
            main.removeCallbacks(close)
            val view = web ?: open().also { web = it }
            view.loadUrl(next.url)
        }
        if (!next.ready.await(LOAD_SECONDS, TimeUnit.SECONDS)) {
            onMain { web?.stopLoading() }
            next.ready.await(2, TimeUnit.SECONDS)
        }
        // Las letras se piden al acomodar la hoja; sin ellas mediría otra cosa.
        val limit = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        var state = run(STATE)
        while (state != "\"${next.url} loaded\"" && System.nanoTime() < limit) {
            Thread.sleep(20)
            state = run(STATE)
        }
        // Que nunca salga en blanco una hoja que no cargó.
        if (!state.startsWith("\"${next.url} ")) fail("La hoja no cargó.")
        return run(script).toDoubleOrNull() ?: fail("Android no midió la hoja.")
    }

    fun draw(widthMils: Int, heightMils: Int, width: Int, height: Int): List<ByteArray> {
        val file = File(app.cacheDir, "hoja.pdf")
        try {
            val paper = PrintAttributes.Builder()
                .setMediaSize(PrintAttributes.MediaSize("rollo", "Rollo", widthMils, heightMils))
                .setResolution(PrintAttributes.Resolution("rollo", "Rollo", PDF_DPI, PDF_DPI))
                .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
                .setColorMode(PrintAttributes.COLOR_MODE_COLOR)
                .build()
            val done = CompletableFuture<String?>()
            val mode = ParcelFileDescriptor.MODE_READ_WRITE or
                ParcelFileDescriptor.MODE_CREATE or ParcelFileDescriptor.MODE_TRUNCATE
            ParcelFileDescriptor.open(file, mode).use { output ->
                onMain {
                    val view = web ?: fail("La hoja se cerró antes de dibujarla.")
                    PdfWriter.write(view.createPrintDocumentAdapter("hoja"), paper, output) { done.complete(it) }
                }
                wait(done)?.let { fail("Android no dibujó la hoja: $it") }
            }
            val input = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
            return PdfRenderer(input).use { pdf ->
                List(pdf.pageCount) { n -> pdf.openPage(n).use { image(it, width, height) } }
            }
        } finally {
            // Trae datos de clientes.
            file.delete()
            page = null
            main.postDelayed(close, TimeUnit.MINUTES.toMillis(KEEP_MINUTES))
        }
    }

    private fun image(page: PdfRenderer.Page, width: Int, height: Int): ByteArray {
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.WHITE)
        page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_PRINT)
        val png = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, png)
        bitmap.recycle()
        return png.toByteArray()
    }

    /** La respuesta viene en JSON. */
    private fun run(script: String): String {
        val answer = CompletableFuture<String>()
        onMain { (web ?: fail("La hoja se cerró.")).evaluateJavascript(script) { answer.complete(it ?: "null") } }
        return wait(answer)
    }

    private fun <T> onMain(what: () -> T): T {
        val result = CompletableFuture<T>()
        main.post {
            try {
                result.complete(what())
            } catch (e: Throwable) {
                result.completeExceptionally(e)
            }
        }
        return wait(result)
    }

    private fun <T> wait(result: CompletableFuture<T>): T =
        try {
            result.get(LIMIT_SECONDS, TimeUnit.SECONDS)
        } catch (e: ExecutionException) {
            throw e.cause ?: e
        } catch (_: TimeoutException) {
            // Pudo quedar trabado: la siguiente hoja abre otro.
            main.post(close)
            fail("Android no respondió al preparar la hoja.")
        }

    @SuppressLint("SetJavaScriptEnabled")
    private fun open(): WebView {
        try {
            CookieManager.getInstance().setAcceptCookie(false)
        } catch (_: AndroidRuntimeException) {
            fail("A este equipo le falta «Android System WebView». Instálalo o actualízalo en Play Store y vuelve a intentar.")
        }
        return WebView(app).apply {
            settings.apply {
                // Solo corre lo que ajusta y mide la app: a la hoja se lo impide `RULES`.
                javaScriptEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                safeBrowsingEnabled = false
                // El tamaño de letra que la persona puso en Android no cambia el tiquete.
                textZoom = 100
                minimumFontSize = 1
                minimumLogicalFontSize = 1
            }
            webViewClient = Client()
            // Nunca se ve, y aun así importa.
            setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            layout(0, 0, 800, 1200)
        }
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url.toString()
            val current = page
            return when {
                url == current?.url -> answer("text/html", current.html.inputStream())
                url == "$ORIGIN/normal.ttf" -> answer("font/ttf", app.assets.open("letra-normal.ttf"))
                url == "$ORIGIN/negrita.ttf" -> answer("font/ttf", app.assets.open("letra-negrita.ttf"))
                // El logo y las imágenes de la tienda.
                !request.isForMainFrame && request.url.scheme in setOf("https", "data") -> null
                else -> answer("text/plain", "".byteInputStream(), 404)
            }
        }

        private fun answer(type: String, body: InputStream, status: Int = 200) = WebResourceResponse(
            type, "utf-8", status, if (status == 200) "OK" else "Not Found",
            mapOf("Content-Security-Policy" to RULES), body,
        )

        override fun onPageFinished(view: WebView, url: String) {
            page?.takeIf { it.url == url }?.ready?.countDown()
        }

        /** Sin esto Android cierra toda la app. */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (web === view) web = null
            view.destroy()
            page?.ready?.countDown()
            return true
        }
    }

    private companion object {
        /** No existe: todo lo que cuelga de aquí lo contesta `Client`. */
        const val ORIGIN = "https://hoja.invalid"
        const val RULES = "script-src 'none'; object-src 'none'; frame-src 'none'; connect-src 'none'; form-action 'none'"

        /** Android no trae Arial. Liberation Sans mide lo mismo letra por letra: con la de
         *  Android los renglones se cortarían en otra parte que en Windows. */
        const val LETTERS = "<style>" +
            "@font-face{font-family:Arial;font-weight:400;src:url($ORIGIN/normal.ttf)}" +
            "@font-face{font-family:Arial;font-weight:700;src:url($ORIGIN/negrita.ttf)}" +
            "</style>"
        const val STATE = "(()=>{document.body.offsetHeight;return location.href+' '+document.fonts.status})()"

        /** Un logo que no baja no puede dejar a la cocina sin comanda. */
        const val LOAD_SECONDS = 12L
        const val LIMIT_SECONDS = 45L
        const val PDF_DPI = 300

        /** El WebView ocupa memoria y tarda en abrir: se cierra tras este rato sin imprimir. */
        const val KEEP_MINUTES = 30L
    }
}
