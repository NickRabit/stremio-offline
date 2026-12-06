package cz.stremiooffline.tv.ui.home

/** The account's choice for a Continue watching card, as the last settings answer gave it:
 *  `false` opens the title detail, `true` plays at once. */
internal object ResumeOpenSetting {
  @Volatile var lastKnown: Boolean = false

  fun of(value: String?): Boolean = value == "play"
}
