package cz.stremiooffline.tv.data

import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Where the session cookie survives an app restart; implemented by [SessionStore]. */
interface SessionPersistence {
  fun loadSession(origin: String): String?
  fun saveSession(origin: String, value: String?)
  fun loadDevice(origin: String): String? = null
  fun saveDevice(origin: String, value: String?) {}
}

/** Pairing receives a cookie before it is allowed to become the active session. */
class MemorySessionPersistence : SessionPersistence {
  private var sessionOrigin: String? = null
  private var session: String? = null
  private var deviceOrigin: String? = null
  private var device: String? = null

  override fun loadSession(origin: String): String? = session.takeIf { sessionOrigin == origin }

  override fun saveSession(origin: String, value: String?) {
    sessionOrigin = origin
    session = value
  }

  override fun loadDevice(origin: String): String? = device.takeIf { deviceOrigin == origin }

  override fun saveDevice(origin: String, value: String?) {
    deviceOrigin = origin
    device = value
  }
}

/**
 * Keeps cookies for the configured origin only. A request to another origin -- the other end of a
 * cross-origin redirect, say -- carries none of them, so the session cannot leak off the server.
 */
class CookieStore(private val origin: String, private val persistence: SessionPersistence) : CookieJar {

  private val cookies = LinkedHashMap<String, Cookie>()

  init {
    val url = origin.toHttpUrlOrNull()
    val session = persistence.loadSession(origin)
    if (url != null && session != null) cookies[SESSION_COOKIE] = cookieFor(url.host, SESSION_COOKIE, "/", session)
    val device = persistence.loadDevice(origin)
    if (url != null && device != null) cookies[DEVICE_COOKIE] = cookieFor(url.host, DEVICE_COOKIE, "/api", device)
  }

  override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
    if (ServerAddress.originOf(url) != origin) return
    val now = System.currentTimeMillis()
    for (cookie in cookies) {
      if (cookie.name != SESSION_COOKIE && cookie.name != DEVICE_COOKIE) continue
      val live = cookie.expiresAt > now
      if (live) this.cookies[cookie.name] = cookie else this.cookies.remove(cookie.name)
      val value = cookie.value.takeIf { live }
      when (cookie.name) {
        SESSION_COOKIE -> persistence.saveSession(origin, value)
        DEVICE_COOKIE -> persistence.saveDevice(origin, value)
      }
    }
  }

  override fun loadForRequest(url: HttpUrl): List<Cookie> {
    if (ServerAddress.originOf(url) != origin) return emptyList()
    val now = System.currentTimeMillis()
    cookies.values.filter { it.expiresAt <= now }.forEach {
      cookies.remove(it.name)
      clearPersisted(it.name)
    }
    return cookies.values.filter { it.expiresAt > now && it.matches(url) }
  }

  fun currentSession(): String? = current(SESSION_COOKIE) { persistence.loadSession(origin) }

  fun currentDevice(): String? = current(DEVICE_COOKIE) { persistence.loadDevice(origin) }

  private fun current(name: String, persisted: () -> String?): String? {
    val cookie = cookies[name]
    if (cookie == null) return persisted()
    if (cookie.expiresAt > System.currentTimeMillis()) return cookie.value
    cookies.remove(name)
    clearPersisted(name)
    return null
  }

  private fun clearPersisted(name: String) {
    when (name) {
      SESSION_COOKIE -> persistence.saveSession(origin, null)
      DEVICE_COOKIE -> persistence.saveDevice(origin, null)
    }
  }

  companion object {
    const val SESSION_COOKIE = "stremio_offline_session"
    const val DEVICE_COOKIE = "stremio_offline_device"

    private fun cookieFor(host: String, name: String, path: String, token: String): Cookie =
      Cookie.Builder().name(name).value(token).hostOnlyDomain(host).path(path).build()
  }
}
