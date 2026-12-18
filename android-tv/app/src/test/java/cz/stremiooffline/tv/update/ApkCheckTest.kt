package cz.stremiooffline.tv.update

import cz.stremiooffline.tv.Versions
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ApkCheckTest {
  private val installed = PackageFacts(
    packageName = "cz.stremiooffline.tv",
    versionCode = Versions.code("0.7.271").toLong(),
    signers = setOf("aa"),
  )

  @Test
  fun `matching facts pass and unreadable signatures do not fail verification`() {
    assertTrue(ApkCheck.matches(installed.copy(versionCode = Versions.code("0.7.272").toLong()), installed, "0.7.272"))
    assertTrue(ApkCheck.matches(installed.copy(versionCode = Versions.code("0.7.272").toLong(), signers = emptySet()), installed, "0.7.272"))
    assertTrue(ApkCheck.matches(installed.copy(versionCode = Versions.code("0.7.272").toLong()), installed.copy(signers = emptySet()), "0.7.272"))
  }

  @Test
  fun `another package version or readable signature fails verification`() {
    val good = installed.copy(versionCode = Versions.code("0.7.272").toLong())
    assertFalse(ApkCheck.matches(good.copy(packageName = "other"), installed, "0.7.272"))
    assertFalse(ApkCheck.matches(good.copy(versionCode = Versions.code("0.7.273").toLong()), installed, "0.7.272"))
    assertFalse(ApkCheck.matches(good.copy(signers = setOf("bb")), installed, "0.7.272"))
    assertFalse(ApkCheck.matches(null, installed, "0.7.272"))
  }
}
