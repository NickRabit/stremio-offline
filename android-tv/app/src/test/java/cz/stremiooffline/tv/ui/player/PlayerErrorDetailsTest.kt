package cz.stremiooffline.tv.ui.player

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.source.LoadEventInfo
import androidx.media3.exoplayer.source.MediaLoadData
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.Loader
import cz.stremiooffline.tv.playback.PlaybackMode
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
  fun `a library extractor EOF goes straight to repacking but transport failures still retry`() {
    fun delay(error: IOException) = LibraryReadPolicy.getRetryDelayMsFor(
      LoadErrorHandlingPolicy.LoadErrorInfo(LoadEventInfo(1, DataSpec(Uri.EMPTY), 0), MediaLoadData(C.DATA_TYPE_MEDIA), error, 1),
    )
    assertEquals(C.TIME_UNSET, delay(java.io.EOFException()))
    assertTrue(delay(IOException("connection reset")) >= 0)
    assertTrue(delay(IOException(java.io.EOFException())) >= 0)
  }

  @Test
  fun `only a short direct library read requests repacking`() {
    val error = PlaybackException("load", IOException(java.io.EOFException()), PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
    assertTrue(isShortLibraryRead(error, "episode.mkv", PlaybackMode.Direct))
    assertFalse(isShortLibraryRead(error, null, PlaybackMode.Direct))
    assertFalse(isShortLibraryRead(error, "episode.mkv", PlaybackMode.Online))
    val reset = PlaybackException("load", IOException("reset"), PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
    assertFalse(isShortLibraryRead(reset, "episode.mkv", PlaybackMode.Direct))
  }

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

  // Seen on a Matroska file cut short: the extractor reaches a sample before the format it belongs to.
  @Test
  fun `a file the extractor trips over is repacked, a television out of memory is not`() {
    fun load(cause: Throwable) =
      PlaybackException("Source error", Loader.UnexpectedLoaderException(cause), PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
    assertTrue(isContainerError(load(NullPointerException())))
    assertTrue(isDecoderError(load(IllegalStateException("bad track"))))
    assertFalse(isDecoderError(load(OutOfMemoryError())))
    assertFalse(isDecoderError(PlaybackException("reset", IOException("reset"), PlaybackException.ERROR_CODE_IO_UNSPECIFIED)))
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
