package cz.stremiooffline.tv.ui.player

import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.R
import cz.stremiooffline.tv.catalog.Languages
import cz.stremiooffline.tv.data.AddonSubtitleDto
import cz.stremiooffline.tv.data.ClientCapabilitiesDto
import cz.stremiooffline.tv.playback.DescriptorTrack
import cz.stremiooffline.tv.playback.SubtitleChoice
import cz.stremiooffline.tv.playback.SubtitleDelay
import cz.stremiooffline.tv.playback.normalizeLanguage
import cz.stremiooffline.tv.playback.subtitleLanguageOrder
import cz.stremiooffline.tv.ui.catalog.PanelOption
import cz.stremiooffline.tv.ui.catalog.SidePanel
import cz.stremiooffline.tv.ui.settings.contentLanguageLabel
import cz.stremiooffline.tv.ui.theme.Tokens
import kotlinx.coroutines.android.awaitFrame

const val TagTracksPanel = "tracks_panel"
const val TagDelayRow = "tracks_delay"
const val TagAutoSyncRow = "tracks_auto_sync"
fun audioRowTag(index: Int) = "tracks_audio_$index"
fun embeddedRowTag(index: Int) = "tracks_sub_e$index"
fun addonRowTag(index: Int) = "tracks_sub_a$index"
const val TagSubtitleOffRow = "tracks_sub_off"
const val TagSubtitleMoreRow = "tracks_sub_more"
const val TagUnderstandSoundRow = "tracks_understand_sound"
const val TagDialogueBoostRow = "tracks_dialogue_boost"
const val TagLoudnessLevelRow = "tracks_loudness_level"

/** The panel's "no value" mark, drawn wherever a value could not be read. */
const val DIAGNOSTIC_UNKNOWN = "—"

/** The row the panel hands the remote to when it opens: the one the viewer is using now. */
internal sealed interface TracksEntry {
  data class Audio(val index: Int) : TracksEntry
  data object Off : TracksEntry
  data class Embedded(val index: Int) : TracksEntry
  data class Addon(val index: Int) : TracksEntry
}

/**
 * Which row takes focus on open. A title with no audio still has the Off row, so the panel never
 * opens without a focusable target -- an unfocused panel left the D-pad dead.
 */
internal fun tracksEntry(
  audioTracks: List<DescriptorTrack>,
  audioTrackIndex: Int,
  subtitleTracks: List<DescriptorTrack>,
  subtitle: SubtitleChoice,
  addonSubtitles: List<AddonSubtitleDto>,
): TracksEntry = when {
  audioTracks.isNotEmpty() -> TracksEntry.Audio(audioTrackIndex.coerceIn(0, audioTracks.lastIndex))
  subtitle is SubtitleChoice.Embedded && subtitle.index in subtitleTracks.indices -> TracksEntry.Embedded(subtitle.index)
  subtitle is SubtitleChoice.Addon -> {
    val index = addonSubtitles.indexOfFirst { it.subtitleId == subtitle.subtitleId }
    if (index >= 0) TracksEntry.Addon(index) else TracksEntry.Off
  }
  else -> TracksEntry.Off
}

/**
 * The row's place in the lazy list: the audio section (its rows, or the one dash row when there is
 * no audio, then the two sound switches), the subtitle section (Off, then embedded, then addon),
 * then the delay row.
 */
internal fun tracksRowIndex(entry: TracksEntry, audioCount: Int, embeddedCount: Int, understandSound: Boolean = false): Int {
  val audioRows = if (audioCount == 0) 1 else audioCount
  val offIndex = 4 + audioRows + if (understandSound) 1 else 0
  val embeddedStart = offIndex + 1
  val addonStart = embeddedStart + embeddedCount
  return when (entry) {
    is TracksEntry.Audio -> 1 + entry.index.coerceIn(0, audioRows - 1)
    TracksEntry.Off -> offIndex
    is TracksEntry.Embedded -> embeddedStart + entry.index
    is TracksEntry.Addon -> addonStart + entry.index
  }
}

/**
 * The addon rows' labels. Several releases of one film in one language arrive with the same
 * language and addon name, so only the shared ones are numbered -- that is what tells them apart.
 */
internal fun addonSubtitleLabels(
  addonSubtitles: List<AddonSubtitleDto>,
  name: (String?) -> String = Languages::label,
): List<String> {
  val bases = addonSubtitles.map { item ->
    val parts = mutableListOf(name(item.lang))
    item.addonName?.takeIf { it.isNotBlank() }?.let(parts::add)
    parts.joinToString(" · ")
  }
  val totals = bases.groupingBy { it }.eachCount()
  val seen = mutableMapOf<String, Int>()
  return bases.map { base ->
    if ((totals[base] ?: 0) > 1) "$base · ${seen.merge(base, 1, Int::plus)}" else base
  }
}

/** The channel name the web shows beside a codec, or `3ch`. */
internal fun channelLabel(channels: Int): String? = when {
  channels <= 0 -> null
  channels == 1 -> "mono"
  channels == 2 -> "stereo"
  channels == 6 -> "5.1"
  channels == 8 -> "7.1"
  else -> "${channels}ch"
}

/** The three ways one audio track can reach the viewer, by the declared capabilities. */
internal fun audioCapabilityLabel(track: DescriptorTrack, capabilities: ClientCapabilitiesDto): Int {
  val codec = track.codec
  return when {
    codec != null && codec in capabilities.audioPassthrough -> R.string.tv_audio_passthrough
    codec != null && codec in capabilities.audioDecode -> R.string.tv_audio_decoded
    else -> R.string.tv_audio_converted
  }
}

/** A track's language by its name in the interface language; an unknown tag keeps the short mark. */
internal fun trackLanguageName(language: String?, uiLanguage: String?): String {
  val code = normalizeLanguage(language)?.takeIf { it.length == 2 } ?: return Languages.label(language)
  return contentLanguageLabel(code, uiLanguage)
}

@Composable
private fun interfaceLanguage(): String = LocalConfiguration.current.locales[0].toLanguageTag()

/** `language · title · codec · channels · capability`, the panel's audio row; a language nobody
 *  declared is left out. */
@Composable
internal fun audioRowLabel(track: DescriptorTrack, capabilities: ClientCapabilitiesDto): String {
  val parts = mutableListOf<String>()
  if (normalizeLanguage(track.language).let { it != null && it != "und" }) {
    parts.add(trackLanguageName(track.language, interfaceLanguage()))
  }
  track.title?.takeIf { it.isNotBlank() }?.let(parts::add)
  track.codec?.takeIf { it.isNotBlank() }?.let(parts::add)
  channelLabel(track.channels)?.let(parts::add)
  return parts.joinToString(" · ") + " · " + stringResource(audioCapabilityLabel(track, capabilities))
}

/** `language · title · forced · source`, the panel's embedded subtitle row. */
@Composable
internal fun embeddedRowLabel(track: DescriptorTrack): String {
  val parts = mutableListOf(trackLanguageName(track.language, interfaceLanguage()))
  track.title?.takeIf { it.isNotBlank() }?.let(parts::add)
  if (track.forced) parts.add(stringResource(R.string.tv_subtitle_forced))
  parts.add(stringResource(R.string.tv_subtitle_embedded))
  return parts.joinToString(" · ")
}

/**
 * The Audio and subtitles panel. The ticked rows are re-derived from the answered descriptor by
 * the caller; this only draws them and reports a press.
 */
@Composable
fun PlayerTracksPanel(
  audioTracks: List<DescriptorTrack>,
  audioTrackIndex: Int,
  subtitleTracks: List<DescriptorTrack>,
  subtitle: SubtitleChoice,
  addonSubtitles: List<AddonSubtitleDto>,
  capabilities: ClientCapabilitiesDto,
  delay: Double,
  delayEnabled: Boolean,
  onAudio: (Int) -> Unit,
  onSubtitle: (SubtitleChoice) -> Unit,
  onDelay: (Double) -> Unit,
  onClose: () -> Unit,
  initialFocus: FocusRequester? = null,
  soundUnnamed: Boolean = false,
  soundUnderstood: Boolean = false,
  onSoundUnderstood: (Boolean) -> Unit = {},
  dialogueBoost: Boolean = false,
  loudnessLevel: Boolean = false,
  /** The sound goes to the amplifier untouched, so the switches would change nothing: their rows say so. */
  soundHeld: Boolean = false,
  onDialogueBoost: () -> Unit = {},
  onLoudnessLevel: () -> Unit = {},
  preferredOnly: Boolean = false,
  preferred: String? = null,
  second: String? = null,
  autoSyncLine: String? = null,
  onUndoAutoSync: (() -> Unit)? = null,
  /** The chosen addon subtitle could not be read. */
  subtitleFailed: Boolean = false,
) {
  val entry = tracksEntry(audioTracks, audioTrackIndex, subtitleTracks, subtitle, addonSubtitles)
  val uiLanguage = interfaceLanguage()
  val addonLabels = addonSubtitleLabels(addonSubtitles) { trackLanguageName(it, uiLanguage) }
  val listState = rememberLazyListState()
  var showAll by rememberSaveable { mutableStateOf(false) }
  var focusRevealed by remember { mutableStateOf(false) }
  val revealFocus = remember { FocusRequester() }
  // Undo removes the focused automatic-timing row; focus moves to the delay row below it first,
  // or it would fall out of the panel onto the seek bar behind.
  val delayFocus = remember { FocusRequester() }
  val languages = subtitleLanguageOrder(preferred, second).toSet()

  fun preferredEmbedded(index: Int, track: DescriptorTrack): Boolean {
    val language = normalizeLanguage(track.language)
    return language in languages ||
      language == null ||
      language == "und" ||
      subtitle == SubtitleChoice.Embedded(index)
  }

  fun preferredAddon(index: Int, item: AddonSubtitleDto): Boolean {
    val language = normalizeLanguage(item.lang)
    return language in languages ||
      language == null ||
      language == "und" ||
      subtitle == SubtitleChoice.Addon(item.subtitleId)
  }

  val hiddenEmbedded = if (preferredOnly) {
    subtitleTracks.withIndex().filterNot { (index, track) -> preferredEmbedded(index, track) }
  } else emptyList()
  val hiddenAddons = if (preferredOnly) {
    addonSubtitles.withIndex().filterNot { (index, item) -> preferredAddon(index, item) }
  } else emptyList()
  val embeddedRows = if (preferredOnly && !showAll) {
    subtitleTracks.withIndex().filter { (index, track) -> preferredEmbedded(index, track) }
  } else subtitleTracks.withIndex().toList()
  val addonRows = if (preferredOnly && !showAll) {
    addonSubtitles.withIndex().filter { (index, item) -> preferredAddon(index, item) }
  } else addonSubtitles.withIndex().toList()
  val hidden = hiddenEmbedded.isNotEmpty() || hiddenAddons.isNotEmpty()
  val firstRevealedEmbedded = hiddenEmbedded.firstOrNull()?.index
  val firstRevealedAddon = if (hiddenEmbedded.isEmpty()) hiddenAddons.firstOrNull()?.index else null

  LaunchedEffect(showAll, focusRevealed) {
    if (!showAll || !focusRevealed) return@LaunchedEffect
    awaitFrame()
    runCatching { revealFocus.requestFocus() }
    focusRevealed = false
  }

  fun scrollIndex(target: TracksEntry): Int {
    val embeddedStart = tracksRowIndex(TracksEntry.Off, audioTracks.size, embeddedRows.size, soundUnnamed) + 1
    val addonStart = embeddedStart + embeddedRows.size
    return when (target) {
      is TracksEntry.Embedded -> embeddedStart + embeddedRows.indexOfFirst { it.index == target.index }
      is TracksEntry.Addon -> addonStart + addonRows.indexOfFirst { it.index == target.index }
      is TracksEntry.Audio, TracksEntry.Off -> tracksRowIndex(target, audioTracks.size, embeddedRows.size, soundUnnamed)
    }
  }

  var placed by remember { mutableStateOf(false) }
  var focusInside by remember { mutableStateOf(false) }

  // An addon can answer with hundreds of subtitles, so the rows are a lazy list: only what is on
  // screen is composed, and a focus move costs a row rather than hundreds. An off-screen row is
  // not laid out at all, so the entry row is scrolled to before the focus request lands.
  LaunchedEffect(audioTracks, subtitleTracks, addonSubtitles, preferredOnly, preferred, second) {
    val target = initialFocus ?: return@LaunchedEffect
    // Subtitles that answer late must not take the remote away from the row it has reached.
    if (placed) {
      awaitFrame()
      if (focusInside) return@LaunchedEffect
    }
    val index = scrollIndex(entry)
    if (index < 0) return@LaunchedEffect
    runCatching { listState.scrollToItem(index) }
    awaitFrame()
    runCatching { target.requestFocus() }
    placed = true
  }
  SidePanel(
    title = stringResource(R.string.tv_tracks_title),
    onClose = onClose,
    modifier = Modifier.testTag(TagTracksPanel),
    initialFocus = initialFocus,
    scroll = false,
  ) {
    LazyColumn(
      state = listState,
      modifier = Modifier.fillMaxSize().onFocusChanged { focusInside = it.hasFocus },
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      item(key = "audio-header") {
        Text(stringResource(R.string.tv_audio_section), color = Tokens.Muted, fontSize = 12.sp, fontWeight = FontWeight.Bold)
      }
      if (audioTracks.isEmpty()) {
        item(key = "audio-none") { Text(DIAGNOSTIC_UNKNOWN, color = Tokens.Muted, fontSize = 13.sp) }
      } else {
        itemsIndexed(audioTracks, key = { index, _ -> "audio-$index" }) { index, track ->
          PanelOption(
            text = audioRowLabel(track, capabilities),
            selected = index == audioTrackIndex,
            onClick = { onAudio(index) },
            modifier = Modifier
              .testTag(audioRowTag(index))
              .then(if (initialFocus != null && entry == TracksEntry.Audio(index)) Modifier.focusRequester(initialFocus) else Modifier),
          )
        }
      }

      if (soundUnnamed) {
        item(key = "understand-sound") {
          SoundSwitchRow(
            text = stringResource(R.string.player_understand_sound),
            note = stringResource(R.string.player_understand_sound_note),
            on = soundUnderstood,
            held = false,
            onClick = { onSoundUnderstood(!soundUnderstood) },
            modifier = Modifier.testTag(TagUnderstandSoundRow),
          )
        }
      }

      item(key = "dialogue-boost") {
        SoundSwitchRow(
          text = stringResource(R.string.player_dialogue_boost),
          note = stringResource(R.string.tv_dialogue_boost_note),
          on = dialogueBoost,
          held = soundHeld,
          onClick = onDialogueBoost,
          modifier = Modifier.testTag(TagDialogueBoostRow),
        )
      }
      item(key = "loudness-level") {
        SoundSwitchRow(
          text = stringResource(R.string.player_loudness_level),
          note = stringResource(R.string.tv_loudness_level_note),
          on = loudnessLevel,
          held = soundHeld,
          onClick = onLoudnessLevel,
          modifier = Modifier.testTag(TagLoudnessLevelRow),
        )
      }

      item(key = "subtitles-header") {
        Text(stringResource(R.string.player_subtitles), color = Tokens.Muted, fontSize = 12.sp, fontWeight = FontWeight.Bold)
      }
      item(key = "subtitle-off") {
        PanelOption(
          text = stringResource(R.string.player_subtitles_off),
          selected = subtitle == SubtitleChoice.Off,
          onClick = { onSubtitle(SubtitleChoice.Off) },
          modifier = Modifier
            .testTag(TagSubtitleOffRow)
            .then(if (initialFocus != null && entry == TracksEntry.Off) Modifier.focusRequester(initialFocus) else Modifier),
        )
      }
      items(embeddedRows, key = { (index, _) -> "subtitle-embedded-$index" }) { (index, track) ->
        PanelOption(
          text = embeddedRowLabel(track),
          selected = subtitle == SubtitleChoice.Embedded(index),
          onClick = { onSubtitle(SubtitleChoice.Embedded(index)) },
          modifier = Modifier
            .testTag(embeddedRowTag(index))
            .then(
              when {
                focusRevealed && index == firstRevealedEmbedded -> Modifier.focusRequester(revealFocus)
                initialFocus != null && entry == TracksEntry.Embedded(index) -> Modifier.focusRequester(initialFocus)
                else -> Modifier
              },
            ),
        )
      }
      items(addonRows, key = { (index, _) -> "subtitle-addon-$index" }) { (index, item) ->
        Column {
          PanelOption(
            text = addonLabels[index],
            selected = subtitle == SubtitleChoice.Addon(item.subtitleId),
            onClick = { onSubtitle(SubtitleChoice.Addon(item.subtitleId)) },
            modifier = Modifier
              .testTag(addonRowTag(index))
              .then(
                when {
                  focusRevealed && index == firstRevealedAddon -> Modifier.focusRequester(revealFocus)
                  initialFocus != null && entry == TracksEntry.Addon(index) -> Modifier.focusRequester(initialFocus)
                  else -> Modifier
                },
              ),
          )
          if (subtitleFailed && subtitle == SubtitleChoice.Addon(item.subtitleId)) {
            Text(
              stringResource(R.string.player_subtitle_load_failed),
              color = Tokens.Red,
              fontSize = 13.sp,
              fontWeight = FontWeight.SemiBold,
              modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 8.dp),
            )
          }
        }
      }

      if (preferredOnly && !showAll && hidden) {
        item(key = "subtitle-more") {
          PanelOption(
            text = stringResource(R.string.player_subtitles_more_languages),
            selected = false,
            onClick = {
              showAll = true
              focusRevealed = true
            },
            modifier = Modifier.testTag(TagSubtitleMoreRow),
          )
        }
      }

      // One item, so the delay row is laid out whenever the row that hands focus to it is.
      item(key = "timing") {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          if (autoSyncLine != null) {
            AutoSyncRow(
              line = autoSyncLine,
              onUndo = onUndoAutoSync?.let { undo ->
                {
                  if (delayEnabled) runCatching { delayFocus.requestFocus() }
                  undo()
                }
              },
            )
          }
          DelayRow(delay = delay, enabled = delayEnabled, onDelay = onDelay, focusRequester = delayFocus)
        }
      }
    }
  }
}

@Composable
private fun SoundSwitchRow(text: String, note: String, on: Boolean, held: Boolean, onClick: () -> Unit, modifier: Modifier) {
  val value = stringResource(if (on) R.string.tv_on else R.string.tv_off)
  PanelOption(
    text = text,
    supportingText = "$value · ${if (held) stringResource(R.string.tv_sound_passthrough) else note}",
    selected = on,
    onClick = onClick,
    modifier = modifier,
  )
}

@Composable
private fun AutoSyncRow(line: String, onUndo: (() -> Unit)?) {
  var focused by remember { mutableStateOf(false) }
  val focusable = onUndo != null
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .testTag(TagAutoSyncRow)
      .then(
        if (focusable) {
          Modifier
            .onFocusChanged { focused = it.isFocused }
            .focusable()
            .semantics { this[OsdFocused] = focused }
            .onPreviewKeyEvent { event ->
              if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
              when (event.key) {
                Key.DirectionCenter, Key.Enter -> {
                  onUndo?.invoke()
                  true
                }
                else -> false
              }
            }
            .then(if (focused) Modifier.background(Tokens.Panel2, RoundedCornerShape(8.dp)) else Modifier)
        } else {
          Modifier
        },
      )
      .padding(horizontal = 12.dp, vertical = 10.dp),
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    Text(
      line,
      color = Tokens.Muted,
      fontSize = 13.sp,
      fontWeight = FontWeight.SemiBold,
      modifier = Modifier.weight(1f),
    )
    if (onUndo != null) {
      Text(
        stringResource(R.string.player_subtitle_sync_undo),
        color = Tokens.Accent,
        fontSize = 13.sp,
        fontWeight = FontWeight.Bold,
      )
    }
  }
}

/** The delay row: LEFT/RIGHT change it by a quarter of a second, and it is disabled while only
 *  an embedded track the client draws itself is playing. */
@Composable
private fun DelayRow(delay: Double, enabled: Boolean, onDelay: (Double) -> Unit, focusRequester: FocusRequester) {
  var focused by remember { mutableStateOf(false) }
  val label = stringResource(R.string.player_subtitle_delay)
  val disabled = stringResource(R.string.tv_delay_embedded)
  val value = if (delay == 0.0) stringResource(R.string.player_subtitle_in_step) else SubtitleDelay.format(delay)
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .testTag(TagDelayRow)
      .focusRequester(focusRequester)
      // Observes the row's own focus target, so it has to sit before `focusable()`.
      .onFocusChanged { focused = it.isFocused }
      .focusable(enabled)
      .semantics { this[OsdFocused] = focused }
      .onPreviewKeyEvent { event ->
        if (!enabled || event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
        when (event.key) {
          Key.DirectionLeft -> { onDelay(-SubtitleDelay.STEP_S); true }
          Key.DirectionRight -> { onDelay(SubtitleDelay.STEP_S); true }
          else -> false
        }
      }
      .then(if (focused && enabled) Modifier.background(Tokens.Panel2, RoundedCornerShape(8.dp)) else Modifier)
      .padding(horizontal = 12.dp, vertical = 10.dp),
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    if (enabled) {
      Text(
        label,
        color = Tokens.Text,
        fontSize = 13.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier
          .semantics { contentDescription = "$label $value" }
          .weight(1f),
      )
      Text(value, color = Tokens.Accent, fontSize = 13.sp, fontWeight = FontWeight.Bold)
    } else {
      // The hint is a sentence, not a value: beside the label it took the whole row and squeezed
      // the label to one letter per line, so it goes underneath instead.
      Column(modifier = Modifier.weight(1f).semantics(mergeDescendants = true) { contentDescription = disabled }) {
        Text(label, color = Tokens.Muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        Text(disabled, color = Tokens.Muted, fontSize = 12.sp, modifier = Modifier.padding(top = 2.dp))
      }
    }
  }
}
