package cz.stremiooffline.tv.ui.profiles

import android.content.Context
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.viewModelScope
import androidx.test.core.app.ApplicationProvider
import cz.stremiooffline.tv.data.ApiClient
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.AvatarDto
import cz.stremiooffline.tv.data.CookieStore
import cz.stremiooffline.tv.data.ServerAddress
import cz.stremiooffline.tv.data.SessionStore
import cz.stremiooffline.tv.ui.SessionState
import cz.stremiooffline.tv.ui.SessionViewModel
import cz.stremiooffline.tv.ui.home.ResumeOpenSetting
import cz.stremiooffline.tv.ui.shell.Section
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SessionViewModelSwitchTest {

  private val server = MockWebServer()
  private val context: Context = ApplicationProvider.getApplicationContext()
  private val viewModels = ViewModelStore()
  private var session: SessionViewModel? = null

  @Before
  fun mainDispatcher() {
    Dispatchers.setMain(Dispatchers.Unconfined)
  }

  /**
   * No request of the session may outlive the test: a coroutine still running here would resume
   * after the next test has started, and an uncaught failure from it would be blamed on that test.
   */
  @After
  fun shutdown() {
    val work = session?.viewModelScope?.coroutineContext?.job
    viewModels.clear()
    server.shutdown()
    work?.let { runBlocking { it.join() } }
    Dispatchers.resetMain()
  }

  private fun session(store: SessionStore): SessionViewModel =
    ViewModelProvider.create(viewModels, SessionViewModel.factory(store, context))[SessionViewModel::class]
      .also { session = it }

  /** Waits until every request the session started has answered, then reads its state. */
  private fun settle(session: SessionViewModel): SessionState = runBlocking {
    val work = session.viewModelScope.coroutineContext.job
    while (true) {
      val running = work.children.toList()
      if (running.isEmpty()) break
      running.joinAll()
    }
    session.state
  }

  private fun signedIn(session: SessionViewModel): SessionState.SignedIn {
    val state = settle(session)
    assertTrue("expected a signed-in session, was $state", state is SessionState.SignedIn)
    return state as SessionState.SignedIn
  }

  @Test
  fun `switchedProfile replaces the api instance and the username`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    val session = session(store)
    store.serverUrl = address.display
    store.saveSession(address.origin, "old-token")
    val firstApi = ApiClient(address, CookieStore(address.origin, store))
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs","canSwitch":true}"""))
    session.signedIn("ondra", "cs", Section.Home, firstApi)
    assertTrue(signedIn(session).canSwitch)

    store.saveSession(address.origin, "new-token")
    server.enqueue(
      MockResponse().setBody(
        """{"username":"jana","language":"en","canSwitch":true,"avatar":{"kind":"preset","id":"fox"}}""",
      ),
    )
    server.enqueue(MockResponse().setBody("""{"startView":"catalog"}"""))
    session.switchedProfile()
    assertEquals("the old profile's Home must not wait for the new one", SessionState.Loading, session.state)
    val signedIn = signedIn(session)
    assertNotSame(firstApi, signedIn.api)
    assertEquals("jana", signedIn.username)
    assertEquals(Section.Catalog, signedIn.start)
    assertTrue(signedIn.canSwitch)
    assertEquals(AvatarDto(kind = "preset", id = "fox"), signedIn.avatar)
    assertEquals("new-token", store.loadSession(address.origin))
  }

  @Test
  fun `a switch that loses the server does not keep the previous account's session`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    val session = session(store)
    store.serverUrl = address.display
    store.saveSession(address.origin, "new-token")
    server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
    session.switchedProfile()

    assertEquals(SessionState.Offline(address.display, signedOut = true), settle(session))
  }

  @Test
  fun `a proxy answering for a restarting server keeps the sign-in and recovers by itself`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setResponseCode(502).setBody("<html>Bad gateway</html>"))
    val session = session(store)

    assertEquals(SessionState.Offline(address.display), settle(session))
    assertEquals("token", store.loadSession(address.origin))

    server.enqueue(MockResponse().setResponseCode(503))
    runBlocking { session.recover() }
    assertEquals(SessionState.Offline(address.display), session.state)

    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs","canSwitch":true}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"catalog"}"""))
    runBlocking { session.recover() }
    assertEquals("ondra", signedIn(session).username)
  }

  @Test
  fun `a page that is not this server's leaves the stored sign-in alone`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setBody("<html>Maintenance</html>"))
    val session = session(store)

    assertEquals(SessionState.SignedOut(address.display, ApiFailure.Incompatible), settle(session))
    assertEquals("token", store.loadSession(address.origin))
  }

  @Test
  fun `setAvatar updates the signed-in session`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    val session = session(store)
    val api = ApiClient(address, CookieStore(address.origin, store))
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    session.signedIn("ondra", "cs", Section.Home, api)
    assertEquals("ondra", signedIn(session).username)

    val avatar = AvatarDto(kind = "custom", url = "/api/avatar/usr_1?v=2")
    session.setAvatar(avatar)

    assertEquals(avatar, (session.state as SessionState.SignedIn).avatar)
  }

  @Test
  fun `refreshCanSwitch follows an administrator taking the account out of the group`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    val session = session(store)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    val api = ApiClient(address, CookieStore(address.origin, store))
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs","canSwitch":true}"""))
    session.signedIn("ondra", "cs", Section.Home, api)
    assertTrue(signedIn(session).canSwitch)

    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs","canSwitch":false}"""))
    session.refreshCanSwitch()
    val signedIn = signedIn(session)
    assertEquals(false, signedIn.canSwitch)
    assertSame(api, signedIn.api)
  }

  @Test
  fun `a child starts on Home instead of the stored start view and reads its own choices`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    // The previous profile, an adult, played Continue watching cards at once.
    ResumeOpenSetting.lastKnown = true
    server.enqueue(MockResponse().setBody("""{"username":"kid","language":"en","child":true}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"library","resumeOpen":"detail"}"""))

    val session = session(store)

    val signedIn = signedIn(session)
    assertEquals("kid", signedIn.username)
    assertEquals(Section.Home, signedIn.start)
    assertTrue(signedIn.child)
    assertEquals(2, server.requestCount)
    assertFalse(ResumeOpenSetting.lastKnown)
  }

  @Test
  fun `a foreground policy change rebuilds the session and an unchanged read does not`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"library"}"""))

    val session = session(store)
    val initial = signedIn(session)
    assertEquals("ondra", initial.username)

    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs","child":true,"catalogue":true}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    session.refreshPolicy()
    val child = signedIn(session)
    assertTrue(child.child)
    assertTrue(child.catalogue)
    assertEquals(Section.Home, child.start)
    assertNotSame(initial.api, child.api)

    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs","child":true,"catalogue":true}"""))
    session.refreshPolicy()
    assertSame(child.api, signedIn(session).api)
    assertEquals(5, server.requestCount)
  }

  @Test
  fun `a foreground avatar change preserves the session and start section`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"library"}"""))
    val session = session(store)
    val initial = signedIn(session)
    assertEquals("ondra", initial.username)

    server.enqueue(
      MockResponse().setBody("""{"username":"ondra","language":"cs","avatar":{"kind":"preset","id":"fox"}}"""),
    )
    session.refreshPolicy()
    val updated = signedIn(session)
    assertEquals(AvatarDto(kind = "preset", id = "fox"), updated.avatar)
    assertSame(initial.api, updated.api)
    assertEquals(Section.Library, updated.start)
    assertEquals(3, server.requestCount)
  }

  @Test
  fun `a failed foreground policy read changes nothing`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))

    val session = session(store)
    val initial = signedIn(session)
    assertEquals("ondra", initial.username)

    server.enqueue(MockResponse().setResponseCode(500))
    session.refreshPolicy()
    assertSame(initial.api, signedIn(session).api)
    assertEquals(3, server.requestCount)
  }

  @Test
  fun `a restored session that requires two-factor setup signs out and clears the store`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setBody("""{"username":"admin","twoFactorSetupRequired":true}"""))
    server.enqueue(MockResponse().setResponseCode(204))

    val session = session(store)
    val state = settle(session)

    assertTrue("expected signed out, was $state", state is SessionState.SignedOut)
    assertEquals(ApiFailure.TwoFactorSetup, (state as SessionState.SignedOut).error)
    assertNull(store.loadSession(address.origin))
  }

  @Test
  fun `refreshPolicy that requires two-factor setup signs out`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    val session = session(store)
    signedIn(session)

    server.enqueue(MockResponse().setBody("""{"username":"ondra","twoFactorSetupRequired":true}"""))
    server.enqueue(MockResponse().setResponseCode(204))
    session.refreshPolicy()
    val state = settle(session)

    assertTrue("expected signed out, was $state", state is SessionState.SignedOut)
    assertEquals(ApiFailure.TwoFactorSetup, (state as SessionState.SignedOut).error)
    assertNull(store.loadSession(address.origin))
  }

  @Test
  fun `a TV signed out from the device list while asleep leaves Home when it wakes`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    val session = session(store)
    signedIn(session)

    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Not signed in.","messageKey":"err.notSignedIn"}"""))
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Not signed in.","messageKey":"err.notSignedIn"}"""))
    session.refreshPolicy()
    val state = settle(session)

    assertTrue("expected signed out, was $state", state is SessionState.SignedOut)
    assertEquals(ApiFailure.SessionExpired, (state as SessionState.SignedOut).error)
    assertNull(store.loadSession(address.origin))
  }

  @Test
  fun `a TV signed out while in use leaves the page on the first refused request`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context)
    store.serverUrl = address.display
    store.saveSession(address.origin, "token")
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"library"}"""))
    val session = session(store)
    val api = signedIn(session).api
    val card = File(context.filesDir, "watchnext/card.jpg").apply { parentFile!!.mkdirs(); writeText("x") }

    // A refusal while the account is still signed in is somebody's wrong PIN, not the end of it.
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.badPin"}"""))
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    runBlocking { runCatching { api.network() } }
    assertSame(api, signedIn(session).api)
    assertTrue(card.exists())

    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.notSignedIn"}"""))
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.notSignedIn"}"""))
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.notSignedIn"}"""))
    runBlocking { runCatching { api.network() } }
    val state = settle(session)
    assertTrue(state is SessionState.SignedOut)
    assertEquals(ApiFailure.SessionExpired, (state as SessionState.SignedOut).error)
    assertFalse("what the account watched stays on the home screen", card.exists())
  }

  @Test
  fun `a signed-in account without a device credential requests one once`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "token")
    }
    server.enqueue(
      MockResponse().setBody("""{"username":"ondra","language":"cs","deviceCredential":false}"""),
    )
    server.enqueue(
      MockResponse().setResponseCode(204)
        .addHeader("Set-Cookie", "stremio_offline_device=nas.device; Path=/api; HttpOnly; Max-Age=3600"),
    )
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))

    val session = session(store)
    signedIn(session)

    val me = server.takeRequest()
    val device = server.takeRequest()
    val settings = server.takeRequest()
    assertEquals("/api/auth/me", me.path)
    assertEquals("/api/auth/device", device.path)
    assertEquals("POST", device.method)
    assertEquals("{}", device.body.readUtf8())
    assertEquals("/api/settings", settings.path)
    assertEquals(3, server.requestCount)
    assertEquals("nas.device", store.loadDevice(address.origin))
  }

  @Test
  fun `an expired session with remembered accounts opens the chooser using the device cookie`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "expired-session")
      saveDevice(address.origin, "nas.device")
    }
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.notSignedIn"}"""))
    server.enqueue(
      MockResponse().setBody(
        """{"profiles":[{"id":"usr_1","username":"Jana","unlock":"pin","current":false}],"canAdd":true,"canSignOut":true}""",
      ),
    )

    val session = session(store)
    val state = settle(session)

    assertEquals(SessionState.Chooser(address.display), state)
    server.takeRequest()
    val profiles = server.takeRequest()
    val header = profiles.getHeader("Cookie").orEmpty()
    assertTrue(header.contains("stremio_offline_device=nas.device"))
    assertFalse(header.contains("stremio_offline_session"))
    assertNull(store.loadSession(address.origin))
    assertEquals("nas.device", store.loadDevice(address.origin))
  }

  @Test
  fun `an expired session without a listed account signs out`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "expired-session")
      saveDevice(address.origin, "nas.device")
    }
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.notSignedIn"}"""))
    server.enqueue(MockResponse().setBody("""{"profiles":[],"canAdd":false,"canSignOut":true}"""))

    val state = settle(session(store))

    assertTrue("expected signed out, was $state", state is SessionState.SignedOut)
    assertEquals(ApiFailure.SessionExpired, (state as SessionState.SignedOut).error)
    assertNull(store.loadSession(address.origin))
  }

  @Test
  fun `a refused device profile listing signs out instead of opening the chooser`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "expired-session")
      saveDevice(address.origin, "stale-device")
    }
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.notSignedIn"}"""))
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.notSignedIn"}"""))

    val state = settle(session(store))

    assertTrue("expected signed out, was $state", state is SessionState.SignedOut)
    assertEquals(ApiFailure.SessionExpired, (state as SessionState.SignedOut).error)
  }

  @Test
  fun `signing out with another account remaining opens the chooser and keeps the device`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "session")
      saveDevice(address.origin, "nas.device")
    }
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    val session = session(store)
    signedIn(session)

    server.enqueue(MockResponse().setBody("""{"remaining":1}"""))
    session.signOut()
    val state = settle(session)

    val chooser = SessionState.Chooser(address.display)
    assertEquals(chooser, state)
    assertNull(store.loadSession(address.origin))
    assertEquals("nas.device", store.loadDevice(address.origin))

    session.addAccount()
    assertEquals(chooser, (session.state as SessionState.AddAccount).previous)
    session.cancelAddAccount()
    assertEquals(chooser, session.state)

    session.noRememberedAccounts()
    val gone = session.state
    assertTrue("expected signed out, was $gone", gone is SessionState.SignedOut)
    assertNull(store.loadSession(address.origin))
    assertNull(store.loadDevice(address.origin))
  }

  @Test
  fun `signing out the last account clears the device and opens sign-in`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "session")
      saveDevice(address.origin, "nas.device")
    }
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    val session = session(store)
    signedIn(session)

    server.enqueue(
      MockResponse().setBody("""{"remaining":0}""")
        .addHeader("Set-Cookie", "stremio_offline_device=; Path=/api; Max-Age=0")
        .addHeader("Set-Cookie", "stremio_offline_session=; Path=/; Max-Age=0"),
    )
    session.signOut()
    val state = settle(session)

    assertTrue("expected signed out, was $state", state is SessionState.SignedOut)
    assertNull(store.loadSession(address.origin))
    assertNull(store.loadDevice(address.origin))
  }

  @Test
  fun `cancelling add account restores the previous signed-in state`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "session")
    }
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    val session = session(store)
    val before = signedIn(session)

    session.addAccount()
    val adding = session.state as SessionState.AddAccount
    assertEquals(address.display, adding.address)
    assertSame(before, adding.previous)

    session.cancelAddAccount()

    assertSame(before, session.state)
    assertEquals(2, server.requestCount)
  }

  @Test
  fun `leaving for another server comes back to the account and asks what it may do now`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "session")
    }
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs","deviceCredential":true}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"catalog"}"""))
    val session = session(store)
    val before = signedIn(session)

    session.leaveForServer()
    val leaving = session.state as SessionState.AddAccount
    assertTrue(leaving.elsewhere)
    assertSame(before, leaving.previous)
    assertEquals("session", store.loadSession(address.origin))

    server.enqueue(MockResponse().setBody("""{"username":"ondra","child":true,"deviceCredential":true}"""))
    session.cancelAddAccount()
    val after = signedIn(session)
    assertTrue(after.child)

    session.leaveForServer()
    assertSame(after, session.state)
  }

  @Test
  fun `an unknown sign-out outcome checks the device accounts before choosing a screen`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "session")
      saveDevice(address.origin, "nas.device")
    }
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    val session = session(store)
    signedIn(session)

    server.enqueue(MockResponse().setBody("{}"))
    server.enqueue(
      MockResponse().setBody(
        """{"profiles":[{"id":"usr_1","username":"Jana","unlock":"pin","current":false}],"canAdd":true,"canSignOut":true,"canRemove":true}""",
      ),
    )
    session.signOut()
    val state = settle(session)

    assertEquals(SessionState.Chooser(address.display), state)
    assertNull(store.loadSession(address.origin))
    assertEquals("nas.device", store.loadDevice(address.origin))
  }

  @Test
  fun `an unknown sign-out outcome with no remembered account signs out without clearing the device`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "session")
      saveDevice(address.origin, "nas.device")
    }
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    val session = session(store)
    signedIn(session)

    server.enqueue(MockResponse().setResponseCode(500))
    server.enqueue(MockResponse().setBody("""{"profiles":[],"canAdd":false,"canSignOut":true,"canRemove":false}"""))
    session.signOut()
    val state = settle(session)

    assertTrue("expected signed out, was $state", state is SessionState.SignedOut)
    assertEquals(ApiFailure.SessionExpired, (state as SessionState.SignedOut).error)
    assertNull(store.loadSession(address.origin))
    assertEquals("nas.device", store.loadDevice(address.origin))
  }

  @Test
  fun `an unknown sign-out outcome goes offline when the device listing cannot be reached`() {
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    val store = MemoryStore(context).apply {
      serverUrl = address.display
      saveSession(address.origin, "session")
      saveDevice(address.origin, "nas.device")
    }
    server.enqueue(MockResponse().setBody("""{"username":"ondra","language":"cs"}"""))
    server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
    val session = session(store)
    signedIn(session)

    server.enqueue(MockResponse().setBody("{}"))
    server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AT_START))
    session.signOut()
    val state = settle(session)

    assertEquals(SessionState.Offline(address.display, signedOut = true), state)
    assertNull(store.loadSession(address.origin))
    assertEquals("nas.device", store.loadDevice(address.origin))
  }

  private class MemoryStore(context: Context) : SessionStore(context) {
    override var serverUrl: String? = null
    private var origin: String? = null
    private var session: String? = null
    private var deviceOrigin: String? = null
    private var device: String? = null

    override fun loadSession(origin: String): String? = session.takeIf { this.origin == origin }

    override fun saveSession(origin: String, value: String?) {
      this.origin = origin
      session = value
    }

    override fun loadDevice(origin: String): String? = device.takeIf { deviceOrigin == origin }

    override fun saveDevice(origin: String, value: String?) {
      deviceOrigin = origin
      device = value
    }

    override fun clearSession() {
      origin = null
      session = null
    }

    override fun clearDevice() {
      deviceOrigin = null
      device = null
    }
  }
}
