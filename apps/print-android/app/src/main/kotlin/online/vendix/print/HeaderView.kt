package online.vendix.print

import android.content.Context
import android.util.AttributeSet
import android.view.View
import android.widget.LinearLayout

/** Pone sus partes en un renglón y, si no caben por la pantalla o la letra, una debajo de otra. */
class HeaderView(context: Context, attrs: AttributeSet) : LinearLayout(context, attrs) {
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val free = MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
        val parts = (0 until childCount).map(::getChildAt).filter { it.visibility != View.GONE }
        parts.forEach { it.measure(free, free) }
        val needed = parts.sumOf { it.measuredWidth } + (parts.size - 1) * dividerDrawable.intrinsicWidth
        orientation = if (needed > MeasureSpec.getSize(widthMeasureSpec)) VERTICAL else HORIZONTAL
        super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    }
}
