package cz.stremiooffline.tv.data

import android.content.Context
import android.os.Build
import cz.stremiooffline.tv.BuildConfig
import cz.stremiooffline.tv.update.UpdateCheck
import cz.stremiooffline.tv.update.UpdateFailure
import cz.stremiooffline.tv.update.UpdateState
import cz.stremiooffline.tv.update.versionOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal fun Context.installPermission(): String =
  if (Build.VERSION.SDK_INT < 26) "unknown" else runCatching {
    if (packageManager.canRequestPackageInstalls()) "allowed" else "blocked"
  }.getOrDefault("unknown")

internal fun tvUpdateReport(state: UpdateState, check: UpdateCheck, permission: String, requestId: String? = null): JsonObject = buildJsonObject {
  put("schema", 1)
  put("model", Build.MODEL.orEmpty().trim().take(80).ifEmpty { "Android TV" })
  put("sdk", Build.VERSION.SDK_INT)
  put("installed", BuildConfig.VERSION_NAME)
  put("installPermission", permission)
  put("check", check.result)
  put("attemptedAt", JsonPrimitive(check.attemptedAt))
  put("checkedAt", JsonPrimitive(check.checkedAt))
  put("target", JsonPrimitive(state.versionOrNull()))
  put("phase", when (state) {
    UpdateState.Off -> "off"
    UpdateState.Current -> "idle"
    is UpdateState.Installing -> "installing"
    is UpdateState.Ready -> "ready"
    is UpdateState.Downloading -> "downloading"
    is UpdateState.NeedsConfirmation -> "confirmation"
    is UpdateState.Failed -> "failed"
  })
  put("failure", JsonPrimitive(when ((state as? UpdateState.Failed)?.failure) {
    UpdateFailure.NotPublished -> "unpublished"
    UpdateFailure.Download -> "network"
    UpdateFailure.Storage -> "storage"
    UpdateFailure.Verify -> "verification"
    UpdateFailure.Install -> "install"
    null -> null
  }))
  if (requestId != null) put("requestId", requestId)
}
