package cz.stremiooffline.tv.diagnostics

object CrashSummary {
  private const val HEADER = "Uncaught exception on "
  private const val CAUSED_BY = "Caused by: "
  private const val MAX_EXCEPTION = 300

  fun parse(text: String): Map<String, String>? {
    if (text.isBlank()) return null
    val lines = text.lineSequence().toList()
    val thread = lines.firstOrNull()
      ?.takeIf { it.startsWith(HEADER) }
      ?.removePrefix(HEADER)
      ?.trim()
      ?.takeIf { it.isNotEmpty() }
      ?: return null
    val body = lines.drop(1)
    val topLine = body.firstOrNull { it.isNotBlank() } ?: return null
    val top = exceptionText(topLine) ?: return null
    val cause = body.lastOrNull { it.startsWith(CAUSED_BY) }
      ?.removePrefix(CAUSED_BY)
      ?.let(::exceptionText)
    val frames = body.mapNotNull(::frame)
    val at = frames.firstOrNull { it.startsWith("cz.stremiooffline.") }
      ?: frames.firstOrNull()
      ?: return null
    return buildMap {
      put("exception", top.take(MAX_EXCEPTION))
      if (cause != null && cause != top) put("cause", cause.take(MAX_EXCEPTION))
      put("at", at)
      put("thread", thread)
    }
  }

  private fun exceptionText(line: String): String? {
    val value = line.trim()
    val className = value.substringBefore(": ").substringBefore(':').trim()
    return value.takeIf { className.contains('.') && className.none(Char::isWhitespace) }
  }

  private fun frame(line: String): String? {
    val value = line.trim().removePrefix("at ").takeIf { line.trim().startsWith("at ") } ?: return null
    val symbol = value.substringBefore('(').trim()
    val className = symbol.substringBeforeLast('.', missingDelimiterValue = "")
    return value.takeIf { className.isNotEmpty() }
  }
}
