package cz.stremiooffline.tv.ui.player

import android.net.Uri
import androidx.media3.common.PlaybackException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PlayerErrorDetailsTest {

  @Test
  fun `an HTTP response code and error code reach the player log details`() {
    val response = HttpDataSource.InvalidResponseCodeException(
      404,
      "Not Found",
      null as IOException?,
      emptyMap(),
      DataSpec(Uri.EMPTY),
      byteArrayOf(),
    )
    val error = PlaybackException(
      "network failed",
      response,
      PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
    )

    val details = playerErrorDetails(error, positionSeconds = 42)

    assertEquals("404", details["http"])
    assertEquals(
      PlaybackException.getErrorCodeName(PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS),
      details["code"],
    )
    assertEquals("InvalidResponseCodeException: Response code: 404", details["cause"])
    assertEquals("42", details["position"])
  }
}
