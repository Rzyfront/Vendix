package android.print

import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor

/**
 * Pide el PDF de una hoja sin abrir la ventana de impresión. Va en este paquete porque
 * las clases que reciben la respuesta solo se pueden heredar desde aquí.
 */
object PdfWriter {
    /** [done] recibe `null` si salió bien. Se llama en el hilo principal. */
    fun write(
        document: PrintDocumentAdapter,
        paper: PrintAttributes,
        output: ParcelFileDescriptor,
        done: (String?) -> Unit,
    ) {
        document.onStart()
        val onLayout = object : PrintDocumentAdapter.LayoutResultCallback() {
            override fun onLayoutFinished(info: PrintDocumentInfo?, changed: Boolean) {
                val onWrite = object : PrintDocumentAdapter.WriteResultCallback() {
                    override fun onWriteFinished(pages: Array<out PageRange>?) = done(null)

                    override fun onWriteFailed(error: CharSequence?) = done("${error ?: "sin detalle"}")

                    override fun onWriteCancelled() = done("cancelado")
                }
                document.onWrite(arrayOf(PageRange.ALL_PAGES), output, CancellationSignal(), onWrite)
            }

            override fun onLayoutFailed(error: CharSequence?) = done("${error ?: "sin detalle"}")

            override fun onLayoutCancelled() = done("cancelado")
        }
        document.onLayout(paper, paper, CancellationSignal(), onLayout, Bundle())
    }
}
