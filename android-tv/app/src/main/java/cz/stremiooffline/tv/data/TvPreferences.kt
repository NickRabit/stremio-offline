package cz.stremiooffline.tv.data

import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged

/**
 * The device-local choices the TV keeps for itself: nothing here belongs to the account, so it
 * stays on this device instead of travelling through `/api/settings`.
 */
open class TvPreferences(context: Context) {
  private val prefs = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

  /** Off by default: a start declares the TV's real decoders so the server can hand the file over. */
  open var preferConversion: Boolean
    get() = prefs.getBoolean(KEY_PREFER_CONVERSION, false)
    set(value) {
      prefs.edit().putBoolean(KEY_PREFER_CONVERSION, value).apply()
    }

  /** Off by default: the picture goes dark for a moment when the television changes its mode. */
  open var matchFrameRate: Boolean
    get() = prefs.getBoolean(KEY_MATCH_FRAME_RATE, false)
    set(value) {
      prefs.edit().putBoolean(KEY_MATCH_FRAME_RATE, value).apply()
    }

  /** The player's speed, kept per device like the web's `player-speed`; 1 when nothing was chosen. */
  open var playbackSpeed: Float
    get() = prefs.getFloat(KEY_PLAYBACK_SPEED, 1f)
    set(value) {
      prefs.edit().putFloat(KEY_PLAYBACK_SPEED, value).apply()
    }

  /**
   * The player's two sound switches, kept on this device. Until 0.8.31 they were one, Night audio:
   * a switch nobody has touched since takes its value, so a TV that had it on sounds the same.
   */
  open var dialogueBoost: Boolean
    get() = prefs.getBoolean(KEY_DIALOGUE_BOOST, prefs.getBoolean(KEY_NIGHT_AUDIO, false))
    set(value) {
      prefs.edit().putBoolean(KEY_DIALOGUE_BOOST, value).apply()
    }

  open var loudnessLevel: Boolean
    get() = prefs.getBoolean(KEY_LOUDNESS_LEVEL, prefs.getBoolean(KEY_NIGHT_AUDIO, false))
    set(value) {
      prefs.edit().putBoolean(KEY_LOUDNESS_LEVEL, value).apply()
    }

  open var pictureFill: Boolean
    get() = prefs.getBoolean(KEY_PICTURE_FILL, false)
    set(value) {
      prefs.edit().putBoolean(KEY_PICTURE_FILL, value).apply()
    }

  /** How far the picture is enlarged, in percent; 100 leaves it as Fit or Fill screen draws it. */
  open var pictureZoom: Int
    get() = PictureZoomSteps.clamp(prefs.getInt(KEY_PICTURE_ZOOM, PictureZoomSteps.OFF))
    set(value) {
      prefs.edit().putInt(KEY_PICTURE_ZOOM, PictureZoomSteps.clamp(value)).apply()
    }

  open var idleScreenMinutes: Int
    get() = prefs.getInt(KEY_IDLE_SCREEN_MINUTES, 10)
    set(value) {
      prefs.edit().putInt(KEY_IDLE_SCREEN_MINUTES, value).apply()
    }

  /** Whether a phone signed in to the same account may play titles here and control them. */
  open var playFromPhone: Boolean
    get() = prefs.getBoolean(KEY_PLAY_FROM_PHONE, true)
    set(value) {
      prefs.edit().putBoolean(KEY_PLAY_FROM_PHONE, value).apply()
    }

  /** [playFromPhone] now and after every change of it. */
  fun playFromPhoneChanges(): Flow<Boolean> = callbackFlow {
    // The preferences hold the listener weakly; this scope keeps it alive.
    val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
      if (key == KEY_PLAY_FROM_PHONE) trySend(playFromPhone)
    }
    prefs.registerOnSharedPreferenceChangeListener(listener)
    trySend(playFromPhone)
    awaitClose { prefs.unregisterOnSharedPreferenceChangeListener(listener) }
  }.conflate().distinctUntilChanged()

  /** The source order this device uses for playback; null follows the account's `streamSort`. */
  open var deviceStreamSort: String?
    get() = prefs.getString(KEY_DEVICE_STREAM_SORT, null)
    set(value) {
      prefs.edit().apply {
        if (value == null) remove(KEY_DEVICE_STREAM_SORT) else putString(KEY_DEVICE_STREAM_SORT, value)
      }.apply()
    }

  open var deviceStreamSortAway: String?
    get() = prefs.getString(KEY_DEVICE_STREAM_SORT_AWAY, null)
    set(value) {
      prefs.edit().apply {
        if (value == null) remove(KEY_DEVICE_STREAM_SORT_AWAY) else putString(KEY_DEVICE_STREAM_SORT_AWAY, value)
      }.apply()
    }

  open var deviceName: String?
    get() = prefs.getString(KEY_DEVICE_NAME, null)
    set(value) {
      prefs.edit().apply {
        if (value == null) remove(KEY_DEVICE_NAME) else putString(KEY_DEVICE_NAME, value)
      }.apply()
    }

  open var autoUpdate: Boolean
    get() = prefs.getBoolean(KEY_AUTO_UPDATE, true)
    set(value) {
      prefs.edit().putBoolean(KEY_AUTO_UPDATE, value).apply()
    }

  var updateWorkId: String?
    get() = prefs.getString("update_work_id", null)
    set(value) { prefs.edit().putString("update_work_id", value).apply() }

  var lastInstallAttempt: String?
    get() = prefs.getString("last_install_attempt", null)
    set(value) {
      // The installer can terminate this process immediately after commit.
      @Suppress("ApplySharedPref")
      prefs.edit().putString("last_install_attempt", value).commit()
    }

  open var updateDeferredAt: Long?
    get() = prefs.longOrNull(KEY_UPDATE_DEFERRED_AT)
    set(value) {
      prefs.edit().putLongOrRemove(KEY_UPDATE_DEFERRED_AT, value).apply()
    }

  open var updateLastCheckAt: Long?
    get() = prefs.longOrNull(KEY_UPDATE_LAST_CHECK_AT)
    set(value) {
      prefs.edit().putLongOrRemove(KEY_UPDATE_LAST_CHECK_AT, value).apply()
    }

  open var updateFailedVersion: String?
    get() = prefs.getString(KEY_UPDATE_FAILED_VERSION, null)
    set(value) {
      prefs.edit().putStringOrRemove(KEY_UPDATE_FAILED_VERSION, value).apply()
    }

  open var updateFailedAt: Long?
    get() = prefs.longOrNull(KEY_UPDATE_FAILED_AT)
    set(value) {
      prefs.edit().putLongOrRemove(KEY_UPDATE_FAILED_AT, value).apply()
    }

  open var updateFailureCount: Int
    get() = prefs.getInt(KEY_UPDATE_FAILURE_COUNT, 0)
    set(value) {
      prefs.edit().apply { if (value <= 0) remove(KEY_UPDATE_FAILURE_COUNT) else putInt(KEY_UPDATE_FAILURE_COUNT, value) }.apply()
    }

  open var updateFailedReason: String?
    get() = prefs.getString(KEY_UPDATE_FAILED_REASON, null)
    set(value) {
      prefs.edit().putStringOrRemove(KEY_UPDATE_FAILED_REASON, value).apply()
    }

  open var updateStagedVersion: String?
    get() = prefs.getString(KEY_UPDATE_STAGED_VERSION, null)
    set(value) {
      prefs.edit().putStringOrRemove(KEY_UPDATE_STAGED_VERSION, value).apply()
    }

  open var updateSessionId: Int?
    get() = prefs.intOrNull(KEY_UPDATE_SESSION_ID)
    set(value) {
      prefs.edit().putIntOrRemove(KEY_UPDATE_SESSION_ID, value).apply()
    }

  open var updateNeedsConfirmation: String?
    get() = prefs.getString(KEY_UPDATE_NEEDS_CONFIRMATION, null)
    set(value) {
      prefs.edit().putStringOrRemove(KEY_UPDATE_NEEDS_CONFIRMATION, value).apply()
    }

  open var updateServerOrigin: String?
    get() = prefs.getString(KEY_UPDATE_SERVER_ORIGIN, null)
    set(value) {
      prefs.edit().putStringOrRemove(KEY_UPDATE_SERVER_ORIGIN, value).apply()
    }

  /** The last browser-requested update, kept until this signed-in update scope ends. */
  open var updateRequestId: String?
    get() = prefs.getString(KEY_UPDATE_REQUEST_ID, null)
    set(value) {
      prefs.edit().putStringOrRemove(KEY_UPDATE_REQUEST_ID, value).apply()
    }

  open var updateInstallToken: Long?
    get() = prefs.longOrNull(KEY_UPDATE_INSTALL_TOKEN)
    set(value) {
      prefs.edit().putLongOrRemove(KEY_UPDATE_INSTALL_TOKEN, value).apply()
    }

  open var updateCheckResult: String?
    get() = prefs.getString(KEY_UPDATE_CHECK_RESULT, null)
    set(value) {
      prefs.edit().putStringOrRemove(KEY_UPDATE_CHECK_RESULT, value).apply()
    }

  open var updateCheckAttemptedAt: Long?
    get() = prefs.longOrNull(KEY_UPDATE_CHECK_ATTEMPTED_AT)
    set(value) {
      prefs.edit().putLongOrRemove(KEY_UPDATE_CHECK_ATTEMPTED_AT, value).apply()
    }

  open var updateCheckCheckedAt: Long?
    get() = prefs.longOrNull(KEY_UPDATE_CHECK_CHECKED_AT)
    set(value) {
      prefs.edit().putLongOrRemove(KEY_UPDATE_CHECK_CHECKED_AT, value).apply()
    }

  private fun android.content.SharedPreferences.longOrNull(key: String): Long? =
    if (contains(key)) getLong(key, 0L) else null

  private fun android.content.SharedPreferences.intOrNull(key: String): Int? =
    if (contains(key)) getInt(key, 0) else null

  private fun android.content.SharedPreferences.Editor.putLongOrRemove(key: String, value: Long?) = apply {
    if (value == null) remove(key) else putLong(key, value)
  }

  private fun android.content.SharedPreferences.Editor.putIntOrRemove(key: String, value: Int?) = apply {
    if (value == null) remove(key) else putInt(key, value)
  }

  private fun android.content.SharedPreferences.Editor.putStringOrRemove(key: String, value: String?) = apply {
    if (value == null) remove(key) else putString(key, value)
  }

  companion object {
    const val FILE = "stremio_offline_tv_prefs"
    const val KEY_PREFER_CONVERSION = "prefer_conversion"
    const val KEY_MATCH_FRAME_RATE = "match_frame_rate"
    const val KEY_PLAYBACK_SPEED = "playback_speed"
    /** Only read, for the two switches that replaced it. */
    const val KEY_NIGHT_AUDIO = "night_audio"
    const val KEY_DIALOGUE_BOOST = "dialogue_boost"
    const val KEY_LOUDNESS_LEVEL = "loudness_level"
    const val KEY_PICTURE_FILL = "picture_fill"
    const val KEY_PICTURE_ZOOM = "picture_zoom"
    const val KEY_IDLE_SCREEN_MINUTES = "idle_screen_minutes"
    const val KEY_PLAY_FROM_PHONE = "play_from_phone"
    const val KEY_DEVICE_STREAM_SORT = "device_stream_sort"
    const val KEY_DEVICE_STREAM_SORT_AWAY = "device_stream_sort_away"
    const val KEY_DEVICE_NAME = "device_name"
    const val KEY_AUTO_UPDATE = "auto_update"
    const val KEY_UPDATE_DEFERRED_AT = "update_deferred_at"
    const val KEY_UPDATE_LAST_CHECK_AT = "update_last_check_at"
    const val KEY_UPDATE_FAILED_VERSION = "update_failed_version"
    const val KEY_UPDATE_FAILED_AT = "update_failed_at"
    const val KEY_UPDATE_FAILURE_COUNT = "update_failure_count"
    const val KEY_UPDATE_FAILED_REASON = "update_failed_reason"
    const val KEY_UPDATE_STAGED_VERSION = "update_staged_version"
    const val KEY_UPDATE_SESSION_ID = "update_session_id"
    const val KEY_UPDATE_NEEDS_CONFIRMATION = "update_needs_confirmation"
    const val KEY_UPDATE_SERVER_ORIGIN = "update_server_origin"
    const val KEY_UPDATE_REQUEST_ID = "update_request_id"
    const val KEY_UPDATE_INSTALL_TOKEN = "update_install_token"
    const val KEY_UPDATE_CHECK_RESULT = "update_check_result"
    const val KEY_UPDATE_CHECK_ATTEMPTED_AT = "update_check_attempted_at"
    const val KEY_UPDATE_CHECK_CHECKED_AT = "update_check_checked_at"
    val IDLE_SCREEN_CHOICES = listOf(0, 5, 10, 15, 30)
  }
}

/** The zoom steps the player offers: off at 100 %, then 5 % at a time up to 150 %. */
object PictureZoomSteps {
  const val OFF = 100
  const val MAX = 150
  const val STEP = 5

  fun clamp(percent: Int): Int = (percent.coerceIn(OFF, MAX) / STEP) * STEP
}
