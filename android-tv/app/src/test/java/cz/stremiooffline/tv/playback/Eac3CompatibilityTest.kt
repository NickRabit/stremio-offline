package cz.stremiooffline.tv.playback

import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class Eac3CompatibilityTest {

  private fun format(mime: String, channels: Int) = Format.Builder()
    .setSampleMimeType(mime)
    .setChannelCount(channels)
    .build()

  @Test
  fun `E-AC-3 7 1 decodes instead of using passthrough`() {
    assertTrue(needsEac3Downmix(format(MimeTypes.AUDIO_E_AC3, 8)))
  }

  @Test
  fun `supported E-AC-3 5 1 and other codecs keep their passthrough path`() {
    assertFalse(needsEac3Downmix(format(MimeTypes.AUDIO_E_AC3, 6)))
    assertFalse(needsEac3Downmix(format(MimeTypes.AUDIO_DTS, 8)))
    assertFalse(needsEac3Downmix(format(MimeTypes.AUDIO_RAW, 8)))
    assertFalse(needsEac3Downmix(format(MimeTypes.AUDIO_E_AC3, Format.NO_VALUE)))
  }
}
