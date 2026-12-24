package cz.stremiooffline.tv.ui.catalog

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognitionService
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Log
import androidx.annotation.StringRes
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import cz.stremiooffline.tv.R

sealed interface VoiceStatus {
  data object Idle : VoiceStatus

  /** The service was asked and has not opened the microphone yet. */
  data object Preparing : VoiceStatus
  data class Listening(val heard: String = "") : VoiceStatus
  data class Failed(@param:StringRes val message: Int) : VoiceStatus
}

/**
 * Listens inside the app through the television's recognition service. The recognizer's own
 * activity is no substitute: on Google TV it opens a search bar with a microphone that never
 * starts listening. Main thread only, as [SpeechRecognizer] requires.
 */
class VoiceRecognizer(private val context: Context, private val onResult: (String) -> Unit) {
  var status by mutableStateOf<VoiceStatus>(VoiceStatus.Idle)
    private set

  private val handler = Handler(Looper.getMainLooper())
  private var session: Session? = null

  fun start() {
    begin(recognitionServices(context), withLanguage = true)
  }

  /** Ends the phrase early; what was heard so far still becomes the answer. */
  fun finish() {
    val current = session ?: return
    if (status == VoiceStatus.Preparing) return cancel()
    runCatching { current.recognizer.stopListening() }
    current.answerWithin(FINISH_TIMEOUT_MS)
  }

  fun cancel() = end(VoiceStatus.Idle)

  fun fail(@StringRes message: Int) {
    val failed = VoiceStatus.Failed(message)
    end(failed)
    handler.postDelayed({ if (status === failed) status = VoiceStatus.Idle }, MESSAGE_MS)
  }

  private fun end(next: VoiceStatus) {
    handler.removeCallbacksAndMessages(null)
    val ended = session
    session = null
    // Below API 31 this unbinds a service that was never bound when the television has no default.
    ended?.let { runCatching { it.recognizer.destroy() } }
    status = next
  }

  private fun begin(services: List<ComponentName?>, withLanguage: Boolean) {
    end(VoiceStatus.Preparing)
    val service = services.first()
    val recognizer = runCatching {
      if (service == null) {
        SpeechRecognizer.createSpeechRecognizer(context)
      } else {
        SpeechRecognizer.createSpeechRecognizer(context, service)
      }
    }.getOrElse { return tryNext(services, withLanguage) }
    val next = Session(recognizer, services, withLanguage)
    session = next
    handler.postDelayed({ next.onError(SpeechRecognizer.ERROR_CLIENT) }, READY_TIMEOUT_MS)
    val intent = recognizerIntent(context).putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
    if (!withLanguage) intent.removeExtra(RecognizerIntent.EXTRA_LANGUAGE)
    // A vendor's service that is not open to other apps throws from the bind itself.
    runCatching {
      recognizer.setRecognitionListener(next)
      recognizer.startListening(intent)
    }.onFailure { next.onError(SpeechRecognizer.ERROR_CLIENT) }
  }

  private fun tryNext(services: List<ComponentName?>, withLanguage: Boolean) {
    if (services.size > 1) begin(services.drop(1), withLanguage) else fail(R.string.tv_voice_failed)
  }

  private inner class Session(
    val recognizer: SpeechRecognizer,
    private val services: List<ComponentName?>,
    private val withLanguage: Boolean,
  ) : RecognitionListener {
    private var ready = false
    private var heard = ""

    private val current get() = session === this

    private fun text(results: Bundle?): String =
      results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty().trim()

    private fun markReady() {
      if (!current || ready) return
      ready = true
      status = VoiceStatus.Listening()
      answerWithin(LISTEN_TIMEOUT_MS)
    }

    /** A service can die without a word, so every wait for one ends by itself. */
    fun answerWithin(millis: Long) {
      handler.removeCallbacksAndMessages(null)
      handler.postDelayed({ if (current) answer(heard) }, millis)
    }

    private fun answer(spoken: String) {
      if (spoken.isEmpty()) return fail(R.string.tv_voice_nothing_heard)
      end(VoiceStatus.Idle)
      onResult(spoken)
    }

    override fun onReadyForSpeech(params: Bundle?) = markReady()

    override fun onBeginningOfSpeech() = markReady()

    override fun onPartialResults(partialResults: Bundle?) {
      if (!current) return
      markReady()
      val partial = text(partialResults)
      if (partial.isEmpty()) return
      heard = partial
      status = VoiceStatus.Listening(partial)
      answerWithin(LISTEN_TIMEOUT_MS)
    }

    override fun onResults(results: Bundle?) {
      if (current) answer(text(results).ifEmpty { heard })
    }

    override fun onError(error: Int) {
      if (!current) return
      Log.w("VoiceRecognizer", "recognition error $error, service ${services.first()}")
      when (error) {
        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> answer(heard)
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> fail(R.string.tv_voice_denied)
        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE ->
          if (withLanguage) begin(services, withLanguage = false) else fail(R.string.tv_voice_failed)
        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> fail(R.string.tv_voice_failed)
        else ->
          if (ready) fail(R.string.tv_voice_failed) else tryNext(services, withLanguage)
      }
    }

    override fun onRmsChanged(rmsdB: Float) = Unit
    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() = Unit
    override fun onEvent(eventType: Int, params: Bundle?) = Unit
  }

  companion object {
    const val READY_TIMEOUT_MS = 6_000L
    const val LISTEN_TIMEOUT_MS = 20_000L
    const val FINISH_TIMEOUT_MS = 5_000L
    const val MESSAGE_MS = 8_000L

    /** The default service (null), then Google's by name. A television can have a service and no
     *  default one, and below API 31 asking for the missing default never answers at all. */
    private fun recognitionServices(context: Context): List<ComponentName?> {
      val hasDefault = runCatching {
        !Settings.Secure.getString(context.contentResolver, "voice_recognition_service").isNullOrEmpty()
      }.getOrDefault(true)
      val google = googleServices(context)
      return if (hasDefault || google.isEmpty()) listOf(null) + google else google
    }

    private fun googleServices(context: Context): List<ComponentName> =
      context.packageManager.queryIntentServices(Intent(RecognitionService.SERVICE_INTERFACE), 0)
        .map { ComponentName(it.serviceInfo.packageName, it.serviceInfo.name) }
        .filter { it.packageName.startsWith("com.google.android.") }
  }
}
