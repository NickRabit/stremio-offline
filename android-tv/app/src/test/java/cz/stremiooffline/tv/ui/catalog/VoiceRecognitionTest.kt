@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.catalog

import android.Manifest
import android.app.Application
import android.content.ComponentName
import android.content.IntentFilter
import android.os.Bundle
import android.os.Looper
import android.provider.Settings
import android.speech.RecognitionService
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.activity.ComponentActivity
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.SearchScope
import cz.stremiooffline.tv.ui.FakeTvApi
import java.time.Duration
import java.util.Locale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSpeechRecognizer

/** The microphone through the platform's own recognizer rather than the screen's test seam. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w960dp-h540dp-xhdpi")
class VoiceRecognitionTest {

  @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

  private val app = ApplicationProvider.getApplicationContext<Application>()
  private val api = FakeTvApi()
  private var left = false

  @Before
  fun installRecognizer() {
    val service = ComponentName("com.google.android.katniss", "Recognition")
    shadowOf(app.packageManager).addServiceIfNotPresent(service)
    shadowOf(app.packageManager)
      .addIntentFilterForService(service, IntentFilter(RecognitionService.SERVICE_INTERFACE))
    setDefaultService(service.flattenToString())
  }

  private fun setDefaultService(service: String?) =
    Settings.Secure.putString(app.contentResolver, "voice_recognition_service", service)

  private fun letPass(millis: Long) {
    shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(millis + 1))
    compose.waitForIdle()
  }

  private fun allowMicrophone() = shadowOf(app).grantPermissions(Manifest.permission.RECORD_AUDIO)

  private fun mount() {
    compose.setContent {
      SearchScreen(
        api = api,
        scope = SearchScope(),
        onScopeChange = {},
        onOpenDetail = {},
        imageUrl = { null },
        onBackToCatalog = { left = true },
      )
    }
    compose.waitForIdle()
  }

  private fun press(key: Key) {
    compose.onRoot().performKeyInput { pressKey(key) }
    compose.waitForIdle()
  }

  private fun pressMic() {
    press(Key.DirectionRight)
    press(Key.DirectionRight)
    compose.onNodeWithTag(TagSearchVoice).assertIsFocused()
    press(Key.DirectionCenter)
  }

  private val recognizer get() = shadowOf(ShadowSpeechRecognizer.getLatestSpeechRecognizer())

  private fun words(vararg heard: String) = Bundle().apply {
    putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, arrayListOf(*heard))
  }

  private fun recognizer(event: ShadowSpeechRecognizer.() -> Unit) {
    compose.runOnUiThread { recognizer.event() }
    compose.waitForIdle()
  }

  private fun assertStatus(text: String) = compose.onNodeWithTag(TagVoiceStatus).assertTextEquals(text)

  @Test
  fun `a press listens in the app and opens no other screen`() {
    allowMicrophone()
    mount()
    pressMic()

    assertNull(shadowOf(compose.activity).nextStartedActivity)
    assertStatus("Starting the microphone…")
    recognizer { triggerOnReadyForSpeech(Bundle()) }
    assertStatus("Listening… speak now")
    val request = recognizer.lastRecognizerIntent
    assertEquals("en-US", request.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE))
    assertTrue(request.getBooleanExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false))
  }

  @Test
  fun `partial words show in the field and the final ones run the search`() {
    allowMicrophone()
    mount()
    pressMic()

    recognizer { triggerOnPartialResults(words("the thi")) }
    compose.onNodeWithTag(TagSearchInput).assertTextContains("the thi")
    assertTrue(api.searchRequests.isEmpty())

    recognizer { triggerOnResults(words("the third man")) }
    compose.onNodeWithTag(TagSearchInput).assertTextContains("the third man")
    assertEquals("the third man", api.searchRequests.single().query)
    compose.onNodeWithTag(TagVoiceStatus).assertDoesNotExist()
  }

  @Test
  fun `an empty final result falls back to the partial words`() {
    allowMicrophone()
    mount()
    pressMic()

    recognizer { triggerOnPartialResults(words("heat")) }
    recognizer { triggerOnResults(words("")) }

    assertEquals("heat", api.searchRequests.single().query)
  }

  @Test
  fun `silence is said out loud and the mic works again`() {
    allowMicrophone()
    mount()
    pressMic()
    recognizer { triggerOnError(SpeechRecognizer.ERROR_NO_MATCH) }
    assertStatus("I didn't hear anything. Press the microphone and try again.")

    press(Key.DirectionCenter)
    assertStatus("Starting the microphone…")
    recognizer { triggerOnResults(words("heat")) }
    assertEquals("heat", api.searchRequests.single().query)
  }

  @Test
  fun `without the permission the press asks for it first`() {
    mount()
    pressMic()

    val asked = shadowOf(compose.activity).nextStartedActivity
    assertNotNull(asked)
    assertTrue(
      asked.getStringArrayExtra("android.content.pm.extra.REQUEST_PERMISSIONS_NAMES")
        .orEmpty().contains(Manifest.permission.RECORD_AUDIO),
    )
  }

  @Test
  fun `a language the service lacks is retried without one`() {
    allowMicrophone()
    mount()
    pressMic()
    recognizer { triggerOnError(SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED) }

    assertStatus("Starting the microphone…")
    assertFalse(recognizer.lastRecognizerIntent.hasExtra(RecognizerIntent.EXTRA_LANGUAGE))
  }

  @Test
  fun `a missing default service is retried by name and then reported`() {
    allowMicrophone()
    mount()
    pressMic()
    val first = ShadowSpeechRecognizer.getLatestSpeechRecognizer()
    recognizer { triggerOnError(SpeechRecognizer.ERROR_CLIENT) }

    assertTrue(first !== ShadowSpeechRecognizer.getLatestSpeechRecognizer())
    assertStatus("Starting the microphone…")
    recognizer { triggerOnError(SpeechRecognizer.ERROR_CLIENT) }
    assertStatus("Voice search did not work. Try again, or type the title.")
  }

  @Test
  fun `a service that never answers does not listen for ever`() {
    allowMicrophone()
    mount()
    pressMic()
    repeat(2) { letPass(VoiceRecognizer.READY_TIMEOUT_MS) }

    assertStatus("Voice search did not work. Try again, or type the title.")
  }

  @Test
  fun `back stops listening before it leaves the page`() {
    allowMicrophone()
    mount()
    pressMic()

    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    compose.waitForIdle()
    compose.onNodeWithTag(TagVoiceStatus).assertDoesNotExist()
    assertFalse(left)

    compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }
    assertTrue(left)
  }

  @Test
  fun `without a default service Google's is asked at once`() {
    setDefaultService(null)
    allowMicrophone()
    mount()
    pressMic()
    recognizer { triggerOnError(SpeechRecognizer.ERROR_CLIENT) }

    assertStatus("Voice search did not work. Try again, or type the title.")
  }

  @Test
  fun `a service that dies while listening still ends with what was heard`() {
    allowMicrophone()
    mount()
    pressMic()
    recognizer { triggerOnReadyForSpeech(Bundle()) }
    recognizer { triggerOnPartialResults(words("heat")) }
    letPass(VoiceRecognizer.LISTEN_TIMEOUT_MS)

    assertEquals("heat", api.searchRequests.single().query)
  }

  @Test
  fun `a second press ends the phrase even when the service stays silent`() {
    allowMicrophone()
    mount()
    pressMic()
    recognizer { triggerOnReadyForSpeech(Bundle()) }
    press(Key.DirectionCenter)
    letPass(VoiceRecognizer.FINISH_TIMEOUT_MS)

    assertStatus("I didn't hear anything. Press the microphone and try again.")
  }

  @Test
  fun `typing while listening drops the voice and keeps the typed text`() {
    allowMicrophone()
    mount()
    pressMic()
    recognizer { triggerOnPartialResults(words("heat")) }
    val listening = recognizer
    compose.onNodeWithTag(TagSearchInput).performTextReplacement("alien")
    compose.waitForIdle()
    compose.runOnUiThread { listening.triggerOnResults(words("heat")) }
    compose.waitForIdle()

    compose.onNodeWithTag(TagVoiceStatus).assertDoesNotExist()
    compose.onNodeWithTag(TagSearchInput).assertTextContains("alien")
    assertTrue(api.searchRequests.isEmpty())
  }

  @Test
  fun `a language without a region gets its usual one`() {
    assertEquals("cs-CZ", speechLanguage(Locale("cs")))
    assertEquals("pt-BR", speechLanguage(Locale.forLanguageTag("pt-BR")))
  }
}
