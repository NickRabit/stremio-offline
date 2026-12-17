package cz.stremiooffline.tv.playback

import cz.stremiooffline.tv.data.AddonSubtitleDto

internal fun subtitleLanguageOrder(preferred: String?, second: String?): List<String> {
  val first = normalizeLanguage(preferred)?.takeUnless { it == "none" }
  val fallback = normalizeLanguage(second)
    ?.takeUnless { it == "none" || it == first }
  return listOfNotNull(first, fallback)
}

internal fun addonSubtitleLanguages(subtitles: List<AddonSubtitleDto>): List<String> =
  subtitles
    .mapNotNull { normalizeLanguage(it.lang) }
    .filter { language -> language.length == 2 && language.all { it in 'a'..'z' } }
    .distinct()

/**
 * The addon subtitle an automatic choice should move to now that more addon subtitles answered,
 * or null to keep it: nothing shown takes the first language, then the second; the second
 * language, or only the forced lines of the first, give way to a full first-language one. Never
 * over dialogue the viewer already understands.
 */
internal fun upgradedAddon(
  current: SubtitleChoice,
  currentLanguage: String?,
  currentForced: Boolean = false,
  offered: List<AddonSubtitleDto>,
  preferred: String?,
  second: String?,
  spoken: String?,
  understood: String?,
): AddonSubtitleDto? {
  if (understood != null && spoken == understood) return null
  val languages = subtitleLanguageOrder(preferred, second)
  fun inLanguage(items: List<AddonSubtitleDto>, language: String) =
    items.firstOrNull { normalizeLanguage(it.lang) == language }

  if (current == SubtitleChoice.Off) {
    for (language in languages) inLanguage(offered, language)?.let { return it }
    return null
  }

  val first = languages.firstOrNull() ?: return null
  val shown = normalizeLanguage(currentLanguage)
  val worse = shown == languages.getOrNull(1) || (currentForced && shown == first)
  return if (worse) inLanguage(offered, first) else null
}
