package cz.stremiooffline.tv.ui.player

import android.net.Uri
import androidx.media3.common.PlaybackException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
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

  @Test
  fun `a file that ends before its own index is repacked like one whose container is broken`() {
    assertTrue(isDecoderError(httpError(416)))
    assertTrue(isContainerError(httpError(416)))
    assertTrue(isContainerError(PlaybackException("broken", null, PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED)))
    assertFalse(isContainerError(PlaybackException("codec", null, PlaybackException.ERROR_CODE_DECODING_FAILED)))
    assertFalse(isDecoderError(httpError(502)))
  }

  private fun httpError(code: Int) = PlaybackException(
    "network failed",
    HttpDataSource.InvalidResponseCodeException(code, "", null as IOException?, emptyMap(), DataSpec(Uri.EMPTY), byteArrayOf()),
    PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS,
  )

  @Test
  fun `a media id the server forgot or a server that is away is lost media, other failures are not`() {
    assertTrue(isMediaLost(httpError(404)))
    assertTrue(isMediaLost(httpError(410)))
    assertTrue(isMediaLost(PlaybackException("refused", IOException(), PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED)))
    for (gateway in listOf(502, 503, 504)) assertTrue(isMediaLost(httpError(gateway)))
    assertFalse(isMediaLost(httpError(500)))
    assertFalse(isMediaLost(httpError(403)))
    assertFalse(isMediaLost(PlaybackException("broken", null, PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED)))
  }
}
