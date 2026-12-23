package cz.stremiooffline.tv.ui.player

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import cz.stremiooffline.tv.data.PictureZoomSteps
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

/** How far the picture is enlarged on top of Fit or Fill screen, kept per device like the fill. */
@Stable
class PictureZoom internal constructor(percent: Int, private val store: (Int) -> Unit) {
  var percent by mutableStateOf(PictureZoomSteps.clamp(percent))
    private set

  /** One step up or down; the ends hold, so a held key never jumps from 150 % back to off. */
  fun step(direction: Int) {
    val next = PictureZoomSteps.clamp(percent + direction * PictureZoomSteps.STEP)
    if (next == percent) return
    percent = next
    store(next)
  }

  /** OK goes round the steps: past 150 % it returns to off. */
  fun cycle() {
    val next = if (percent >= PictureZoomSteps.MAX) PictureZoomSteps.OFF else percent + PictureZoomSteps.STEP
    percent = next
    store(next)
  }
}

@Composable
fun rememberPictureZoom(): PictureZoom {
  val context = LocalContext.current
  return remember(context) {
    val preferences = TvPreferences(context)
    PictureZoom(preferences.pictureZoom) { preferences.pictureZoom = it }
  }
}
