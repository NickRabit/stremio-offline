package cz.stremiooffline.tv.ui.player

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.data.PartyDto
import cz.stremiooffline.tv.data.PartyMemberDto
import cz.stremiooffline.tv.party.PartyNotice
import cz.stremiooffline.tv.party.PartyRoom
import cz.stremiooffline.tv.ui.catalog.PanelOption
import cz.stremiooffline.tv.ui.catalog.SidePanel
import cz.stremiooffline.tv.ui.components.QrCode
import cz.stremiooffline.tv.ui.components.outlineIcon
import cz.stremiooffline.tv.ui.shell.Hint
import cz.stremiooffline.tv.ui.signin.messageRes
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.android.awaitFrame
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The lengths are compared once both have settled after a change of source or title. */
private const val CUT_SETTLE_MS = 1_500L
private const val CUT_SHOWN_MS = 12_000L

const val TagPartyPanel = "party_panel"
const val TagPartyCode = "party_code"
const val TagPartyQr = "party_qr"
const val TagPartyLeave = "party_leave"
const val TagPartyOnlyMe = "party_only_me"
const val TagPartyNewCode = "party_new_code"
const val TagPartySays = "party_says"
const val TagPartyNotice = "party_notice"

/** Two people side by side. */
internal val PeopleIcon = outlineIcon("People") {
  moveTo(5f, 7.5f); arcTo(3.5f, 3.5f, 0f, true, true, 12f, 7.5f); arcTo(3.5f, 3.5f, 0f, true, true, 5f, 7.5f)
  moveTo(2f, 20f); lineTo(2f, 18f); arcTo(4f, 4f, 0f, false, true, 6f, 14f)
  lineTo(11f, 14f); arcTo(4f, 4f, 0f, false, true, 15f, 18f); lineTo(15f, 20f)
  moveTo(16f, 4.2f); arcTo(3.5f, 3.5f, 0f, false, true, 16f, 10.8f)
  moveTo(19f, 14.2f); arcTo(4f, 4f, 0f, false, true, 22f, 18f); lineTo(22f, 20f)
}

/** The Watch together button of the controls. */
class PartyButton(val text: String, val label: String, val focus: FocusRequester, val onClick: () -> Unit)

@Composable
internal fun partyButton(seat: PartySeat, position: Double, started: Boolean): PartyButton? {
  if (!started || !seat.offered) return null
  val members = seat.party?.members?.size ?: 0
  return PartyButton(
    text = if (members > 1) members.toString() else stringResource(R.string.party_action),
    label = stringResource(R.string.party_title),
    focus = seat.focus,
  ) { if (seat.party == null) seat.start(position) else seat.panelOpen = true }
}

/** What watching together draws over the picture: who is being waited for, and the panel. */
@Composable
internal fun PartyLayer(seat: PartySeat, link: (String) -> String, duration: Double, onPanelClosed: () -> Unit) {
  val party = seat.party ?: return
  val says = when {
    !seat.connected -> stringResource(R.string.party_reconnecting)
    seat.apart -> stringResource(R.string.party_alone)
    party.timeline.waiting && party.waitingFor.isNotEmpty() -> stringResource(R.string.party_waiting_for, party.waitingFor.joinToString(", "))
    else -> null
  }
  val cut = seat.otherCut(duration)
  OfferOtherCut(seat, cut, free = says == null && !seat.noticed && !seat.panelOpen, known = duration > 0)
  val shown = says ?: if (seat.cutOffered) stringResource(R.string.party_other_cut) else null
  if (shown != null && !seat.noticed) {
    Box(Modifier.fillMaxSize().padding(top = 32.dp), contentAlignment = Alignment.TopCenter) {
      Hint(shown, Modifier.testTag(TagPartySays).semantics { liveRegion = LiveRegionMode.Polite })
    }
  }
  val room = seat.room
  if (!seat.panelOpen || room == null) return
  val closed by rememberUpdatedState(onPanelClosed)
  DisposableEffect(Unit) { onDispose { closed() } }
  PartyPanel(seat, party, room, link, cut != null)
}

/** Says it once for each pair of lengths, when nothing else is being said. */
@Composable
private fun OfferOtherCut(seat: PartySeat, cut: Pair<Long, Long>?, free: Boolean, known: Boolean) {
  var said by remember { mutableStateOf<Pair<Long, Long>?>(null) }
  LaunchedEffect(cut, free, known) {
    if (known && cut == null) said = null
    if (cut == null || !free || said == cut) return@LaunchedEffect
    delay(CUT_SETTLE_MS)
    seat.cutOffered = true
    try {
      delay(CUT_SHOWN_MS)
      said = cut
    } finally {
      seat.cutOffered = false
    }
  }
}

@Composable
private fun PartyPanel(seat: PartySeat, party: PartyDto, room: PartyRoom, link: (String) -> String, otherCut: Boolean) {
  val scope = rememberCoroutineScope()
  var left by remember { mutableIntStateOf(room.codeLeft()) }
  LaunchedEffect(party.canInvite) {
    if (party.canInvite && room.codeLeft() == 0) room.renewCode()
    while (true) {
      left = room.codeLeft()
      delay(500)
    }
  }
  // The remote starts at the top, on what is there to be read, and never on Leave.
  val first = remember { FocusRequester() }
  val invites = party.canInvite && left > 0
  LaunchedEffect(invites) {
    awaitFrame()
    runCatching { first.requestFocus() }
  }
  SidePanel(
    title = stringResource(R.string.party_title),
    onClose = { seat.panelOpen = false },
    modifier = Modifier.testTag(TagPartyPanel),
    initialFocus = first,
  ) {
    if (otherCut) Note(stringResource(R.string.party_other_cut))
    if (party.canInvite) {
      Note(stringResource(R.string.party_invite_hint))
      val code = room.code?.value
      if (code != null && left > 0) {
        Row(
          Modifier.readable(first).padding(10.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
          QrCode(link(code), Modifier.size(124.dp).testTag(TagPartyQr))
          Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
              code.chunked(4).joinToString("\n"),
              color = Tokens.Text,
              fontSize = 24.sp,
              lineHeight = 30.sp,
              fontWeight = FontWeight.ExtraBold,
              letterSpacing = 3.sp,
              modifier = Modifier.testTag(TagPartyCode),
            )
            Note(stringResource(R.string.party_code_valid, playbackClock(left.toDouble())))
          }
        }
      } else {
        PanelOption(
          text = stringResource(R.string.party_new_code),
          onClick = { scope.launch { room.renewCode() } },
          modifier = Modifier.focusRequester(first).testTag(TagPartyNewCode),
        )
      }
    }
    Text(
      stringResource(R.string.party_members),
      color = Tokens.Text,
      fontSize = 13.sp,
      fontWeight = FontWeight.Bold,
      modifier = Modifier.padding(top = 8.dp),
    )
    Column(
      (if (party.canInvite) Modifier else Modifier.readable(first)).fillMaxWidth().padding(vertical = 4.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) { party.members.forEach { Member(it, alone = party.members.size == 1) } }
    if (party.host && party.members.size > 1) {
      val on = party.control == "host"
      PanelOption(
        text = stringResource(R.string.party_only_me),
        supportingText = if (on) stringResource(R.string.tv_on) + " · " + stringResource(R.string.party_only_me_note)
        else stringResource(R.string.tv_off),
        selected = on,
        onClick = { room.hostOnly(!on) },
        modifier = Modifier.testTag(TagPartyOnlyMe),
      )
    }
    if (!party.canControl) Note(stringResource(R.string.party_host_controls))
    PanelOption(
      text = stringResource(R.string.party_leave),
      onClick = seat::leave,
      modifier = Modifier.testTag(TagPartyLeave),
    )
  }
}

/** Something to read that takes the remote, so the panel can be scrolled past it. */
@Composable
private fun Modifier.readable(focus: FocusRequester): Modifier {
  var focused by remember { mutableStateOf(false) }
  return focusRequester(focus)
    .onFocusChanged { focused = it.isFocused }
    .focusable()
    .then(if (focused) Modifier.border(1.5.dp, Tokens.Accent2, RoundedCornerShape(8.dp)) else Modifier)
}

@Composable
private fun Note(text: String) = Text(text, color = Tokens.Muted, fontSize = 11.sp, lineHeight = 15.sp)

@Composable
private fun Member(member: PartyMemberDto, alone: Boolean) {
  Row(
    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    Box(Modifier.size(7.dp).background(if (member.status == "ready") Tokens.Green else Tokens.Muted, CircleShape))
    Column {
      val you = if (member.you) " (" + stringResource(R.string.party_you) + ")" else ""
      Text(member.name + you, color = Tokens.Text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
      val facts = listOfNotNull(
        member.device,
        if (member.host) stringResource(R.string.party_host) else null,
        if (alone && member.status == "ready") null else stringResource(statusRes(member.status)),
      )
      if (facts.isNotEmpty()) Note(facts.joinToString(" · "))
    }
  }
}

private fun statusRes(status: String): Int = when (status) {
  "ready" -> R.string.party_status_ready
  "stalled" -> R.string.party_status_stalled
  "apart" -> R.string.party_status_apart
  "lost" -> R.string.party_status_lost
  else -> R.string.party_status_loading
}

/** What just happened in the party, on whatever screen the viewer is. */
@Composable
fun PartyNoticeHint(notice: PartyNotice) {
  Box(Modifier.fillMaxSize().padding(top = 32.dp), contentAlignment = Alignment.TopCenter) {
    Hint(noticeText(notice), Modifier.testTag(TagPartyNotice).semantics { liveRegion = LiveRegionMode.Polite })
  }
}

@Composable
private fun noticeText(notice: PartyNotice): String = when (notice) {
  PartyNotice.Ended -> stringResource(R.string.party_ended)
  PartyNotice.NoAccess -> stringResource(R.string.party_no_access)
  PartyNotice.HostControls -> stringResource(R.string.party_host_controls)
  is PartyNotice.Failed -> when (notice.error.messageKey) {
    "err.partyTitle" -> stringResource(R.string.err_party_title)
    "err.partyGone" -> stringResource(R.string.err_party_gone)
    "err.partyCode" -> stringResource(R.string.err_party_code)
    "err.partyFull" -> stringResource(R.string.err_party_full)
    "err.partyBusy" -> stringResource(R.string.err_party_busy)
    else -> stringResource(notice.error.failure.messageRes(), notice.error.seconds?.toString().orEmpty())
  }
  is PartyNotice.Deed -> when (notice.deed) {
    "pause" -> stringResource(R.string.party_did_pause, notice.by)
    "resume" -> stringResource(R.string.party_did_resume, notice.by)
    "seek" -> stringResource(R.string.party_did_seek, notice.by, playbackClock(notice.position))
    "title" -> stringResource(R.string.party_did_title, notice.by, notice.title)
    "joined" -> stringResource(R.string.party_did_joined, notice.by)
    "left" -> stringResource(R.string.party_did_left, notice.by)
    "refused" -> stringResource(R.string.party_did_refused, notice.by)
    "host" -> stringResource(R.string.party_did_host, notice.by)
    "control" -> stringResource(R.string.party_did_control, notice.by)
    else -> notice.by
  }
}
