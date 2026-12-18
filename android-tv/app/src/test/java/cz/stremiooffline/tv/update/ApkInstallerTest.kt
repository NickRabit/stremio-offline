package cz.stremiooffline.tv.update

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ApkInstallerTest {
  private val context: Context = ApplicationProvider.getApplicationContext()

  @Test
  fun `a staged session exists until it is abandoned`() {
    val file = File(context.cacheDir, "update.apk").apply { writeBytes(byteArrayOf(1, 2, 3)) }

    val sessionId = ApkInstaller.stage(context, file, silent = true)

    assertTrue(ApkInstaller.exists(context, sessionId))
    ApkInstaller.abandon(context, sessionId)
    assertFalse(ApkInstaller.exists(context, sessionId))
    ApkInstaller.abandon(context, sessionId)
    ApkInstaller.abandon(context, Int.MAX_VALUE)
  }
}
