package cz.stremiooffline.tv.data

import android.media.MediaCodecInfo.CodecCapabilities
import android.media.MediaCodecInfo.CodecProfileLevel
import android.media.MediaFormat
import androidx.media3.exoplayer.dash.DashMediaSource
import androidx.media3.exoplayer.hls.HlsMediaSource
import cz.stremiooffline.tv.playback.onlineMediaSource
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.MediaCodecInfoBuilder
import org.robolectric.shadows.ShadowMediaCodecList

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ProtectedPictureTest {
  private fun decoder(name: String, required: Boolean, tunneled: Boolean = false) {
    val format = MediaFormat().apply {
      setString(MediaFormat.KEY_MIME, "video/hevc")
      setFeatureEnabled(CodecCapabilities.FEATURE_SecurePlayback, required)
      setFeatureEnabled(CodecCapabilities.FEATURE_TunneledPlayback, tunneled)
    }
    val able = MediaCodecInfoBuilder.CodecCapabilitiesBuilder.newBuilder().setMediaFormat(format)
      .setColorFormats(intArrayOf(CodecCapabilities.COLOR_FormatYUV420Flexible))
      .setProfileLevels(arrayOf(CodecProfileLevel().apply { profile = CodecProfileLevel.HEVCProfileMain10; level = CodecProfileLevel.HEVCMainTierLevel5 }))
      .setRequiredFeatures(listOfNotNull(CodecCapabilities.FEATURE_SecurePlayback.takeIf { required }, CodecCapabilities.FEATURE_TunneledPlayback.takeIf { tunneled }).toTypedArray()).build()
    ShadowMediaCodecList.addCodec(MediaCodecInfoBuilder.newBuilder().setName(name).setCapabilities(able).build())
  }

  @Test
  fun `a decoder that does nothing but protected films counts`() {
    decoder("c2.maker.hevc.decoder.secure", required = true)
    assertEquals(OnlineDeviceDto(secure = true, hevc = true), protectedPicture(RuntimeEnvironment.getApplication()))
  }

  @Test
  fun `a decoder that cannot take protected films does not`() {
    decoder("c2.maker.hevc.decoder", required = false)
    assertEquals(OnlineDeviceDto(secure = true), protectedPicture(RuntimeEnvironment.getApplication()))
  }

  @Test
  fun `a decoder that needs the sound tied to the picture does not either`() {
    decoder("c2.maker.hevc.decoder.secure.tunneled", required = true, tunneled = true)
    assertEquals(OnlineDeviceDto(secure = true), protectedPicture(RuntimeEnvironment.getApplication()))
  }

  @Test
  fun `Android 7 0 is not offered a film in HLS`() {
    val film = StreamDto(sourceId = "s1", online = OnlineHandleDto(kind = "online-drm", variants = listOf(OnlineVariantDto("widevine", "hls"))))
    fun offered(hls: Boolean) = offerOnline(listOf(film), hls) { true }.single().playable
    assertEquals(listOf(false, true), listOf(offered(false), offered(true)))
  }

  @Test
  fun `a film is read in the form its address says`() {
    fun source(name: String) = onlineMediaSource(OkHttpClient(), "http://server.local/api/online/p1/$name", "http://server.local/api/online/p1/license")
    assertTrue(source("manifest.m3u8") is HlsMediaSource)
    assertTrue(source("dash/film/manifest.mpd") is DashMediaSource)
  }
}
