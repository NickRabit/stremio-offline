package cz.stremiooffline.tv.ui.settings

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.TrackerConnectStatusDto
import cz.stremiooffline.tv.data.TrackerLinkDto
import cz.stremiooffline.tv.data.TrackerOverviewDto
import cz.stremiooffline.tv.ui.catalog.SidePanel
import cz.stremiooffline.tv.ui.components.FocusButton
import cz.stremiooffline.tv.ui.components.FocusButtonKind
import cz.stremiooffline.tv.ui.components.QrCode
import cz.stremiooffline.tv.ui.signin.messageRes
import cz.stremiooffline.tv.ui.theme.Tokens
import java.text.DateFormat
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import kotlinx.coroutines.android.awaitFrame

const val TagTraktConnect = "trakt_connect"
const val TagTraktCancel = "trakt_cancel"
const val TagTraktCode = "trakt_code"
const val TagTraktQr = "trakt_qr"
const val TagTraktSyncNow = "trakt_sync_now"
const val TagTraktDisconnect = "trakt_disconnect"
const val TagTraktDisconnectConfirm = "trakt_disconnect_confirm"

@Composable
internal fun traktRowValue(state: TraktState): String = when (state) {
  TraktState.Hidden -> ""
  TraktState.Loading -> stringResource(R.string.common_loading)
  is TraktState.Failed -> stringResource(state.failure.messageRes())
  is TraktState.Ready -> {
    val unavailable = traktCapabilityText(state.overview)
    when {
      unavailable != null -> unavailable
      traktLink(state.overview) != null -> stringResource(
        R.string.trakt_linked_as,
        traktLink(state.overview)?.serviceUserName.orEmpty(),
      )
      else -> stringResource(R.string.trakt_not_linked)
    }
  }
}

@Composable
fun TraktPanel(
  state: TraktState,
  onClose: () -> Unit,
  onConnect: () -> Unit,
  onCancelConnect: () -> Unit,
  onSync: () -> Unit,
  onAskDisconnect: () -> Unit,
  onCancelDisconnect: () -> Unit,
  onConfirmDisconnect: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val firstFocus = remember { FocusRequester() }
  val focusTarget = traktFocusTarget(state)
  val initialFocus = if (focusTarget == TraktFocus.None) null else firstFocus
  LaunchedEffect(focusTarget) {
    if (focusTarget == TraktFocus.None) return@LaunchedEffect
    awaitFrame()
    runCatching { firstFocus.requestFocus() }
  }

  SidePanel(
    title = stringResource(R.string.trakt_title),
    onClose = onClose,
    modifier = modifier,
    initialFocus = initialFocus,
  ) {
    when (state) {
      TraktState.Hidden -> Unit
      TraktState.Loading -> Text(stringResource(R.string.common_loading), color = Tokens.Muted, fontSize = 12.sp)
      is TraktState.Failed -> Text(
        stringResource(state.failure.messageRes()),
        color = Tokens.Red,
        fontSize = 12.sp,
        lineHeight = 17.sp,
      )
      is TraktState.Ready -> TraktReady(
        state = state,
        focusTarget = focusTarget,
        firstFocus = firstFocus,
        onConnect = onConnect,
        onCancelConnect = onCancelConnect,
        onSync = onSync,
        onAskDisconnect = onAskDisconnect,
        onCancelDisconnect = onCancelDisconnect,
        onConfirmDisconnect = onConfirmDisconnect,
      )
    }
    Text(
      stringResource(R.string.trakt_attribution),
      color = Tokens.Muted,
      fontSize = 9.5.sp,
      lineHeight = 14.sp,
    )
  }
}

@Composable
private fun TraktReady(
  state: TraktState.Ready,
  focusTarget: TraktFocus,
  firstFocus: FocusRequester,
  onConnect: () -> Unit,
  onCancelConnect: () -> Unit,
  onSync: () -> Unit,
  onAskDisconnect: () -> Unit,
  onCancelDisconnect: () -> Unit,
  onConfirmDisconnect: () -> Unit,
) {
  val overview = state.overview
  val link = traktLink(overview)
  val capabilityText = traktCapabilityText(overview)
  if (capabilityText != null) {
    Text(capabilityText, color = Tokens.Muted, fontSize = 12.sp, lineHeight = 17.sp)
    return
  }

  if (state.confirmDisconnect) {
    Text(
      stringResource(R.string.trakt_disconnect_confirm),
      color = Tokens.Muted,
      fontSize = 12.sp,
      lineHeight = 17.sp,
    )
    Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
      FocusButton(
        text = stringResource(R.string.common_cancel),
        onClick = onCancelDisconnect,
        enabled = !state.busy,
        modifier = Modifier
          .then(if (focusTarget == TraktFocus.Cancel) Modifier.focusRequester(firstFocus) else Modifier)
          .testTag(TagTraktCancel),
      )
      FocusButton(
        text = stringResource(R.string.trakt_disconnect),
        onClick = onConfirmDisconnect,
        enabled = !state.busy,
        kind = FocusButtonKind.Primary,
        modifier = Modifier.testTag(TagTraktDisconnectConfirm),
      )
    }
    return
  }

  val status = state.connect.status
  if (status == "pending") {
    PendingTrakt(
      connect = state.connect,
      busy = state.busy,
      focus = if (focusTarget == TraktFocus.Cancel) firstFocus else null,
      onCancel = onCancelConnect,
    )
    return
  }

  val terminalText = when (status) {
    "denied" -> R.string.trakt_denied
    "expired" -> R.string.trakt_expired
    "failed" -> R.string.trakt_failed
    else -> null
  }
  if (terminalText != null) {
    Text(stringResource(terminalText), color = Tokens.Red, fontSize = 12.sp, lineHeight = 17.sp)
    TraktConnectButton(
      enabled = !state.busy,
      focus = if (focusTarget == TraktFocus.Connect) firstFocus else null,
      onClick = onConnect,
    )
    return
  }

  val linkedName = link?.serviceUserName?.takeIf { it.isNotBlank() }
    ?: state.connect.serviceUserName?.takeIf { status == "linked" && it.isNotBlank() }
  if (linkedName == null) {
    Text(stringResource(R.string.trakt_not_linked), color = Tokens.Muted, fontSize = 12.sp)
    TraktConnectButton(
      enabled = !state.busy,
      focus = if (focusTarget == TraktFocus.Connect) firstFocus else null,
      onClick = onConnect,
    )
    return
  }

  ConnectedTrakt(
    link = link,
    linkedName = linkedName,
    busy = state.busy,
    focusTarget = focusTarget,
    firstFocus = firstFocus,
    onConnect = onConnect,
    onSync = onSync,
    onAskDisconnect = onAskDisconnect,
  )
}

@Composable
private fun PendingTrakt(
  connect: TrackerConnectStatusDto,
  busy: Boolean,
  focus: FocusRequester?,
  onCancel: () -> Unit,
) {
  val code = connect.userCode.orEmpty()
  val url = connect.verificationUrl.orEmpty()
  Text(stringResource(R.string.trakt_code_lead), color = Tokens.Muted, fontSize = 12.sp, lineHeight = 17.sp)
  Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
    Text(
      code,
      modifier = Modifier.weight(1f).testTag(TagTraktCode),
      color = Tokens.Text,
      fontSize = 28.sp,
      fontFamily = FontFamily.Monospace,
      fontWeight = FontWeight.Bold,
      letterSpacing = 2.sp,
      maxLines = 1,
    )
    if (url.isNotBlank()) {
      QrCode(url, Modifier.size(112.dp).testTag(TagTraktQr))
    }
  }
  if (url.isNotBlank()) {
    Text(url, color = Tokens.Text, fontSize = 11.sp, lineHeight = 16.sp)
  }
  Text(stringResource(R.string.trakt_waiting), color = Tokens.Muted, fontSize = 11.sp)
  FocusButton(
    text = stringResource(R.string.common_cancel),
    onClick = onCancel,
    enabled = !busy,
    modifier = Modifier
      .then(if (focus != null) Modifier.focusRequester(focus) else Modifier)
      .testTag(TagTraktCancel),
  )
}

@Composable
private fun TraktConnectButton(
  enabled: Boolean,
  focus: FocusRequester?,
  onClick: () -> Unit,
) {
  FocusButton(
    text = stringResource(R.string.trakt_connect),
    onClick = onClick,
    enabled = enabled,
    kind = FocusButtonKind.Primary,
    modifier = Modifier
      .then(if (focus != null) Modifier.focusRequester(focus) else Modifier)
      .testTag(TagTraktConnect),
  )
}

@Composable
private fun ConnectedTrakt(
  link: TrackerLinkDto?,
  linkedName: String,
  busy: Boolean,
  focusTarget: TraktFocus,
  firstFocus: FocusRequester,
  onConnect: () -> Unit,
  onSync: () -> Unit,
  onAskDisconnect: () -> Unit,
) {
  val syncing = link?.syncing == true
  Text(stringResource(R.string.trakt_linked_as, linkedName), color = Tokens.Text, fontSize = 14.sp, fontWeight = FontWeight.Bold)
  when (link?.state) {
    "needs-sign-in" -> Text(
      stringResource(R.string.trakt_needs_sign_in),
      color = Tokens.Red,
      fontSize = 11.sp,
      lineHeight = 16.sp,
    )
    "limit" -> Text(
      stringResource(R.string.trakt_limit),
      color = Tokens.Gold,
      fontSize = 11.sp,
      lineHeight = 16.sp,
    )
  }
  if ((link?.pending ?: 0) > 0) {
    Text(
      pluralStringResource(R.plurals.trakt_pending, link?.pending ?: 0, (link?.pending ?: 0).toString()),
      color = Tokens.Muted,
      fontSize = 11.sp,
    )
  }
  if ((link?.couldNotSend ?: 0) > 0) {
    Text(
      pluralStringResource(R.plurals.trakt_could_not_send, link?.couldNotSend ?: 0, (link?.couldNotSend ?: 0).toString()),
      color = Tokens.Muted,
      fontSize = 11.sp,
    )
  }
  Text(traktSyncLine(link), color = Tokens.Muted, fontSize = 11.sp, lineHeight = 16.sp)
  if ((link?.skipped ?: 0) > 0) {
    Text(
      stringResource(R.string.trakt_skipped, (link?.skipped ?: 0).toString()),
      color = Tokens.Muted,
      fontSize = 11.sp,
      lineHeight = 16.sp,
    )
  }

  Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
    if (link != null && link.state != "needs-sign-in") {
      FocusButton(
        text = stringResource(R.string.trakt_sync_now),
        onClick = onSync,
        enabled = !busy && !syncing,
        kind = FocusButtonKind.Primary,
        modifier = Modifier
          .then(if (focusTarget == TraktFocus.Sync) Modifier.focusRequester(firstFocus) else Modifier)
          .testTag(TagTraktSyncNow),
      )
    }
    if (link?.state == "needs-sign-in") {
      FocusButton(
        text = stringResource(R.string.trakt_connect),
        onClick = onConnect,
        enabled = !busy,
        kind = FocusButtonKind.Primary,
        modifier = Modifier
          .then(if (focusTarget == TraktFocus.Connect) Modifier.focusRequester(firstFocus) else Modifier)
          .testTag(TagTraktConnect),
      )
    }
    FocusButton(
      text = stringResource(R.string.trakt_disconnect),
      onClick = onAskDisconnect,
      enabled = !busy,
      modifier = Modifier
        .then(if (focusTarget == TraktFocus.Disconnect) Modifier.focusRequester(firstFocus) else Modifier)
        .testTag(TagTraktDisconnect),
    )
  }
}

@Composable
private fun traktSyncLine(link: TrackerLinkDto?): String {
  if (link?.syncing == true) return stringResource(R.string.trakt_syncing)
  val locale = LocalConfiguration.current.locales[0]
  val lastSync = link?.lastSyncAt
  val formatted = remember(lastSync, locale) { formatTraktLastSync(lastSync, locale) }
  return if (formatted != null) {
    stringResource(R.string.trakt_last_sync, formatted)
  } else {
    stringResource(R.string.trakt_not_synced)
  }
}

internal fun formatTraktLastSync(value: String?, locale: Locale): String? {
  val text = value?.takeIf { it.isNotBlank() }?.take(19) ?: return null
  val parsed = runCatching {
    SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.ROOT).apply {
      timeZone = TimeZone.getTimeZone("UTC")
      isLenient = false
    }.parse(text)
  }.getOrNull() ?: return null
  return DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT, locale).format(parsed)
}

@Composable
private fun traktCapabilityText(overview: TrackerOverviewDto): String? = when {
  !overview.enabled -> stringResource(R.string.trakt_unavailable)
  !overview.clientIdConfigured -> stringResource(R.string.trakt_no_client_id)
  !overview.keyAvailable -> stringResource(R.string.trakt_no_key)
  else -> null
}

private enum class TraktFocus {
  None,
  Connect,
  Cancel,
  Sync,
  Disconnect,
}

private fun traktFocusTarget(state: TraktState): TraktFocus {
  val ready = state as? TraktState.Ready ?: return TraktFocus.None
  val overview = ready.overview
  if (!overview.enabled || !overview.clientIdConfigured || !overview.keyAvailable || ready.busy) {
    return TraktFocus.None
  }
  if (ready.confirmDisconnect) return TraktFocus.Cancel
  if (ready.connect.status == "pending") return TraktFocus.Cancel
  if (ready.connect.status in setOf("denied", "expired", "failed")) return TraktFocus.Connect
  val link = traktLink(overview)
  val linked = link != null || ready.connect.status == "linked"
  if (!linked) return TraktFocus.Connect
  if (link == null) return TraktFocus.Disconnect
  if (link.state == "needs-sign-in") return TraktFocus.Connect
  return if (link.syncing == true) TraktFocus.Disconnect else TraktFocus.Sync
}
