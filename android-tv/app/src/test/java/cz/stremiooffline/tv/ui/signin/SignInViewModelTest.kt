package cz.stremiooffline.tv.ui.signin

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.lifecycle.viewModelScope
import cz.stremiooffline.tv.data.ApiClient
import cz.stremiooffline.tv.data.ApiFailure
import cz.stremiooffline.tv.data.CookieStore
import cz.stremiooffline.tv.data.MemorySessionPersistence
import cz.stremiooffline.tv.data.MeResult
import cz.stremiooffline.tv.data.PairingErrorInfo
import cz.stremiooffline.tv.data.PairingFailure
import cz.stremiooffline.tv.data.PairingPollOutcome
import cz.stremiooffline.tv.data.PairingStartOutcome
import cz.stremiooffline.tv.data.ServerAddress
import cz.stremiooffline.tv.data.SessionStore
import cz.stremiooffline.tv.data.SettingsResponse
import cz.stremiooffline.tv.ui.shell.Section
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.setMain
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import cz.stremiooffline.tv.data.PlainSessionStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SignInViewModelTest {
  private val dispatcher = StandardTestDispatcher()
  private val context: Context = ApplicationProvider.getApplicationContext()
  private val address = ServerAddress.parse("http://nas:8090/stremio")!!
  private val api = ApiClient(address, CookieStore(address.origin, MemorySessionPersistence()))

  @Before
  fun mainDispatcher() {
    Dispatchers.setMain(dispatcher)
  }

  @After
  fun restoreDispatcher() {
    Dispatchers.resetMain()
  }

  @Test
  fun `approved pairing adopts the staged cookie and normal bootstrap`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val transport = FakeTransport(
      polls = ArrayDeque(listOf(PairingPollOutcome.Pending, PairingPollOutcome.Approved("owner", "cs"))),
    )
    var callback: Triple<String, String?, Section>? = null
    var now = 1_000L
    val timed = SignInViewModel(
      store,
      { username, language, section, _, _, _, _ -> callback = Triple(username, language, section) },
      PairingTransportFactory { transport },
      now = { now },
      wait = { now += it },
      deviceLabel = "Test TV",
    )

    timed.reset(address.display, null)
    timed.startPairing()
    advanceUntilIdle()

    assertEquals(Triple("owner", "cs", Section.Home), callback)
    assertEquals(address.display, store.serverUrl)
    assertEquals("tv-token", store.loadSession(address.origin))
    assertEquals(1, transport.settingsCalls)
    assertTrue(transport.started)
    assertEquals("Test TV", transport.startDeviceLabel)
  }

  @Test
  fun `pairing carries the stored device cookie and adopts a replacement`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val stored = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context).apply {
        saveDevice(stored.origin, "stored-device")
      }
      val pollToken = "p".repeat(43)
      server.enqueue(
        MockResponse().setResponseCode(201)
          .setBody("""{"code":"ABCDEF23","pollToken":"$pollToken","expiresIn":300,"interval":5}"""),
      )
      server.enqueue(
        MockResponse()
          .addHeader("Set-Cookie", "stremio_offline_session=paired-session; Path=/; HttpOnly; Max-Age=3600")
          .addHeader("Set-Cookie", "stremio_offline_device=replacement-device; Path=/api; HttpOnly; Max-Age=3600")
          .setBody("""{"status":"approved","username":"owner","role":"user","language":"cs"}"""),
      )
      server.enqueue(MockResponse().setBody("""{"username":"owner","language":"cs"}"""))
      server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
      var signedIn = 0
      val viewModel = SignInViewModel(
        store,
        { _, _, _, _, _, _, _ -> signedIn += 1 },
        now = { 1_000L },
        wait = {},
        deviceLabel = "Test TV",
      )

      viewModel.reset(stored.display, null)
      viewModel.startPairing()
      settle(viewModel)

      val start = server.takeRequest()
      val poll = server.takeRequest()
      assertEquals("/api/auth/pair/start", start.path)
      assertTrue(start.getHeader("Cookie").orEmpty().contains("stremio_offline_device=stored-device"))
      assertEquals("/api/auth/pair/poll", poll.path)
      assertTrue(poll.getHeader("Cookie").orEmpty().contains("stremio_offline_device=stored-device"))
      assertEquals("paired-session", store.loadSession(stored.origin))
      assertEquals("replacement-device", store.loadDevice(stored.origin))
      assertEquals(1, signedIn)
    } finally {
      server.shutdown()
      Dispatchers.setMain(dispatcher)
    }
  }

  @Test
  fun `add account password sign-in ignores the current session and logs in the typed account`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val stored = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context).apply {
        serverUrl = stored.display
        saveSession(stored.origin, "current-session")
        saveDevice(stored.origin, "nas.device")
      }
      var signedIn: String? = null
      val viewModel = SignInViewModel(
        store,
        { username, _, _, _, _, _, _ -> signedIn = username },
        deviceLabel = "Test TV",
      )
      server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
      server.enqueue(
        MockResponse()
          .addHeader("Set-Cookie", "stremio_offline_session=new-session; Path=/; HttpOnly; Max-Age=3600")
          .addHeader("Set-Cookie", "stremio_offline_device=new-device; Path=/api; HttpOnly; Max-Age=3600")
          .setBody("""{"username":"new","role":"user","mustChangePassword":false}"""),
      )
      server.enqueue(MockResponse().setBody("""{"username":"new","language":"cs"}"""))
      server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))

      viewModel.reset(stored.display, null, SignInMode.AddAccount)
      viewModel.onUsernameChange("new")
      viewModel.onPasswordChange("secret")
      viewModel.signIn()
      settle(viewModel)

      assertEquals("new", signedIn)
      assertEquals("/api/status", server.takeRequest().path)
      val login = server.takeRequest()
      assertEquals("/api/auth/login", login.path)
      val body = login.body.readUtf8()
      assertTrue(body.contains("\"username\":\"new\""))
      assertTrue(body.contains("\"password\":\"secret\""))
      val cookie = login.getHeader("Cookie").orEmpty()
      assertTrue(cookie.contains("stremio_offline_device=nas.device"))
      assertTrue(!cookie.contains("stremio_offline_session="))
      assertEquals("/api/auth/me", server.takeRequest().path)
      assertEquals("/api/settings", server.takeRequest().path)
      assertEquals("new-session", store.loadSession(stored.origin))
      assertEquals("new-device", store.loadDevice(stored.origin))
    } finally {
      server.shutdown()
      Dispatchers.setMain(dispatcher)
    }
  }

  @Test
  fun `changing the server asks nothing of the one being left`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val here = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context).apply {
        serverUrl = here.display
        saveSession(here.origin, "current-session")
      }
      val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> error("signed in") }, deviceLabel = "Test TV")
      viewModel.reset(here.display, null, SignInMode.ChangeServer)
      viewModel.onServerChange(here.display + "/")
      viewModel.onUsernameChange("other")
      viewModel.onPasswordChange("secret")
      viewModel.checkServer()
      assertEquals(ServerCheck.Same, viewModel.state.check)
      viewModel.signIn()
      viewModel.startPairing()
      settle(viewModel)

      assertEquals(ServerCheck.Same, viewModel.state.check)
      assertEquals(PairingState.Idle, viewModel.state.pairing)
      assertEquals(0, server.requestCount)
      assertEquals("current-session", store.loadSession(here.origin))
    } finally {
      server.shutdown()
      Dispatchers.setMain(dispatcher)
    }
  }

  @Test
  fun `another server takes over only once it lets somebody in and the first keeps its accounts`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val home = ServerAddress.parse("http://home.test:8090")!!
      val cabin = ServerAddress.parse(server.url("/").toString())!!
      val store = PlainSessionStore(context).apply {
        serverUrl = home.display
        saveSession(home.origin, "home-session")
        saveDevice(home.origin, "home-device")
      }
      var signedIn: String? = null
      val viewModel = SignInViewModel(store, { username, _, _, _, _, _, _ -> signedIn = username }, deviceLabel = "Test TV")
      viewModel.reset(home.display, null, SignInMode.ChangeServer)
      viewModel.onServerChange(cabin.display)
      viewModel.onUsernameChange("new")
      viewModel.onPasswordChange("secret")

      server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.9.67"}"""))
      server.enqueue(MockResponse().setBody("""{"username":"new","role":"user","mustChangePassword":true}"""))
      server.enqueue(MockResponse().setBody("""{"remaining":0}"""))
      viewModel.signIn()
      settle(viewModel)
      assertEquals(ApiFailure.MustChangePassword, viewModel.state.error)
      assertEquals(home.display, store.serverUrl)
      assertEquals("home-session", store.loadSession(home.origin))

      server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.9.67"}"""))
      server.enqueue(
        MockResponse()
          .addHeader("Set-Cookie", "stremio_offline_session=cabin-session; Path=/; HttpOnly; Max-Age=3600")
          .addHeader("Set-Cookie", "stremio_offline_device=cabin-device; Path=/api; HttpOnly; Max-Age=3600")
          .setBody("""{"username":"new","role":"user","mustChangePassword":false}"""),
      )
      server.enqueue(MockResponse().setBody("""{"username":"new","language":"cs"}"""))
      server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
      viewModel.signIn()
      settle(viewModel)

      assertEquals("new", signedIn)
      assertEquals(cabin.display, store.serverUrl)
      assertEquals("cabin-session", store.loadSession(cabin.origin))
      assertEquals("cabin-device", store.loadDevice(cabin.origin))
      assertEquals("home-device", store.loadDevice(home.origin))
      repeat(server.requestCount) { assertTrue(!server.takeRequest().getHeader("Cookie").orEmpty().contains("home-")) }
    } finally {
      server.shutdown()
      Dispatchers.setMain(dispatcher)
    }
  }

  @Test
  fun `add account two-step code also carries only the device cookie`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val stored = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context).apply {
        serverUrl = stored.display
        saveSession(stored.origin, "current-session")
        saveDevice(stored.origin, "nas.device")
      }
      var signedIn: String? = null
      val viewModel = SignInViewModel(
        store,
        { username, _, _, _, _, _, _ -> signedIn = username },
        deviceLabel = "Test TV",
      )
      server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
      server.enqueue(
        MockResponse().setResponseCode(401)
          .setBody("""{"messageKey":"err.secondFactorRequired","challenge":"tok"}"""),
      )
      server.enqueue(
        MockResponse()
          .addHeader("Set-Cookie", "stremio_offline_session=new-session; Path=/; HttpOnly; Max-Age=3600")
          .addHeader("Set-Cookie", "stremio_offline_device=new-device; Path=/api; HttpOnly; Max-Age=3600")
          .setBody("""{"username":"new","role":"user","mustChangePassword":false}"""),
      )
      server.enqueue(MockResponse().setBody("""{"username":"new","language":"cs"}"""))
      server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))

      viewModel.reset(stored.display, null, SignInMode.AddAccount)
      viewModel.onUsernameChange("new")
      viewModel.onPasswordChange("secret")
      viewModel.signIn()
      settle(viewModel)

      assertEquals("tok", viewModel.state.challenge)
      assertEquals("/api/status", server.takeRequest().path)
      val login = server.takeRequest()
      assertEquals("/api/auth/login", login.path)
      assertTrue(!login.getHeader("Cookie").orEmpty().contains("stremio_offline_session="))
      assertEquals("current-session", store.loadSession(stored.origin))
      assertEquals("nas.device", store.loadDevice(stored.origin))

      viewModel.onCodeChange("123456")
      viewModel.submitCode()
      settle(viewModel)

      assertEquals("new", signedIn)
      val code = server.takeRequest()
      assertEquals("/api/auth/login/code", code.path)
      val cookie = code.getHeader("Cookie").orEmpty()
      assertTrue(cookie.contains("stremio_offline_device=nas.device"))
      assertTrue(!cookie.contains("stremio_offline_session="))
      assertEquals("/api/auth/me", server.takeRequest().path)
      assertEquals("/api/settings", server.takeRequest().path)
      assertEquals("new-session", store.loadSession(stored.origin))
      assertEquals("new-device", store.loadDevice(stored.origin))
    } finally {
      server.shutdown()
      Dispatchers.setMain(dispatcher)
    }
  }

  @Test
  fun `pairing starts with the stored device name`() = runTest(dispatcher) {
    val transport = FakeTransport(polls = ArrayDeque(listOf(PairingPollOutcome.Approved("owner", "cs"))))
    val viewModel = SignInViewModel(
      MemoryStore(context),
      { _, _, _, _, _, _, _ -> },
      PairingTransportFactory { transport },
      now = { 1_000L },
      wait = {},
      deviceLabel = "Test TV",
      deviceName = { "Living room TV" },
    )

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    advanceUntilIdle()

    assertEquals("Living room TV", transport.startDeviceLabel)
  }

  @Test
  fun `polling stops at the original TTL instead of spinning`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val transport = FakeTransport(
      expiresIn = 12,
      polls = ArrayDeque(List(20) { PairingPollOutcome.Pending }),
    )
    var now = 1_000L
    val viewModel = SignInViewModel(
      store,
      { _, _, _, _, _, _, _ -> error("signed in after expiry") },
      PairingTransportFactory { transport },
      now = { now },
      wait = { now += it },
      deviceLabel = "Test TV",
    )

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    advanceUntilIdle()

    val failed = viewModel.state.pairing as PairingState.Failed
    assertEquals(PairingFailure.Expired, failed.error.failure)
    assertEquals(2, transport.pollCalls)
  }

  @Test
  fun `transport failures use bounded backoff within the TTL`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val transport = FakeTransport(
      polls = ArrayDeque(listOf(
        PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.Unreachable)),
        PairingPollOutcome.Pending,
        PairingPollOutcome.Approved("owner", "en"),
      )),
    )
    val waits = mutableListOf<Long>()
    var now = 1_000L
    val viewModel = SignInViewModel(
      store,
      { _, _, _, _, _, _, _ -> },
      PairingTransportFactory { transport },
      now = { now },
      wait = { waits += it; now += it },
      deviceLabel = "Test TV",
    )

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    advanceUntilIdle()

    assertEquals(listOf(5_000L, 10_000L, 5_000L), waits.take(3))
  }

  @Test
  fun `a permanent source ban stops pairing`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val transport = FakeTransport(
      polls = ArrayDeque(listOf(
        PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.SourceBannedPermanent)),
        PairingPollOutcome.Pending,
      )),
    )
    val viewModel = viewModel(store, transport) { _, _, _, _, _, _, _ -> }

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    advanceUntilIdle()

    val failed = viewModel.state.pairing as PairingState.Failed
    assertEquals(PairingFailure.SourceBannedPermanent, failed.error.failure)
    assertEquals(1, transport.pollCalls)
  }

  @Test
  fun `a source ban beyond the pairing lifetime stops polling`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val transport = FakeTransport(
      expiresIn = 30,
      polls = ArrayDeque(listOf(
        PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.SourceBanned, seconds = 30)),
        PairingPollOutcome.Pending,
      )),
    )
    var now = 1_000L
    val viewModel = SignInViewModel(
      store,
      { _, _, _, _, _, _, _ -> },
      PairingTransportFactory { transport },
      now = { now },
      wait = { now += it },
      deviceLabel = "Test TV",
    )

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    advanceUntilIdle()

    val failed = viewModel.state.pairing as PairingState.Failed
    assertEquals(PairingFailure.SourceBanned, failed.error.failure)
    assertEquals(1, transport.pollCalls)
  }

  @Test
  fun `the ban line goes on the next pending answer and on a later busy answer`() = runTest(dispatcher) {
    for (after in listOf(
      PairingPollOutcome.Pending,
      PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.Busy, seconds = 6)),
    )) {
      val store = MemoryStore(context)
      var now = 1_000L
      val transport = FakeTransport(
        polls = ArrayDeque(listOf(
          PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.SourceBanned, seconds = 12)),
          after,
        )),
        clock = { now },
      )
      val gate = CompletableDeferred<Unit>()
      val waits = mutableListOf<Long>()
      val viewModel = SignInViewModel(
        store,
        { _, _, _, _, _, _, _ -> },
        PairingTransportFactory { transport },
        now = { now },
        wait = {
          waits += it
          now += it
          if (waits.size == 3) gate.await()
        },
        deviceLabel = "Test TV",
      )

      viewModel.reset(address.display, null)
      viewModel.startPairing()
      runCurrent()

      val waiting = viewModel.state.pairing as PairingState.Waiting
      assertEquals(null, waiting.banSeconds)
      gate.complete(Unit)
      viewModel.cancelPairing()
      advanceUntilIdle()
    }
  }

  @Test
  fun `a shorter source ban keeps polling and is cleared by approval`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    var now = 1_000L
    val transport = FakeTransport(
      polls = ArrayDeque(listOf(
        PairingPollOutcome.Failed(PairingErrorInfo(PairingFailure.SourceBanned, seconds = 12)),
        PairingPollOutcome.Approved("owner", "en"),
      )),
      clock = { now },
    )
    val gate = CompletableDeferred<Unit>()
    val waits = mutableListOf<Long>()
    var signedIn = false
    val viewModel = SignInViewModel(
      store,
      { _, _, _, _, _, _, _ -> signedIn = true },
      PairingTransportFactory { transport },
      now = { now },
      wait = {
        waits += it
        now += it
        if (waits.size == 2) gate.await()
      },
      deviceLabel = "Test TV",
    )

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    runCurrent()

    val waiting = viewModel.state.pairing as PairingState.Waiting
    assertEquals(12, waiting.banSeconds)
    assertEquals(listOf(5_000L, 12_000L), waits)

    gate.complete(Unit)
    advanceUntilIdle()
    assertEquals(true, signedIn)
    assertEquals(listOf(6_000L, 18_000L), transport.pollTimes)
    assertEquals(PairingState.Idle, viewModel.state.pairing)
  }

  @Test
  fun `a source ban from pairing start is terminal`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val transport = FakeTransport(
      startOutcome = PairingStartOutcome.Failed(PairingErrorInfo(PairingFailure.SourceBanned, seconds = 20)),
    )
    val viewModel = viewModel(store, transport) { _, _, _, _, _, _, _ -> }

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    advanceUntilIdle()

    val failed = viewModel.state.pairing as PairingState.Failed
    assertEquals(PairingFailure.SourceBanned, failed.error.failure)
    assertEquals(20, failed.error.seconds)
    assertEquals(0, transport.pollCalls)
  }

  @Test
  fun `a late approval cannot persist or call back after cancellation`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val gate = CompletableDeferred<PairingPollOutcome>()
    val transport = FakeTransport(gate = gate)
    var callbacks = 0
    var now = 1_000L
    val viewModel = SignInViewModel(
      store,
      { _, _, _, _, _, _, _ -> callbacks += 1 },
      PairingTransportFactory { transport },
      now = { now },
      wait = { now += it },
      deviceLabel = "Test TV",
    )

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    runCurrent()
    viewModel.cancelPairing()
    gate.complete(PairingPollOutcome.Approved("owner", "en"))
    advanceUntilIdle()

    assertEquals(0, callbacks)
    assertNull(store.serverUrl)
    assertNull(store.loadSession(address.origin))
  }

  @Test
  fun `changing the server cancels a late approval`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val gate = CompletableDeferred<PairingPollOutcome>()
    val transport = FakeTransport(gate = gate)
    var callbacks = 0
    var now = 1_000L
    val viewModel = SignInViewModel(
      store,
      { _, _, _, _, _, _, _ -> callbacks += 1 },
      PairingTransportFactory { transport },
      now = { now },
      wait = { now += it },
      deviceLabel = "Test TV",
    )

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    runCurrent()
    viewModel.onServerChange("http://other:8090/prefix")
    gate.complete(PairingPollOutcome.Approved("owner", "en"))
    advanceUntilIdle()

    assertEquals(0, callbacks)
    assertNull(store.serverUrl)
  }

  @Test
  fun `unsupported server is terminal and retryable`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val transport = FakeTransport(
      startOutcome = PairingStartOutcome.Failed(PairingErrorInfo(PairingFailure.Unsupported)),
    )
    val viewModel = viewModel(store, transport) { _, _, _, _, _, _, _ -> }

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    advanceUntilIdle()

    val failed = viewModel.state.pairing as PairingState.Failed
    assertEquals(PairingFailure.Unsupported, failed.error.failure)
    assertEquals(0, transport.pollCalls)
  }

  @Test
  fun `the full display including a reverse proxy prefix reaches the pairing client`() = runTest(dispatcher) {
    val store = MemoryStore(context)
    val transport = FakeTransport(
      polls = ArrayDeque(listOf(PairingPollOutcome.Approved("owner", "en"))),
    )
    val expected = address
    val factory = PairingTransportFactory { seen -> assertEquals(expected.display, seen.display); transport }
    val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> }, factory, deviceLabel = "Test TV")

    viewModel.reset(address.display, null)
    viewModel.startPairing()
    advanceUntilIdle()

    assertEquals(address.display, store.serverUrl)
  }

  @Test
  fun `the qr link keeps a reverse proxy prefix and carries the code`() {
    val prefixed = ServerAddress.parse("https://nas.example/stremio/")!!
    assertEquals("https://nas.example/stremio/?pair=ABCDEF23", pairingLink(prefixed, "ABCDEF23"))
    assertEquals("http://10.0.2.2:8090/?pair=ABCDEF23", pairingLink(ServerAddress.parse("10.0.2.2:8090")!!, "ABCDEF23"))
  }

  @Test
  fun `password sign-in answered second factor without a challenge keeps no session`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      var signedIn = 0
      val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> signedIn += 1 })
      server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
      server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Not signed in.","messageKey":"err.notSignedIn"}"""))
      server.enqueue(
        MockResponse().setResponseCode(401)
          .setBody("""{"error":"Second factor required.","messageKey":"err.secondFactorRequired"}"""),
      )
      viewModel.reset(address.display, null)
      viewModel.onUsernameChange("demo")
      viewModel.onPasswordChange("secret")
      viewModel.signIn()
      settle(viewModel)

      assertEquals(ApiFailure.SecondFactor, viewModel.state.error)
      assertNull(viewModel.state.challenge)
      assertNull(store.loadSession(address.origin))
      assertEquals(0, signedIn)
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `second factor with a challenge opens the code step`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      var signedIn = 0
      val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> signedIn += 1 })
      openCodeStep(server, viewModel, address)

      assertEquals("tok", viewModel.state.challenge)
      assertEquals("", viewModel.state.password)
      assertEquals("", viewModel.state.code)
      assertNull(viewModel.state.error)
      assertEquals(false, viewModel.state.busy)
      assertNull(store.loadSession(address.origin))
      assertEquals(0, signedIn)
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `a right code ends signed in with a stored session`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      var signedIn: String? = null
      val viewModel = SignInViewModel(store, { username, _, _, _, _, _, _ -> signedIn = username })
      openCodeStep(server, viewModel, address)
      server.enqueue(
        MockResponse()
          .setHeader("set-cookie", "stremio_offline_session=tv-session; Path=/; HttpOnly; Max-Age=2592000")
          .setBody("""{"username":"demo","role":"admin","mustChangePassword":false}"""),
      )
      server.enqueue(MockResponse().setBody("""{"username":"demo","language":"cs"}"""))
      server.enqueue(MockResponse().setBody("""{"startView":"home","uiLanguage":"cs"}"""))
      viewModel.onCodeChange("123456")
      viewModel.submitCode()
      settle(viewModel)

      assertEquals("demo", signedIn)
      assertEquals("tv-session", store.loadSession(address.origin))
      assertEquals(address.display, store.serverUrl)
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `a wrong code keeps the step and clears the field`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      var signedIn = 0
      val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> signedIn += 1 })
      openCodeStep(server, viewModel, address)
      server.enqueue(
        MockResponse().setResponseCode(401)
          .setBody("""{"error":"The code is wrong.","messageKey":"err.badCode"}"""),
      )
      viewModel.onCodeChange("000000")
      viewModel.submitCode()
      settle(viewModel)

      assertEquals("tok", viewModel.state.challenge)
      assertEquals("", viewModel.state.code)
      assertEquals(ApiFailure.BadCode, viewModel.state.error)
      assertEquals(false, viewModel.state.busy)
      assertEquals(0, signedIn)
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `an expired challenge returns to the password form`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> })
      openCodeStep(server, viewModel, address)
      server.enqueue(
        MockResponse().setResponseCode(401)
          .setBody("""{"error":"The sign-in took too long. Enter your password again.","messageKey":"err.challengeExpired"}"""),
      )
      viewModel.onCodeChange("000000")
      viewModel.submitCode()
      settle(viewModel)

      assertNull(viewModel.state.challenge)
      assertEquals("", viewModel.state.code)
      assertEquals(ApiFailure.ChallengeExpired, viewModel.state.error)
      assertEquals("demo", viewModel.state.username)
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `two-factor setup required after the code signs out like the password path`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      var signedIn = 0
      val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> signedIn += 1 })
      openCodeStep(server, viewModel, address)
      server.enqueue(
        MockResponse()
          .setHeader("set-cookie", "stremio_offline_session=tmp; Path=/; HttpOnly")
          .setBody("""{"username":"demo","role":"admin","twoFactorSetupRequired":true}"""),
      )
      server.enqueue(MockResponse().setResponseCode(204))
      viewModel.onCodeChange("123456")
      viewModel.submitCode()
      settle(viewModel)

      assertEquals(ApiFailure.TwoFactorSetup, viewModel.state.error)
      assertNull(store.loadSession(address.origin))
      assertEquals(0, signedIn)
      val paths = List(server.requestCount) { server.takeRequest().path }
      assertTrue(paths.contains("/api/auth/login/code"))
      assertTrue(paths.contains("/api/auth/logout"))
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `password sign-in that requires two-factor setup logs out and clears the session`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      var signedIn = 0
      val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> signedIn += 1 })
      server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
      server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Not signed in.","messageKey":"err.notSignedIn"}"""))
      server.enqueue(
        MockResponse()
          .setHeader("set-cookie", "stremio_offline_session=tmp; Path=/; HttpOnly")
          .setBody("""{"username":"demo","role":"admin","twoFactorSetupRequired":true}"""),
      )
      server.enqueue(MockResponse().setBody("""{"username":"demo"}"""))
      server.enqueue(MockResponse().setBody("""{"startView":"home"}"""))
      viewModel.reset(address.display, null)
      viewModel.onUsernameChange("demo")
      viewModel.onPasswordChange("secret")
      viewModel.signIn()
      settle(viewModel)

      assertEquals(ApiFailure.TwoFactorSetup, viewModel.state.error)
      assertNull(store.loadSession(address.origin))
      assertEquals(0, signedIn)
      val paths = List(server.requestCount) { server.takeRequest().path }
      assertTrue(paths.contains("/api/auth/logout"))
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `password sign-in reports a source ban with its wait`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      val viewModel = SignInViewModel(store, { _, _, _, _, _, _, _ -> error("signed in") })
      server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
      server.enqueue(MockResponse().setResponseCode(401).setBody("""{"messageKey":"err.notSignedIn"}"""))
      server.enqueue(
        MockResponse().setResponseCode(429).setHeader("Retry-After", "23")
          .setBody("""{"messageKey":"err.signInBanned","vars":{"seconds":19}}"""),
      )
      viewModel.reset(address.display, null)
      viewModel.onUsernameChange("demo")
      viewModel.onPasswordChange("secret")
      viewModel.signIn()
      settle(viewModel)

      assertEquals(ApiFailure.SourceBanned, viewModel.state.error)
      assertEquals(23, viewModel.state.errorSeconds)
      assertNull(store.loadSession(address.origin))
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `a challenge that arrives after the address changed is dropped`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val viewModel = SignInViewModel(MemoryStore(context), { _, _, _, _, _, _, _ -> })
      server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
      server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Not signed in.","messageKey":"err.notSignedIn"}"""))
      server.enqueue(
        MockResponse().setResponseCode(401).setBodyDelay(400, TimeUnit.MILLISECONDS)
          .setBody("""{"error":"Second factor required.","messageKey":"err.secondFactorRequired","challenge":"tok"}"""),
      )
      viewModel.reset(address.display, null)
      viewModel.onUsernameChange("demo")
      viewModel.onPasswordChange("secret")
      viewModel.signIn()
      while (server.requestCount < 3) Thread.sleep(10)
      val other = MockWebServer()
      other.start()
      try {
        val otherAddress = ServerAddress.parse(other.url("/").toString())!!
        viewModel.onServerChange(otherAddress.display)
        settle(viewModel)

        assertNull(viewModel.state.challenge)
        assertNull(viewModel.state.challengeServer)
        assertEquals(false, viewModel.state.busy)

        // The new server can be signed in to at once: nothing from the old attempt holds the screen.
        other.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
        other.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Not signed in.","messageKey":"err.notSignedIn"}"""))
        other.enqueue(
          MockResponse().setResponseCode(401)
            .setBody("""{"error":"Second factor required.","messageKey":"err.secondFactorRequired","challenge":"other-tok"}"""),
        )
        viewModel.onPasswordChange("secret")
        viewModel.signIn()
        settle(viewModel)
        assertEquals("other-tok", viewModel.state.challenge)
        assertEquals(otherAddress.display, viewModel.state.challengeServer)
      } finally {
        other.shutdown()
      }
    } finally {
      server.shutdown()
    }
  }

  @Test
  fun `changing servers while settings load discards the staged session`() =
    verifyServerChangeWhileSigningIn("/api/settings")

  @Test
  fun `a late login cookie cannot replace the new server session`() =
    verifyServerChangeWhileSigningIn("/api/auth/login/code")

  private fun verifyServerChangeWhileSigningIn(blockedPath: String) {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val oldServer = MockWebServer()
    val newServer = MockWebServer()
    oldServer.start()
    newServer.start()
    try {
      val oldAddress = ServerAddress.parse(oldServer.url("/").toString())!!
      val newAddress = ServerAddress.parse(newServer.url("/").toString())!!
      val store = MemoryStore(context)
      val newSessionReady = CountDownLatch(1)
      val signedIn = mutableListOf<String>()
      val viewModel = SignInViewModel(store, { username, _, _, _, _, _, _ ->
        signedIn += username
        if (username == "new") newSessionReady.countDown()
      })
      openCodeStep(oldServer, viewModel, oldAddress)
      repeat(3) { oldServer.takeRequest() }
      val oldCookie = MockResponse()
        .setHeader("set-cookie", "stremio_offline_session=old-token; Path=/; HttpOnly")
        .setBody("""{"username":"demo","role":"admin"}""")
      if (blockedPath == "/api/settings") {
        oldServer.enqueue(oldCookie)
        oldServer.enqueue(MockResponse().setBody("""{"username":"demo","language":"cs"}"""))
      }
      viewModel.onCodeChange("123456")
      viewModel.submitCode()
      val paths = if (blockedPath == "/api/settings") listOf("/api/auth/login/code", "/api/auth/me", blockedPath) else listOf(blockedPath)
      for (path in paths) assertEquals(path, oldServer.takeRequest(5, TimeUnit.SECONDS)?.path)

      viewModel.onServerChange(newAddress.display)
      newServer.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
      newServer.enqueue(MockResponse().setResponseCode(401).setBody("{}"))
      newServer.enqueue(MockResponse()
        .setHeader("set-cookie", "stremio_offline_session=new-token; Path=/; HttpOnly")
        .setBody("""{"username":"new","role":"user"}"""))
      newServer.enqueue(MockResponse().setBody("""{"username":"new","language":"cs"}"""))
      newServer.enqueue(MockResponse().setBody("{}"))
      viewModel.onUsernameChange("new")
      viewModel.onPasswordChange("secret")
      viewModel.signIn()
      assertTrue(newSessionReady.await(5, TimeUnit.SECONDS))

      oldServer.enqueue(if (blockedPath == "/api/settings") MockResponse().setBody("{}") else oldCookie)
      settle(viewModel)
      assertEquals(listOf("new"), signedIn)
      assertEquals(newAddress.display, store.serverUrl)
      assertEquals("new-token", store.loadSession(newAddress.origin))
    } finally {
      oldServer.shutdown()
      newServer.shutdown()
    }
  }

  @Test
  fun `back is refused while a code is out and the sign-in still completes`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val store = MemoryStore(context)
      var signedIn: String? = null
      val viewModel = SignInViewModel(store, { username, _, _, _, _, _, _ -> signedIn = username })
      openCodeStep(server, viewModel, address)
      server.enqueue(
        MockResponse().setBodyDelay(400, TimeUnit.MILLISECONDS)
          .setHeader("set-cookie", "stremio_offline_session=tv-session; Path=/; HttpOnly; Max-Age=2592000")
          .setBody("""{"username":"demo","role":"admin","mustChangePassword":false}"""),
      )
      server.enqueue(MockResponse().setBody("""{"username":"demo","language":"cs"}"""))
      server.enqueue(MockResponse().setBody("""{"startView":"home","uiLanguage":"cs"}"""))
      viewModel.onCodeChange("123456")
      viewModel.submitCode()
      assertEquals(true, viewModel.state.busy)
      viewModel.cancelCode()
      assertEquals("tok", viewModel.state.challenge)
      settle(viewModel)

      assertEquals("demo", signedIn)
    } finally {
      server.shutdown()
    }
  }

  private fun openCodeStep(server: MockWebServer, viewModel: SignInViewModel, address: ServerAddress) {
    server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}"""))
    server.enqueue(MockResponse().setResponseCode(401).setBody("""{"error":"Not signed in.","messageKey":"err.notSignedIn"}"""))
    server.enqueue(
      MockResponse().setResponseCode(401)
        .setBody("""{"error":"Second factor required.","messageKey":"err.secondFactorRequired","challenge":"tok"}"""),
    )
    viewModel.reset(address.display, null)
    viewModel.onUsernameChange("demo")
    viewModel.onPasswordChange("secret")
    viewModel.signIn()
    settle(viewModel)
  }

  @Test
  fun `an empty form asks for its field instead of sending a failed attempt`() {
    Dispatchers.setMain(Dispatchers.Unconfined)
    val server = MockWebServer()
    server.start()
    try {
      val address = ServerAddress.parse(server.url("/").toString())!!
      val viewModel = SignInViewModel(MemoryStore(context), { _, _, _, _, _, _, _ -> }, deviceLabel = "Test TV")
      repeat(2) { server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.7.61"}""")) }
      viewModel.reset(address.display, null, SignInMode.AddAccount)

      viewModel.signIn()
      settle(viewModel)
      assertEquals(SignInField.Username, viewModel.state.missing)
      assertEquals(false, viewModel.state.busy)

      viewModel.onUsernameChange("new")
      viewModel.signIn()
      settle(viewModel)
      assertEquals(SignInField.Password, viewModel.state.missing)
      assertNull(viewModel.state.error)
      assertEquals(listOf("/api/status", "/api/status"), List(server.requestCount) { server.takeRequest().path })
    } finally {
      server.shutdown()
    }
  }

  private fun settle(viewModel: SignInViewModel) {
    runBlocking {
      val work = viewModel.viewModelScope.coroutineContext.job
      while (true) {
        val running = work.children.toList()
        if (running.isEmpty()) break
        running.joinAll()
      }
    }
  }

  private fun viewModel(
    store: MemoryStore,
    transport: FakeTransport,
    callback: (String, String?, Section, ApiClient, Boolean, Boolean, cz.stremiooffline.tv.data.AvatarDto?) -> Unit,
  ) = SignInViewModel(
    store,
    callback,
    PairingTransportFactory { transport },
    now = { 1_000L },
    wait = {},
    deviceLabel = "Test TV",
  )

  private inner class FakeTransport(
    private val startOutcome: PairingStartOutcome = PairingStartOutcome.Started("ABCDEF23", "p".repeat(43), 300, 5),
    private val polls: ArrayDeque<PairingPollOutcome> = ArrayDeque(),
    private val gate: CompletableDeferred<PairingPollOutcome>? = null,
    private val expiresIn: Int = 300,
    private val clock: () -> Long = { 0L },
  ) : PairingTransport {
    override val api: ApiClient = this@SignInViewModelTest.api
    var started = false
    var startDeviceLabel: String? = null
    var pollCalls = 0
    val pollTimes = mutableListOf<Long>()
    var settingsCalls = 0

    override suspend fun start(deviceLabel: String): PairingStartOutcome {
      started = true
      startDeviceLabel = deviceLabel
      return when (val outcome = startOutcome) {
        is PairingStartOutcome.Started -> outcome.copy(expiresIn = expiresIn)
        else -> outcome
      }
    }

    override suspend fun poll(pollToken: String): PairingPollOutcome {
      pollCalls += 1
      pollTimes += clock()
      return gate?.await() ?: if (polls.isEmpty()) PairingPollOutcome.Pending else polls.removeFirst()
    }

    override suspend fun me(): MeResult = MeResult.SignedIn("owner", "cs")

    override suspend fun settings(): SettingsResponse {
      settingsCalls += 1
      return SettingsResponse(startView = "home", uiLanguage = "cs")
    }

    override fun stagedSession(): String? = "tv-token"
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
