@file:OptIn(androidx.compose.ui.test.ExperimentalTestApi::class)

package cz.stremiooffline.tv.ui.settings

import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey

/** Which section each row is read in, top to bottom, as the D-pad meets them. */
internal val settingsRows: Map<SettingsSection, List<String>> = mapOf(
  SettingsSection.Account to listOf(TagSettingsRowServer, TagSettingsRowAccount, TagSettingsRowAvatar, TagSettingsRowTrakt, TagSettingsRowSwitchProfile),
  SettingsSection.Browsing to listOf(
    TagSettingsRowUiLanguage, TagSettingsRowStartView, TagSettingsRowHomeLayout, TagSettingsRowResumeOpen,
    TagSettingsRowHideSpoilers, TagSettingsRowClearHistory,
  ),
  SettingsSection.Languages to listOf(
    TagSettingsRowAudio, TagSettingsRowSecondAudioLanguage, TagSettingsRowSubtitle, TagSettingsRowSecondSubtitleLanguage,
    TagSettingsRowSubtitleMenuPreferredOnly, TagSettingsRowSubtitleStyle, TagSettingsRowSubtitleAutoSync, TagSettingsRowAskUnderstood, TagSettingsRowSkipBackSubtitles,
  ),
  SettingsSection.Playback to listOf(TagSettingsRowUpNext, TagSettingsRowStillWatching, TagSettingsRowSkipSegments, TagSettingsRowPreferConversion, TagSettingsRowMatchFrameRate),
  SettingsSection.Sources to listOf(
    TagSettingsRowStreamSort, TagSettingsRowDeviceStreamSort, TagSettingsRowStreamSortAway, TagSettingsRowDeviceStreamSortAway,
    TagSettingsNetworkPlace,
  ),
  SettingsSection.Device to listOf(
    TagSettingsRowDeviceName, TagSettingsRowPlayFromPhone, TagSettingsRowIdleScreen, TagSettingsRowVersion, TagSettingsRowAutoUpdate,
    TagSettingsRowInstallPermission, TagSettingsRowUpdateAction, TagSettingsRowDevice, TagSettingsRowDiagnostics,
  ),
)

private fun ComposeTestRule.press(key: Key) {
  onRoot().performKeyInput { pressKey(key) }
  waitForIdle()
}

private fun ComposeTestRule.focusedTag(): String? =
  onAllNodes(isFocused()).fetchSemanticsNodes().firstNotNullOfOrNull { it.config.getOrNull(SemanticsProperties.TestTag) }

private fun ComposeTestRule.walk(key: Key, limit: Int, done: (String?) -> Boolean) {
  repeat(limit) {
    if (done(focusedTag())) return
    press(key)
  }
  check(done(focusedTag())) { "The remote stopped on ${focusedTag()}" }
}

/** Opens a section with the remote alone, from the list or from the rows of another one. */
internal fun ComposeTestRule.openSettings(section: SettingsSection) {
  walk(Key.DirectionLeft, 2) { it?.startsWith("settings_section_") == true }
  val open = SettingsSection.entries.first { settingsSectionTag(it) == focusedTag() }
  walk(if (open < section) Key.DirectionDown else Key.DirectionUp, SettingsSection.entries.size) { it == settingsSectionTag(section) }
}

/** Opens the section a row is in, without entering it. */
internal fun ComposeTestRule.openSettingsOf(row: String) = openSettings(settingsRows.entries.first { row in it.value }.key)

/** Walks to a row with the remote alone: its section, Right, then Down. */
internal fun ComposeTestRule.goToSetting(row: String) {
  openSettingsOf(row)
  press(Key.DirectionRight)
  walk(Key.DirectionDown, 10) { it == row }
}
