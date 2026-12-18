package cz.stremiooffline.tv.ui.player

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import cz.stremiooffline.tv.data.TvPreferences

/** Whether the picture fills the screen, kept per device like the speed. */
@Stable
class PictureFill internal constructor(on: Boolean, private val store: (Boolean) -> Unit) {
  var on by mutableStateOf(on)
    private set

  fun toggle() {
    on = !on
    store(on)
  }
}

@Composable
fun rememberPictureFill(): PictureFill {
  val context = LocalContext.current
  return remember(context) {
    val preferences = TvPreferences(context)
    PictureFill(preferences.pictureFill) { preferences.pictureFill = it }
  }
}
