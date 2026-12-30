package cz.stremiooffline.tv.data

import cz.stremiooffline.tv.diagnostics.AppLog
import java.io.ByteArrayInputStream
import java.security.KeyStore
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.OkHttpClient
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.BufferedSource
import okio.ForwardingSource
import okio.buffer
import org.junit.After
import org.junit.Before
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import kotlinx.coroutines.asCoroutineDispatcher
import org.junit.Test

class ApiClientTest {

  private val server = MockWebServer()

  private val DESCRIPTOR = """{"id":"p1","url":"stream.mp4"}"""

  @Before
  fun resetNetwork() {
    NetworkPlace.resetForTests()
  }

  @After
  fun shutdown() {
    NetworkPlace.resetForTests()
    server.shutdown()
  }

  @Test
  fun `status answers with the version`() = runTest {
    server.enqueue(MockResponse().setBody("""{"status":"ok","version":"0.5.36","restricted":false}"""))
    assertEquals("0.5.36", client(start()).status().version)
  }

  @Test
  fun `a network header on any successful response updates the place`() = runTest {
    server.enqueue(MockResponse().setBody("[]").addHeader("x-network", "away"))
    client(start()).addons()
    assertTrue(NetworkPlace.away.value)
  }

  @Test
  fun `network reads and notes the answer`() = runTest {
    server.enqueue(MockResponse().setBody("""{"away":true}"""))
    assertTrue(client(start()).network())
    assertEquals("/api/network", server.takeRequest().path)
    assertTrue(NetworkPlace.away.value)
  }

  @Test
  @OptIn(ExperimentalCoroutinesApi::class)
  fun `cancelling a request cancels the HTTP call before its response`() = runTest {
    server.enqueue(
      MockResponse()
        .setBody("""{"status":"ok","version":"0.5.36","restricted":false}""")
        .setHeadersDelay(5, TimeUnit.SECONDS),
    )
    val observed = AtomicReference<Call?>()
    val failed = CountDownLatch(1)
    val listener = object : EventListener() {
      override fun callStart(call: Call) {
        observed.set(call)
      }

      override fun callFailed(call: Call, ioe: java.io.IOException) {
        failed.countDown()
      }
    }
    val address = start()
    val api = ApiClient(
      address,
      CookieStore(address.origin, Memory()),
      OkHttpClient.Builder().eventListener(listener).build(),
    )

    val job = launch { runCatching { api.status() } }
    runCurrent()
    assertTrue(server.takeRequest(2, TimeUnit.SECONDS) != null)
    withTimeout(1_000) { job.cancelAndJoin() }

    assertTrue(observed.get()!!.isCanceled())
    assertTrue(failed.await(1, TimeUnit.SECONDS))
  }

  @Test
  fun `cancelled status response is closed once off the fake main thread`() {
    runCancellationScenario(
      responseBody = statusResponseBody(),
      request = { status() },
    )
  }

  @Test
  fun `cancelled poll response is closed once off the fake main thread`() {
    runCancellationScenario(
      responseBody = "{}",
      request = { pollGlobalSearch("search", 0) },
    )
  }

  @Test
  fun `a close that throws on the IO thread is recorded once`() {
    AppLog.clear()

    runCancellationScenario(
      responseBody = statusResponseBody(),
      request = { status() },
      throwOnClose = true,
    )

    val line = AppLog.snapshot().single { it.message == "Discarded response close failed" }
    assertEquals("WARN", line.level)
    assertEquals("/api/status", line.context?.get("path"))
    assertTrue(line.context?.get("error")?.startsWith("IllegalStateException: ") == true)
  }

  @Test
  fun `something that is not the server is incompatible`() = runTest {
    server.enqueue(MockResponse().setBody("<html>hello</html>"))
    assertFailure(ApiFailure.Incompatible) { client(start()).status() }
  }

  @Test
  fun `wrong credentials are told apart`() = runTest {
    server.enqueue(
      MockResponse().setResponseCode(401)
        .setBody("""{"error":"Wrong username or password.","messageKey":"err.badCredentials"}""")
    )
    assertFailure(ApiFailure.BadCredentials) { client(start()).login("demo", "nope") }
  }

  @Test
  fun `login 401 second factor carries the challenge`() = runTest {
    server.enqueue(
      MockResponse().setResponseCode(401)
        .setBody("""{"error":"Second factor required.","messageKey":"err.secondFactorRequired","challenge":"tok"}"""),
    )
    try {
      client(start()).login("demo", "secret")
      fail("expected second factor")
    } catch (error: ApiError) {
      assertEquals(ApiFailure.SecondFactor, error.failure)
      assertEquals("tok", error.challenge)
    }
  }

  @Test
  fun `loginCode sends code for six digits and recoveryCode otherwise`() = runTest {
    val api = client(start())
    server.enqueue(MockResponse().setBody("""{"username":"demo","role":"admin"}"""))
    api.loginCode("tok", " 12 34 56 ", "Living room TV")
    val codeRequest = server.takeRequest()
    assertEquals("POST", codeRequest.method)
    assertEquals("/api/auth/login/code", codeRequest.path)
    assertEquals("""{"challenge":"tok","code":"123456","deviceName":"Living room TV"}""", codeRequest.body.readUtf8())

    server.enqueue(MockResponse().setBody("""{"username":"demo","role":"admin"}"""))
    api.loginCode("tok", " ABCD EFGH ")
    assertEquals("""{"challenge":"tok","recoveryCode":"ABCDEFGH"}""", server.takeRequest().body.readUtf8())
  }

  @Test
  fun `loginCode maps success a wrong code an expired challenge and throttling`() = runTest {
    val api = client(start())
    server.enqueue(
      MockResponse().setBody("""{"username":"demo","role":"admin","mustChangePassword":true,"twoFactorSetupRequired":true}"""),
    )
    val signedIn = api.loginCode("tok", "123456")
    assertEquals(LoginResult("demo", true, true), signedIn)

    server.enqueue(
      MockResponse().setResponseCode(401)
        .setBody("""{"error":"The code is wrong.","messageKey":"err.badCode"}"""),
    )
    assertFailure(ApiFailure.BadCode) { api.loginCode("tok", "000000") }

    server.enqueue(
      MockResponse().setResponseCode(401)
        .setBody("""{"error":"The sign-in took too long. Enter your password again.","messageKey":"err.challengeExpired"}"""),
    )
    assertFailure(ApiFailure.ChallengeExpired) { api.loginCode("tok", "000000") }

    server.enqueue(
      MockResponse().setResponseCode(429)
        .setBody("""{"error":"Too many failed attempts.","messageKey":"err.tooManyAttempts","vars":{"seconds":9}}"""),
    )
    try {
      api.loginCode("tok", "000000")
      fail("expected too many attempts")
    } catch (error: ApiError) {
      assertEquals(ApiFailure.TooMany, error.failure)
      assertEquals(9, error.seconds)
    }
  }

  @Test
  fun `login 200 carries twoFactorSetupRequired`() = runTest {
    server.enqueue(MockResponse().setBody("""{"username":"demo","role":"admin","twoFactorSetupRequired":true}"""))
    val result = client(start()).login("demo", "secret")
    assertEquals(true, result.twoFactorSetupRequired)
  }

  @Test
  fun `being throttled carries the seconds`() = runTest {
    server.enqueue(
      MockResponse().setResponseCode(429)
        .setBody("""{"error":"Too many failed attempts.","messageKey":"err.tooManyAttempts","vars":{"seconds":12}}""")
    )
    try {
      client(start()).login("demo", "nope")
      fail("expected too many attempts")
    } catch (error: ApiError) {
      assertEquals(ApiFailure.TooMany, error.failure)
      assertEquals(12, error.seconds)
    }
  }

  @Test
  fun `a server without an account asks for setup`() = runTest {
    server.enqueue(MockResponse().setBody("""{"setup":true}"""))
    assertEquals(MeResult.Setup, client(start()).me())
  }

  @Test
  fun `an older server or another channel never receives an update report`() = runTest {
    val api = client(start())
    val channel = "a".repeat(24)
    val payload = kotlinx.serialization.json.JsonObject(emptyMap())
    server.enqueue(MockResponse().setBody("""{"username":"demo"}"""))
    api.me()
    assertNull(api.updateChannel.value)
    assertEquals(TvUpdateReportResult.StaleChannel, api.reportTvUpdate(channel, payload))
    assertEquals(1, server.requestCount)
    assertEquals("1", server.takeRequest().getHeader("X-TV-Update"))
    server.enqueue(MockResponse().setBody("""{"username":"demo"}""").setHeader("X-TV-Update", channel))
    api.me()
    server.takeRequest()
    assertEquals(channel, api.updateChannel.value)
    assertEquals(TvUpdateReportResult.StaleChannel, api.reportTvUpdate("wrong", payload))
    assertEquals(2, server.requestCount)
    server.enqueue(MockResponse().setResponseCode(204))
    assertEquals(TvUpdateReportResult.Accepted, api.reportTvUpdate(channel, payload))
    val sent = server.takeRequest()
    assertEquals("PUT", sent.method)
    assertEquals("/api/auth/devices/current/tv-update", sent.path)
    assertEquals(channel, sent.getHeader("X-TV-Update"))
    assertEquals("""{"sequence":1}""", sent.body.readUtf8())
    server.enqueue(MockResponse().setResponseCode(400))
    assertEquals(TvUpdateReportResult.Rejected, api.reportTvUpdate(channel, payload))
    server.enqueue(MockResponse().setResponseCode(503))
    assertEquals(TvUpdateReportResult.Failed, api.reportTvUpdate(channel, payload))
  }

  @Test
  fun `a restarted server rejects the old channel and identification supplies a new one`() = runTest {
    val oldChannel = "a".repeat(24)
    val newChannel = "b".repeat(24)
    val payload = kotlinx.serialization.json.JsonObject(emptyMap())
    server.enqueue(MockResponse().setBody("""{"username":"demo"}""").setHeader("X-TV-Update", oldChannel))
    val api = client(start())
    api.me()
    server.takeRequest()
    server.enqueue(MockResponse().setResponseCode(409))

    assertEquals(TvUpdateReportResult.StaleChannel, api.reportTvUpdate(oldChannel, payload))
    assertEquals("PUT", server.takeRequest().method)

    server.enqueue(MockResponse().setBody("""{"username":"demo"}""").setHeader("X-TV-Update", newChannel))
    api.refreshUpdateChannel()
    val recovery = server.takeRequest()
    assertEquals("/api/auth/me", recovery.path)
    assertEquals("1", recovery.getHeader("X-TV-Update-Channel"))
    assertNull(recovery.getHeader("X-TV-Update-Command"))
    assertEquals(newChannel, api.updateChannel.value)
    server.enqueue(MockResponse().setResponseCode(204))
    assertEquals(TvUpdateReportResult.Accepted, api.reportTvUpdate(newChannel, payload))
  }

  @Test
  fun `overlapping identifications keep the latest reporting channel`() = runBlocking(Dispatchers.IO) {
    val first = "a".repeat(24)
    val second = "b".repeat(24)
    server.enqueue(
      MockResponse().setBody("""{"username":"demo"}""").setHeader("X-TV-Update", first)
        .setHeadersDelay(200, TimeUnit.MILLISECONDS),
    )
    server.enqueue(MockResponse().setBody("""{"username":"demo"}""").setHeader("X-TV-Update", second))
    val api = client(start())

    val one = async { api.me() }
    assertTrue(server.takeRequest(2, TimeUnit.SECONDS) != null)
    val two = async { api.me() }
    one.await()
    two.await()

    assertEquals(second, api.updateChannel.value)
  }

  @Test
  fun `a report cannot overtake identification and use the replaced channel`() = runBlocking(Dispatchers.IO) {
    val first = "a".repeat(24)
    val second = "b".repeat(24)
    val payload = kotlinx.serialization.json.JsonObject(emptyMap())
    server.enqueue(MockResponse().setBody("""{"username":"demo"}""").setHeader("X-TV-Update", first))
    server.enqueue(
      MockResponse().setBody("""{"username":"demo"}""").setHeader("X-TV-Update", second)
        .setHeadersDelay(200, TimeUnit.MILLISECONDS),
    )
    val api = client(start())

    api.me()
    server.takeRequest()
    val identification = async { api.me() }
    assertTrue(server.takeRequest(2, TimeUnit.SECONDS) != null)
    val staleReport = async { api.reportTvUpdate(first, payload) }
    identification.await()
    staleReport.await()

    assertEquals(2, server.requestCount)
    assertEquals(second, api.updateChannel.value)
  }

  @Test
  fun `a TV advertises update commands and consumes a delivered request once`() = runTest {
    val id = "a".repeat(24)
    server.enqueue(
      MockResponse().setBody(
        """{"username":"demo","tvUpdateRequest":{"id":"$id","expiresAt":1}}""",
      ).setHeader("X-TV-Update", "b".repeat(24)),
    )
    val api = client(start())

    api.me()

    val request = server.takeRequest()
    assertEquals("1", request.getHeader("X-TV-Update-Command"))
    assertEquals(id, api.updateRequest.value?.id)
    api.consumeUpdateRequest(id)
    assertNull(api.updateRequest.value)
  }

  @Test
  fun `a command repeated after a lost response is emitted again only by a restarted client`() = runTest {
    val id = "c".repeat(24)
    val body = """{"username":"demo","tvUpdateRequest":{"id":"$id","expiresAt":1}}"""
    server.enqueue(MockResponse().setBody(body))
    val address = start()
    val api = client(address)
    api.me()
    assertEquals(id, api.updateRequest.value?.id)
    api.consumeUpdateRequest(id)

    server.enqueue(MockResponse().setBody(body))
    api.me()
    assertNull("the same in-memory request is not started twice", api.updateRequest.value)

    server.enqueue(MockResponse().setBody(body))
    val restarted = client(address)
    restarted.me()
    assertEquals(id, restarted.updateRequest.value?.id)
  }

  @Test
  fun `me tells the server what this television calls itself, empty once cleared, nothing from a staged client`() = runTest {
    server.enqueue(MockResponse().setBody("""{"username":"demo"}"""))
    val address = start()
    ApiClient(address, CookieStore(address.origin, Memory()), deviceName = { "Televize v obýváku" }).me()
    assertEquals("Televize%20v%20ob%C3%BDv%C3%A1ku", server.takeRequest().getHeader("X-Device-Name"))

    server.enqueue(MockResponse().setBody("""{"username":"demo"}"""))
    ApiClient(address, CookieStore(address.origin, Memory()), deviceName = { "  " }).me()
    assertEquals("", server.takeRequest().getHeader("X-Device-Name"))

    server.enqueue(MockResponse().setBody("""{"username":"demo"}"""))
    client(address).me()
    assertEquals(null, server.takeRequest().getHeader("X-Device-Name"))
  }

  @Test
  fun `me carries canSwitch`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"username":"demo","language":"cs","canSwitch":true,"deviceCredential":false}""",
      ),
    )
    val me = client(start()).me() as MeResult.SignedIn
    assertEquals("demo", me.username)
    assertEquals(true, me.canSwitch)
    assertEquals(false, me.deviceCredential)
  }

  @Test
  fun `me carries the child policy and catalogue only with the child flag`() = runTest {
    server.enqueue(MockResponse().setBody("""{"username":"kid","child":true,"catalogue":true}"""))
    val me = client(start()).me() as MeResult.SignedIn
    assertEquals(true, me.child)
    assertEquals(true, me.catalogue)

    server.enqueue(MockResponse().setBody("""{"username":"adult","catalogue":true}"""))
    val adult = client(start()).me() as MeResult.SignedIn
    assertEquals(false, adult.child)
    assertEquals(false, adult.catalogue)
  }

  @Test
  fun `me with twoFactorSetupRequired throws TwoFactorSetup`() = runTest {
    server.enqueue(MockResponse().setBody("""{"username":"demo","twoFactorSetupRequired":true}"""))
    assertFailure(ApiFailure.TwoFactorSetup) { client(start()).me() }
  }

  @Test
  fun `me and profiles decode preset and custom avatars`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"username":"demo","avatar":{"kind":"preset","id":"fox"}}""",
      ),
    )
    val me = client(start()).me() as MeResult.SignedIn
    assertEquals(AvatarDto(kind = "preset", id = "fox"), me.avatar)

    server.enqueue(
      MockResponse().setBody(
        """{"profiles":[{"id":"usr_1","username":"Jana","unlock":"none","expired":true,"avatar":{"kind":"custom","url":"/api/avatar/usr_1?v=1"}}],"canAdd":true,"canSignOut":false,"canRemove":true}""",
      ),
    )
    val profiles = client(start()).profiles()
    val profile = profiles.profiles.single()
    assertEquals(AvatarDto(kind = "custom", url = "/api/avatar/usr_1?v=1"), profile.avatar)
    assertEquals(true, profile.expired)
    assertEquals(true, profiles.canAdd)
    assertEquals(false, profiles.canSignOut)
    assertEquals(true, profiles.canRemove)
  }

  @Test
  fun `avatar presets and writes use the account routes`() = runTest {
    val api = client(start())
    server.enqueue(MockResponse().setBody("""{"presets":["cat-face","fox"]}"""))
    assertEquals(listOf("cat-face", "fox"), api.avatarPresets())
    assertEquals("/api/avatar/presets", server.takeRequest().path)

    server.enqueue(MockResponse().setBody("""{"avatar":{"kind":"preset","id":"fox"}}"""))
    assertEquals(AvatarDto(kind = "preset", id = "fox"), api.setAvatar("fox"))
    val preset = server.takeRequest()
    assertEquals("PATCH", preset.method)
    assertEquals("/api/auth/avatar", preset.path)
    assertEquals("""{"preset":"fox"}""", preset.body.readUtf8())

    server.enqueue(MockResponse().setBody("""{"avatar":null}"""))
    assertNull(api.setAvatar(null))
    assertEquals("""{"preset":null}""", server.takeRequest().body.readUtf8())
  }

  @Test
  fun `a switch whose answer broke off after the headers still counts`() = runTest {
    val api = client(start())
    server.enqueue(
      MockResponse().setBody("""{"username":"jana","language":"cs"}""" + " ".repeat(200_000))
        .setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
    )
    assertTrue(api.switchProfile("usr_jana") is SwitchOutcome.Switched)
  }

  @Test
  fun `switchProfile maps 200 401 403 404 and 429`() = runTest {
    val api = client(start())

    server.enqueue(MockResponse().setBody("""{"username":"jana","language":"cs"}"""))
    val switched = api.switchProfile("usr_jana")
    assertEquals(SwitchOutcome.Switched("jana", "cs"), switched)
    val noneBody = server.takeRequest().body.readUtf8()
    assertTrue(noneBody, noneBody.contains("\"id\":\"usr_jana\""))
    assertTrue(noneBody, !noneBody.contains("pin"))
    assertTrue(noneBody, !noneBody.contains("password"))

    server.enqueue(
      MockResponse().setResponseCode(401)
        .setBody("""{"error":"Wrong PIN.","messageKey":"err.badPin"}"""),
    )
    assertEquals(SwitchOutcome.WrongPin, api.switchProfile("usr_jana", pin = "0000"))
    val pinBody = server.takeRequest().body.readUtf8()
    assertTrue(pinBody, pinBody.contains("\"pin\":\"0000\""))
    assertTrue(pinBody, !pinBody.contains("password"))

    server.enqueue(
      MockResponse().setResponseCode(401)
        .setBody("""{"error":"Wrong username or password.","messageKey":"err.badCredentials"}"""),
    )
    assertEquals(SwitchOutcome.WrongPassword, api.switchProfile("usr_jana", password = "secret"))

    server.enqueue(
      MockResponse().setResponseCode(403)
        .setBody("""{"error":"Too many wrong PINs.","messageKey":"err.pinLocked"}"""),
    )
    assertEquals(SwitchOutcome.PinLocked, api.switchProfile("usr_jana", pin = "1111"))

    server.enqueue(
      MockResponse().setResponseCode(404)
        .setBody("""{"error":"That profile is not available.","messageKey":"err.profileUnavailable"}"""),
    )
    assertEquals(SwitchOutcome.Unavailable, api.switchProfile("usr_missing"))

    server.enqueue(
      MockResponse().setResponseCode(429)
        .setBody("""{"error":"Too many failed attempts.","messageKey":"err.tooManyAttempts","vars":{"seconds":30}}"""),
    )
    assertEquals(SwitchOutcome.Wait(30), api.switchProfile("usr_jana", pin = "1234"))
  }

  @Test
  fun `profile removal logout and device credential use the new routes`() = runTest {
    val api = client(start())

    server.enqueue(MockResponse().setResponseCode(204))
    assertEquals(ForgetOutcome.Forgotten, api.forgetProfile("usr_1", pin = "2468"))
    val forget = server.takeRequest()
    assertEquals("/api/profiles/forget", forget.path)
    assertEquals("""{"id":"usr_1","pin":"2468"}""", forget.body.readUtf8())

    server.enqueue(MockResponse().setBody("""{"remaining":2}"""))
    assertEquals(2, api.logout())
    val logout = server.takeRequest()
    assertEquals("/api/auth/logout", logout.path)
    assertEquals("{}", logout.body.readUtf8())

    server.enqueue(MockResponse().setBody("{}"))
    assertNull(api.logout())
    assertEquals("/api/auth/logout", server.takeRequest().path)

    server.enqueue(MockResponse().setResponseCode(204))
    assertEquals(0, api.logout(device = true))
    assertEquals("""{"device":true}""", server.takeRequest().body.readUtf8())

    server.enqueue(MockResponse().setResponseCode(204))
    api.deviceCredential()
    val device = server.takeRequest()
    assertEquals("/api/auth/device", device.path)
    assertEquals("POST", device.method)
  }

  @Test
  fun `switchProfile 403 second factor is told apart from other refusals`() = runTest {
    val api = client(start())

    server.enqueue(
      MockResponse().setResponseCode(403)
        .setBody("""{"error":"Second factor required.","messageKey":"err.secondFactorRequired"}"""),
    )
    assertEquals(SwitchOutcome.SecondFactor, api.switchProfile("usr_jana", password = "secret"))

    server.enqueue(
      MockResponse().setResponseCode(403)
        .setBody("""{"error":"Not allowed.","messageKey":"err.restricted"}"""),
    )
    assertEquals(SwitchOutcome.Failed(ApiFailure.Forbidden), api.switchProfile("usr_jana", password = "secret"))
  }

  @Test
  fun `sign-in asks to be remembered`() = runTest {
    server.enqueue(MockResponse().setBody("""{"username":"demo","role":"admin","mustChangePassword":false}"""))
    client(start()).login("demo", "secret", "Living room TV")
    val request = server.takeRequest()
    val body = request.body.readUtf8()
    assertTrue(body, body.contains("\"remember\":true"))
    assertTrue(body, body.contains("\"username\":\"demo\""))
    assertTrue(body, body.contains("\"deviceName\":\"Living room TV\""))
  }

  @Test
  fun `the session cookie travels to the next request`() = runTest {
    val address = start()
    val cookies = CookieStore(address.origin, Memory())
    server.enqueue(
      MockResponse()
        .setHeader("set-cookie", "stremio_offline_session=abc; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000")
        .setBody("""{"username":"demo","role":"admin"}""")
    )
    client(address, cookies).login("demo", "secret")
    server.takeRequest()
    server.enqueue(MockResponse().setBody("""{"username":"demo","role":"admin"}"""))
    client(address, cookies).me()
    assertEquals("stremio_offline_session=abc", server.takeRequest().getHeader("Cookie"))
  }

  @Test
  fun `an https server refuses to redirect to http`() {
    val tls = tls()
    server.useHttps(tls.socketFactory, false)
    server.start()
    server.enqueue(
      MockResponse().setResponseCode(302).setHeader("Location", "http://localhost:${server.port}/api/status")
    )
    val address = ServerAddress.parse("https://localhost:${server.port}")!!
    val client = OkHttpClient.Builder().sslSocketFactory(tls.socketFactory, tls.trustManager).build()
    val api = ApiClient(address, CookieStore(address.origin, Memory()), client)
    runTest { assertFailure(ApiFailure.Unreachable) { api.status() } }
  }

  @Test
  fun `browse without a path asks for the first page`() = runTest {
    server.enqueue(MockResponse().setBody("""{"path":"","items":[],"total":0,"pending":false}"""))
    client(start()).browse(null)

    assertEquals("/api/library/browse?limit=60&skip=0", server.takeRequest().path)
  }

  @Test
  fun `browse encodes the path`() = runTest {
    server.enqueue(MockResponse().setBody("""{"path":"A B/C","items":[],"total":0,"pending":false}"""))
    client(start()).browse("A B/C")

    assertEquals("/api/library/browse?limit=60&skip=0&path=A%20B%2FC", server.takeRequest().path)
  }

  @Test
  fun `shuffle start next and delete use the client-neutral routes`() = runTest {
    val api = client(start())
    server.enqueue(
      MockResponse().setBody(
        """{"id":"run1","item":{"path":"Films/One.mkv","title":"One"},"total":2,"hasNext":true,"hasPrevious":false,"upcoming":{"title":"Two"}}""",
      ),
    )
    val started = api.startShuffle("Films")
    val startRequest = server.takeRequest()
    assertEquals("/api/shuffle", startRequest.path)
    assertEquals("POST", startRequest.method)
    assertTrue(startRequest.body.readUtf8().contains("\"path\":\"Films\""))
    assertEquals("One", started.item.title)
    assertEquals("Two", started.upcoming?.title)

    server.enqueue(
      MockResponse().setBody(
        """{"item":{"path":"Films/Two.mkv","title":"Two"},"hasNext":false,"hasPrevious":true}""",
      ),
    )
    assertEquals("Films/Two.mkv", api.shuffleNext("run1").item?.path)
    assertEquals("/api/shuffle/run1/next", server.takeRequest().path)

    server.enqueue(MockResponse().setResponseCode(204))
    api.deleteShuffle("run1")
    val delete = server.takeRequest()
    assertEquals("/api/shuffle/run1", delete.path)
    assertEquals("DELETE", delete.method)
  }

  @Test
  fun `remote shuffle names its library and optional folder`() = runTest {
    val api = client(start())
    val answer = """{"id":"run1","item":{"remote":{"libraryId":"rlibA","itemId":"m1"},"title":"One"},"total":1,"hasNext":false,"hasPrevious":false}"""
    server.enqueue(MockResponse().setBody(answer))
    assertEquals("m1", api.startRemoteShuffle("rlibA").item.remote?.itemId)
    val root = server.takeRequest().body.readUtf8()
    assertTrue(root, root.contains("\"libraryId\":\"rlibA\""))
    assertTrue(root, !root.contains("parentId"))

    server.enqueue(MockResponse().setBody(answer))
    api.startRemoteShuffle("rlibA", "folder1")
    val folder = server.takeRequest().body.readUtf8()
    assertTrue(folder, folder.contains("\"parentId\":\"folder1\""))
  }

  @Test
  fun `favourite posts the path and the wanted state`() = runTest {
    server.enqueue(MockResponse().setBody("""{"path":"lib_1/Films/It.mkv","favorite":true}"""))
    val result = client(start()).setFavorite("lib_1/Films/It.mkv", true)

    val request = server.takeRequest()
    assertEquals("/api/library/favorite", request.path)
    assertEquals("POST", request.method)
    val body = request.body.readUtf8()
    assertTrue(body, body.contains("\"path\":\"lib_1/Films/It.mkv\""))
    assertTrue(body, body.contains("\"favorite\":true"))
    assertEquals(true, result.favorite)
  }

  @Test
  fun `favorites asks the merged route with the filter and reads both kinds`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"items":[{"kind":"library","path":"lib_1/It.mkv","label":"It","itemKind":"file"},""" +
          """{"kind":"catalog","type":"series","id":"tt2","name":"Show"}],"total":2,"pending":false}"""
      )
    )
    val result = client(start()).favorites(FavoriteFilter.Movies, limit = 30, skip = 60)

    assertEquals("/api/favorites?filter=movies&limit=30&skip=60", server.takeRequest().path)
    assertEquals(2, result.total)
    assertEquals(2, result.items.size)
    assertEquals("library:lib_1/It.mkv", result.items[0].key)
    assertEquals("catalog:series:tt2", result.items[1].key)
  }

  @Test
  fun `continue watching keeps the partial marker from the server`() = runTest {
    server.enqueue(
      MockResponse().setBody("""{"items":[],"total":0,"pending":false,"partial":true}"""),
    )
    val result = client(start()).resume(ResumeFilter.All, limit = 60, skip = 0)

    assertEquals("/api/resume?filter=all&limit=60&skip=0", server.takeRequest().path)
    assertTrue(result.partial)
  }

  @Test
  fun `a relative url resolves under the configured prefix`() {
    val address = ServerAddress.parse("http://nas:8090/stremio")!!
    val api = ApiClient(address, CookieStore(address.origin, Memory()))
    assertEquals("http://nas:8090/stremio/api/media/x", api.url("/api/media/x"))
  }

  @Test
  fun `every settings patch body carries exactly the one personal field`() = runTest {
    val api = client(start())
    val fields = listOf(
      "uiLanguage" to "cs",
      "audioLanguage" to "de",
      "subtitleLanguage" to "fr",
      "startView" to "library",
    )
    for ((field, value) in fields) {
      server.enqueue(MockResponse().setBody("{}"))
      api.updateSettings(field, value)
      val request = server.takeRequest()
      assertEquals("/api/settings", request.path)
      assertEquals("PATCH", request.method)
      assertEquals("""{"$field":"$value"}""", request.body.readUtf8())
    }
  }

  @Test
  fun `the settings patch takes the server's authoritative answer`() = runTest {
    server.enqueue(MockResponse().setBody("""{"uiLanguage":"cs","audioLanguage":"en","subtitleLanguage":"en","startView":"home"}"""))
    val answer = client(start()).updateSettings("uiLanguage", "cs")

    assertEquals("cs", answer.uiLanguage)
    assertEquals("home", answer.startView)
  }

  @Test
  fun `a settings flag stays a JSON boolean`() = runTest {
    server.enqueue(MockResponse().setBody("""{"skipSegmentsAuto":true}"""))
    val answer = client(start()).updateSettingFlag("skipSegmentsAuto", true)

    val request = server.takeRequest()
    assertEquals("PATCH", request.method)
    assertEquals("""{"skipSegmentsAuto":true}""", request.body.readUtf8())
    assertTrue(answer.skipSegmentsAuto)
  }

  @Test
  fun `settings decode hideSpoilers`() = runTest {
    val api = client(start())
    server.enqueue(MockResponse().setBody("""{"hideSpoilers":true}"""))
    val answer = api.settings()

    assertEquals("/api/settings", server.takeRequest().path)
    assertTrue(answer.hideSpoilers)

    server.enqueue(MockResponse().setBody("{}"))
    assertFalse(api.settings().hideSpoilers)
  }

  @Test
  fun `intro segments carry the episode query and decode the answer`() = runTest {
    server.enqueue(MockResponse().setBody("""{"intro":{"start":5,"end":60},"outro":{"start":500,"end":600}}"""))
    val segments = client(start()).introSegments("tt0903747", 1, 2)

    assertEquals("/api/intro-segments?imdb=tt0903747&season=1&episode=2", server.takeRequest().path)
    assertEquals(5.0, segments.intro?.start)
    assertEquals(600.0, segments.outro?.end)
  }

  @Test
  fun `languages reads the codes the server offers`() = runTest {
    server.enqueue(MockResponse().setBody("""[{"code":"cs","name":"Čeština"},{"code":"en","name":"Angličtina"}]"""))
    val languages = client(start()).languages()

    assertEquals("/api/languages", server.takeRequest().path)
    assertEquals(listOf("cs", "en"), languages.map { it.code })
  }

  @Test
  fun `a profile bulk selection carries only the profile id and revision`() = runTest {
    server.enqueue(MockResponse().setBody("""{"added":1,"skipped":0}"""))

    client(start()).downloadBulk(
      title = "Show",
      type = "series",
      episodes = listOf(BulkEpisodeDto("e1", 1, 1)),
      selection = DownloadSelectionDto(profile = DownloadProfileRefDto("travel", 1)),
      media = BulkMediaDto(id = "tt1", metaType = "series"),
    )

    val request = server.takeRequest()
    assertEquals("/api/downloads/bulk", request.path)
    val body = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
    assertEquals("""{"profile":{"profileId":"travel","revision":1}}""", body.getValue("selection").toString())
  }

  @Test
  fun `source profiles carry the template and ignore fields this client does not use`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"profiles":[{"id":"travel","name":"Small files","revision":1,""" +
          """"operations":["play","downloadToLibrary"],"template":"rules",""" +
          """"policy":{"schemaVersion":1,"scope":{"mode":"allAvailable"},""" +
          """"constraints":{"sourceKinds":["http"],"audio":{"mode":"strict","preferred":{"preference":"audio"},"extra":true},""" +
          """"subtitles":{"mode":"off"},"heightPixels":{"min":480,"max":720},"bytes":{"max":4000000000},""" +
          """"excludeReleaseKinds":["cam"]},"criteria":[],"nextEpisode":"profile",""" +
          """"existingLocalCopy":"meetsRequirements","futurePolicy":1},"future":{"nested":true}}],"next":null}""",
      ),
    )

    val profiles = client(start()).sourceProfiles()

    assertEquals("/api/source-profiles", server.takeRequest().path)
    assertEquals(1, profiles.size)
    assertEquals("travel", profiles.single().id)
    assertEquals("Small files", profiles.single().name)
    assertEquals(1, profiles.single().revision)
    assertEquals("rules", profiles.single().template)
    assertEquals(listOf("play", "downloadToLibrary"), profiles.single().operations)
    assertEquals("strict", profiles.single().policy?.constraints?.audio?.mode)
    assertEquals(480L, profiles.single().policy?.constraints?.heightPixels?.min)
    assertEquals(720L, profiles.single().policy?.constraints?.heightPixels?.max)
    assertEquals(4_000_000_000L, profiles.single().policy?.constraints?.bytes?.max)
  }

  @Test
  fun `a series nobody follows answers null rather than failing`() = runTest {
    val api = client(start())
    server.enqueue(MockResponse().setBody("""{"follow":null}"""))
    assertEquals(null, api.followByMeta("series", "tt1"))
    assertEquals("/api/follows/by-meta/series/tt1", server.takeRequest().path)

    server.enqueue(MockResponse().setBody("""{"follow":{"id":"f1","type":"series","metaId":"tt1","name":"Show","enabled":true,"future":1}}"""))
    assertEquals("f1", api.followByMeta("series", "tt1")?.id)
  }

  @Test
  fun `progress carries the poster and addon only when the player knew them`() = runTest {
    val api = client(start())
    server.enqueue(MockResponse().setResponseCode(204))
    api.saveProgress("movie:tt1", 42.0, 1_000.0, "It", null, poster = "poster.jpg", addonKey = "com.linvo.cinemeta")
    val catalogue = server.takeRequest().body.readUtf8()
    assertTrue(catalogue, catalogue.contains("\"poster\":\"poster.jpg\""))
    assertTrue(catalogue, catalogue.contains("\"addonKey\":\"com.linvo.cinemeta\""))
    assertTrue(catalogue, !catalogue.contains("null"))

    server.enqueue(MockResponse().setResponseCode(204))
    api.saveProgress("file:Films/It.mkv", 42.0, 1_000.0, "It", "Films/It.mkv")
    val library = server.takeRequest().body.readUtf8()
    assertTrue(library, !library.contains("poster"))
    assertTrue(library, !library.contains("addonKey"))

    server.enqueue(MockResponse().setResponseCode(204))
    api.saveProgress("file:Films/It.mkv", 42.0, 1_000.0, "It", "Films/It.mkv", shuffle = true)
    assertTrue(server.takeRequest().body.readUtf8().contains("\"shuffle\":true"))
  }

  @Test
  fun `a title-owned save names the version that wrote the row`() = runTest {
    val api = client(start())
    val context = RemoteItemContext(libraryId = "rlibA", itemId = "iA", mediaSourceId = "ms1", progressKey = "remote:rlibA:iA")

    server.enqueue(MockResponse().setResponseCode(204))
    api.saveProgress("movie:tt1", 42.0, 1_000.0, "It", null, remote = context)
    val named = server.takeRequest().body.readUtf8()
    assertTrue(named, named.contains("\"remote\":{\"libraryId\":\"rlibA\",\"itemId\":\"iA\",\"mediaSourceId\":\"ms1\"}"))

    // A play with nothing to name, and one whose version names no media source, send no writer at
    // all: the body drops what it does not have.
    server.enqueue(MockResponse().setResponseCode(204))
    api.saveProgress("file:Films/It.mkv", 42.0, 1_000.0, "It", "Films/It.mkv")
    val plain = server.takeRequest().body.readUtf8()
    assertTrue(plain, !plain.contains("remote"))

    server.enqueue(MockResponse().setResponseCode(204))
    api.saveProgress("movie:tt1", 42.0, 1_000.0, "It", null, remote = context.copy(mediaSourceId = null))
    val unnamed = server.takeRequest().body.readUtf8()
    assertTrue(unnamed, !unnamed.contains("remote"))
  }

  @Test
  fun `a refused seek keeps the stream and says so`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"id":"p1","mode":"remux","url":"old.m3u8","offset":0,"duration":1000,"playlist":true,"seekRestored":true}""",
      ),
    )
    val descriptor = client(start()).seekPlayback("p1", 900.0)

    assertTrue(descriptor.seekRestored)
    assertEquals("old.m3u8", descriptor.url)
  }

  @Test
  fun `an audio track change posts the audio index and the position`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client(start()).trackPlayback("p1", TrackChange.Audio(2, 120.0))

    val request = server.takeRequest()
    assertEquals("/api/playback/p1/track", request.path)
    assertEquals("""{"audio":2,"time":120.0}""", request.body.readUtf8())
  }

  @Test
  fun `the understood sound call posts the sound and the answer`() = runTest {
    server.enqueue(MockResponse().setBody("""{"understood":true}"""))

    client(start()).understoodSound("p1", 2, understood = true)

    val request = server.takeRequest()
    assertEquals("POST", request.method)
    assertEquals("/api/playback/p1/understood", request.path)
    assertEquals("""{"audioTrack":2,"understood":true}""", request.body.readUtf8())
  }

  @Test
  fun `a subtitle change carries the null the server reads as Off`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client(start()).trackPlayback("p1", TrackChange.Subtitle(null, 60.0))

    assertEquals("""{"subtitle":null,"time":60.0}""", server.takeRequest().body.readUtf8())
  }

  @Test
  fun `an audio change that also turns the subtitle off sends the explicit null`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client(start()).trackPlayback("p1", TrackChange.Audio(1, 5.0, subtitleOff = true))

    assertEquals("""{"audio":1,"subtitle":null,"time":5.0}""", server.takeRequest().body.readUtf8())
  }

  @Test
  fun `a subtitle index reaches the server when the client does not render it`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client(start()).trackPlayback("p1", TrackChange.Subtitle(1, 60.0))

    assertEquals("""{"subtitle":1,"time":60.0}""", server.takeRequest().body.readUtf8())
  }

  @Test
  fun `a chosen quality posts the height and the position`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client(start()).trackPlayback("p1", TrackChange.Quality(720, 120.0))

    val request = server.takeRequest()
    assertEquals("/api/playback/p1/track", request.path)
    assertEquals("""{"quality":720,"time":120.0}""", request.body.readUtf8())
  }

  @Test
  fun `a conversion that takes over from direct play is told the tracks playing`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    val client = client(start())
    client.trackPlayback("p1", TrackChange.Quality(720, 120.0, PlayingTracks(1, null)))
    client.escalatePlayback("p1", 120.0, PlayingTracks(1, 2), copy = false)
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client.escalatePlayback("p1", 120.0, null, copy = true)

    assertEquals("""{"quality":720,"time":120.0,"audio":1,"subtitle":null}""", server.takeRequest().body.readUtf8())
    assertEquals("""{"time":120.0,"audio":1,"subtitle":2}""", server.takeRequest().body.readUtf8())
    assertEquals("""{"time":120.0,"stalled":true}""", server.takeRequest().body.readUtf8())
  }

  @Test
  fun `going back to the original posts the explicit null quality`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client(start()).trackPlayback("p1", TrackChange.Quality(null, 60.0))

    assertEquals("""{"quality":null,"time":60.0}""", server.takeRequest().body.readUtf8())
  }

  @Test
  fun `browser capabilities leave the native lists out of the start body`() = runTest {
    val address = start()
    val api = client(address)
    val tv = ClientCapabilitiesDto(h264 = true, containers = listOf("mp4", "mkv"), audioDecode = listOf("ac3"))
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    api.startPlayback("src", tv, 0.0)
    val asTv = server.takeRequest().body.readUtf8()
    assertTrue(asTv, asTv.contains(""""containers":["mp4","mkv"]"""))

    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    api.startPlayback("src", cz.stremiooffline.tv.playback.browserCapabilities(tv), 0.0)
    val asBrowser = server.takeRequest().body.readUtf8()
    assertTrue(asBrowser, asBrowser.contains(""""h264":true"""))
    assertTrue(asBrowser, !asBrowser.contains("containers"))
    assertTrue(asBrowser, !asBrowser.contains("audioDecode"))
  }

  @Test
  fun `starting a session registers every addon subtitle id`() = runTest {
    server.enqueue(MockResponse().setBody("""{"id":"p1","url":"/x","subtitleIds":{"a":"b"}}"""))
    val descriptor = client(start()).startPlayback("src", ClientCapabilitiesDto(), 0.0, listOf("one", "two"))

    val body = server.takeRequest().body.readUtf8()
    assertTrue(body, body.contains(""""subtitleIds":["one","two"]"""))
    assertEquals(mapOf("a" to "b"), descriptor.subtitleIds)
  }

  @Test
  fun `a start names the languages only when the viewer chose them`() = runTest {
    val api = client(start())

    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    api.startPlayback("src", ClientCapabilitiesDto(), 0.0)
    val first = server.takeRequest().body.readUtf8()
    assertTrue(first, !first.contains("audioLanguage"))
    assertTrue(first, !first.contains("subtitleLanguage"))
    assertTrue(first, !first.contains("addonSubtitleLanguages"))

    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    api.startPlayback(
      "src",
      ClientCapabilitiesDto(),
      0.0,
      audioLanguage = "cs",
      subtitleLanguage = "cs",
    )
    val chosen = server.takeRequest().body.readUtf8()
    assertTrue(chosen, chosen.contains(""""audioLanguage":"cs""""))
    assertTrue(chosen, chosen.contains(""""subtitleLanguage":"cs""""))
  }

  @Test
  fun `a start names whether an embedded subtitle is forced only when it is known`() = runTest {
    val api = client(start())

    for (forced in listOf(false, true)) {
      server.enqueue(MockResponse().setBody(DESCRIPTOR))
      api.startPlayback(
        "src",
        ClientCapabilitiesDto(),
        0.0,
        audioLanguage = "cs",
        subtitleLanguage = "cs",
        subtitleForced = forced,
      )
      val body = server.takeRequest().body.readUtf8()
      assertTrue(body, body.contains(""""subtitleForced":$forced"""))
    }

    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    api.startPlayback(
      "src",
      ClientCapabilitiesDto(),
      0.0,
      audioLanguage = "cs",
      subtitleLanguage = "cs",
    )
    val body = server.takeRequest().body.readUtf8()
    assertTrue(body, !body.contains("subtitleForced"))
  }

  @Test
  fun `a start sends the languages of its addon subtitle offers`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client(start()).startPlayback(
      "src",
      ClientCapabilitiesDto(),
      0.0,
      addonSubtitleLanguages = listOf("cs", "de"),
    )

    val body = server.takeRequest().body.readUtf8()
    assertTrue(body, body.contains(""""addonSubtitleLanguages":["cs","de"]"""))
  }

  @Test
  fun `a start with subtitles off asks for none with an explicit null`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR))
    client(start()).startPlayback("src", ClientCapabilitiesDto(), 0.0, subtitleOff = true)

    val body = server.takeRequest().body.readUtf8()
    // A null the server reads as "no embedded subtitle"; an absent field would let the account's
    // own subtitle language put one back.
    assertTrue(body, body.contains(""""subtitleLanguage":null"""))
  }

  @Test
  fun `a start waits past the default timeout for a slow conversion`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR).setBodyDelay(12, TimeUnit.SECONDS))

    assertEquals("p1", client(start()).startPlayback("src", ClientCapabilitiesDto(), 0.0).id)
  }

  @Test
  fun `a track change waits past the default timeout for a slow conversion`() = runTest {
    server.enqueue(MockResponse().setBody(DESCRIPTOR).setBodyDelay(12, TimeUnit.SECONDS))

    assertEquals("p1", client(start()).trackPlayback("p1", TrackChange.Audio(1, 30.0)).id)
  }

  @Test
  fun `the addon subtitle list is asked for the video`() = runTest {
    server.enqueue(MockResponse().setBody("""[{"subtitleId":"sid","lang":"cs","addonName":"OpenSubtitles"}]"""))
    val list = client(start()).subtitles("series", "tt1:1:2")

    assertEquals("/api/subtitles/series/tt1%3A1%3A2", server.takeRequest().path)
    assertEquals("sid", list.single().subtitleId)
    assertEquals("OpenSubtitles", list.single().addonName)
  }

  @Test
  fun `the addon subtitle text is fetched with the offset and the delay`() = runTest {
    server.enqueue(MockResponse().setBody("WEBVTT\n\n"))
    val text = client(start()).subtitleText("sid", 120.0, 0.25, "cs")

    assertEquals("/api/subtitle/sid?offset=120.000&delay=0.25&lang=cs", server.takeRequest().path)
    assertTrue(text!!.startsWith("WEBVTT"))
  }

  @Test
  fun `the addon subtitle text carries automatic sync and stretch`() = runTest {
    server.enqueue(MockResponse().setBody("WEBVTT\n\n"))
    client(start()).subtitleText("sid", 120.0, 0.25, "cs", sync = -1.236, stretch = 1.0123456)

    assertEquals(
      "/api/subtitle/sid?offset=120.000&delay=0.25&lang=cs&sync=-1.24&stretch=1.012346",
      server.takeRequest().path,
    )
  }

  @Test
  fun `automatic subtitle sync posts the session's choices and reads a shifted answer`() = runTest {
    server.enqueue(MockResponse().setBody("""{"outcome":"shifted","shift":1.24,"stretch":1.012346}"""))

    val answer = client(start()).subtitleSync("p1", "sid", "cs", 1, "cs OpenSubtitles")
    val request = server.takeRequest()

    assertEquals("/api/playback/p1/subtitle-sync", request.path)
    assertEquals("POST", request.method)
    assertEquals(
      """{"subtitleId":"sid","lang":"cs","audioTrack":1,"label":"cs OpenSubtitles"}""",
      request.body.readUtf8(),
    )
    assertEquals("shifted", answer.outcome)
    assertEquals(1.24, answer.shift, 0.0001)
    assertEquals(1.012346, answer.stretch, 0.000001)
  }

  @Test
  fun `automatic subtitle sync drops nullable fields and a 409 throws`() = runTest {
    server.enqueue(MockResponse().setBody("""{"outcome":"unsure"}"""))
    val answer = client(start()).subtitleSync("p1", "sid", null, 0, null)
    assertEquals("""{"subtitleId":"sid","audioTrack":0}""", server.takeRequest().body.readUtf8())
    assertEquals("unsure", answer.outcome)
    assertEquals(0.0, answer.shift, 0.0)
    assertEquals(1.0, answer.stretch, 0.0)

    server.enqueue(MockResponse().setResponseCode(409).setBody("""{"error":"busy"}"""))
    try {
      client(start()).subtitleSync("p1", "sid", "cs", 0, "cs")
      fail("expected 409")
    } catch (error: ApiError) {
      assertEquals(409, error.status)
    }
  }

  @Test
  fun `the sidecar is polled with the picture position and the delay`() = runTest {
    server.enqueue(
      MockResponse().setHeader("x-sidecar-complete", "0").setHeader("x-sidecar-coverage", "600").setBody("WEBVTT\n\n")
    )
    val fetch = client(start()).sidecar("/api/playback/p1/sidecar.vtt?revision=1&offset=10.000", 12.5, 0.25)

    assertEquals(
      "/api/playback/p1/sidecar.vtt?revision=1&offset=10.000&position=12.500&delay=0.25",
      server.takeRequest().path,
    )
    assertEquals(600.0, fetch!!.coverage, 0.001)
    assertEquals(false, fetch.complete)
  }

  @Test
  fun `a retired sidecar response carries the current URL`() = runTest {
    server.enqueue(MockResponse().setResponseCode(410).setBody("""{"sidecarUrl":"/sidecar.vtt?revision=current"}"""))
    val fetch = client(start()).sidecar("/sidecar.vtt?revision=old", 12.5, 0.0)

    assertEquals("/sidecar.vtt?revision=current", fetch!!.replacementUrl)
  }

  @Test
  fun `a sidecar seek sends its position and sequence before the next poll`() = runTest {
    server.enqueue(MockResponse().setBody("""{"sidecarUrl":"sidecar-new.vtt","seekId":7}"""))
    val answer = client(start()).seekSidecar("p1", 920.5, 7)
    val request = server.takeRequest()

    assertEquals("/api/playback/p1/sidecar/seek", request.path)
    assertEquals("POST", request.method)
    assertEquals("""{"position":920.5,"seekId":7}""", request.body.readUtf8())
    assertEquals("sidecar-new.vtt", answer.sidecarUrl)
    assertEquals(7, answer.seekId)
  }

  @Test
  fun `the next library file is asked by source id`() = runTest {
    server.enqueue(MockResponse().setBody("""{"path":"Films/It 2.mkv","title":"It 2.mkv"}"""))
    val next = client(start()).libraryNext("src1")

    assertEquals("/api/library/next/src1", server.takeRequest().path)
    assertEquals("Films/It 2.mkv", next?.path)
  }

  @Test
  fun `a library source with no neighbour answers nothing`() = runTest {
    server.enqueue(MockResponse().setBody("null"))
    assertNull(client(start()).libraryNext("src1"))
  }

  /** The app's own diagnostics buffer is only useful if a failure lands in it once. These three
   *  calls used to answer a non-2xx or die mid-body without a single line. */
  @Test
  fun `a failing settings read is logged once`() = runTest {
    AppLog.clear()
    server.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"boom"}"""))

    runCatching { client(start()).settings() }

    val lines = AppLog.snapshot().filter { it.message == "API GET /api/settings" }
    assertEquals(1, lines.size)
    assertEquals("500", lines.first().context?.get("status"))
  }

  @Test
  fun `a failing me read is logged once`() = runTest {
    AppLog.clear()
    server.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"boom"}"""))

    runCatching { client(start()).me() }

    assertEquals(1, AppLog.snapshot().count { it.message == "API GET /api/auth/me" })
  }

  @Test
  fun `a body that dies while it is read is logged once`() = runTest {
    AppLog.clear()
    server.enqueue(
      MockResponse().setBody("x".repeat(4096)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY),
    )

    assertFailure(ApiFailure.Unreachable) { client(start()).catalogs() }

    assertEquals(1, AppLog.snapshot().count { it.message == "API GET /api/catalogs" })
  }

  private fun start(): ServerAddress {
    server.start()
    return ServerAddress.parse(server.url("/").toString())!!
  }

  private fun statusResponseBody(): String =
    """{"status":"ok","version":"0.5.36","padding":"""" + "x".repeat(64 * 1024) + "\"}"

  private fun runCancellationScenario(
    responseBody: String,
    request: suspend ApiClient.() -> Unit,
    throwOnClose: Boolean = false,
  ) = runBlocking {
    // The discarded response is closed here; an empty task queued behind the close proves that
    // everything the close path recorded has been recorded.
    val discard = Executors.newSingleThreadExecutor { Thread(it, "discard") }
    server.enqueue(MockResponse().setChunkedBody(responseBody, 1024).throttleBody(1024, 100, TimeUnit.MILLISECONDS))
    val proceed = CountDownLatch(1)
    val intercepted = CountDownLatch(1)
    val closeThread = AtomicReference<String?>()
    val closeCount = AtomicInteger()
    val close = CountDownLatch(1)
    val http = OkHttpClient.Builder().addInterceptor { chain ->
      intercepted.countDown()
      if (!proceed.await(5, TimeUnit.SECONDS)) throw java.io.IOException("response was not released")
      val response = chain.proceed(chain.request())
      response.newBuilder()
        .body(TrackingResponseBody(response.body, closeThread, closeCount, close, throwOnClose))
        .build()
    }.build()
    val address = start()
    val api = ApiClient(address, CookieStore(address.origin, Memory()), http, discard.asCoroutineDispatcher())

    val executor = Executors.newSingleThreadExecutor { Thread(it, "fake-main") }
    val fakeMain = RecordingDispatcher(executor)
    val uncaught = CopyOnWriteArrayList<Throwable>()
    val coroutineHandler = CoroutineExceptionHandler { _, error -> uncaught += error }
    val previousHandler = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { _, error -> uncaught += error }
    val fakeMainBlocked = CountDownLatch(1)
    val releaseFakeMain = CountDownLatch(1)
    try {
      val scope = CoroutineScope(fakeMain + coroutineHandler)
      val job = scope.launch { api.request() }
      assertTrue(intercepted.await(5, TimeUnit.SECONDS))

      executor.execute {
        fakeMainBlocked.countDown()
        releaseFakeMain.await()
      }
      assertTrue(fakeMainBlocked.await(5, TimeUnit.SECONDS))

      fakeMain.recordNextDispatch()
      proceed.countDown()
      assertTrue(fakeMain.resumeQueued.await(5, TimeUnit.SECONDS))

      job.cancel()
      releaseFakeMain.countDown()
      withTimeout(5_000) { job.join() }

      assertTrue(close.await(5, TimeUnit.SECONDS))
      discard.submit {}.get(5, TimeUnit.SECONDS)
      assertEquals(1, closeCount.get())
      assertEquals("discard", closeThread.get())
      assertEquals(emptyList<Throwable>(), uncaught)
    } finally {
      releaseFakeMain.countDown()
      Thread.setDefaultUncaughtExceptionHandler(previousHandler)
      executor.shutdownNow()
      discard.shutdownNow()
    }
  }

  private fun client(address: ServerAddress, cookies: CookieStore = CookieStore(address.origin, Memory())) =
    ApiClient(address, cookies)

  private suspend fun assertFailure(expected: ApiFailure, block: suspend () -> Unit) {
    try {
      block()
      fail("expected $expected")
    } catch (error: ApiError) {
      assertEquals(expected, error.failure)
    }
  }

  private class Memory : SessionPersistence {
    override fun loadSession(origin: String): String? = null
    override fun saveSession(origin: String, value: String?) = Unit
  }

  private class TrackingResponseBody(
    private val body: okhttp3.ResponseBody,
    private val closeThread: AtomicReference<String?>,
    private val closeCount: AtomicInteger,
    private val close: CountDownLatch,
    private val throwOnClose: Boolean,
  ) : okhttp3.ResponseBody() {
    override fun contentType() = body.contentType()
    override fun contentLength() = body.contentLength()
    override fun source(): BufferedSource = object : ForwardingSource(body.source()) {
      override fun close() {
        val thread = Thread.currentThread().name
        closeThread.set(thread)
        closeCount.incrementAndGet()
        close.countDown()
        super.close()
        if (throwOnClose) throw IllegalStateException("response close failed")
        if (thread.startsWith("fake-main")) throw IllegalStateException("response closed on fake-main")
      }
    }.buffer()
  }

  private class RecordingDispatcher(private val executor: java.util.concurrent.ExecutorService) : CoroutineDispatcher() {
    val resumeQueued = CountDownLatch(1)
    private val recordNextDispatch = AtomicBoolean()

    fun recordNextDispatch() {
      recordNextDispatch.set(true)
    }

    override fun dispatch(context: CoroutineContext, block: Runnable) {
      if (recordNextDispatch.compareAndSet(true, false)) resumeQueued.countDown()
      executor.execute(block)
    }

  }

  private class Tls(val socketFactory: SSLSocketFactory, val trustManager: X509TrustManager)

  private fun tls(): Tls {
    val keyStore = KeyStore.getInstance("PKCS12").apply {
      load(ByteArrayInputStream(Base64.getDecoder().decode(SELF_SIGNED_P12)), PASS.toCharArray())
    }
    val keyManagers = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
      .apply { init(keyStore, PASS.toCharArray()) }
    val trustManagers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
      .apply { init(keyStore) }
    val context = SSLContext.getInstance("TLS")
      .apply { init(keyManagers.keyManagers, trustManagers.trustManagers, null) }
    return Tls(context.socketFactory, trustManagers.trustManagers[0] as X509TrustManager)
  }

  private companion object {
    const val PASS = "android"

    /** A throwaway self-signed certificate for `localhost`, so MockWebServer can speak TLS. */
    const val SELF_SIGNED_P12 = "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"
  }

  @Test
  fun `an absolute url is left as it is`() {
    val api = ApiClient(ServerAddress.parse("http://server/stremio")!!, CookieStore("http://server:80", Memory()))
    assertEquals("https://cdn.example/a.mkv", api.url("https://cdn.example/a.mkv"))
    assertEquals("http://server/stremio/api/media/x", api.url("/api/media/x"))
  }

  // Bug: the body was read on the caller's thread, which is the main thread in the app; a large
  // catalogue answer then crashed with NetworkOnMainThreadException.
  @Test
  fun `the response body is read off the calling thread`() {
    val server = okhttp3.mockwebserver.MockWebServer()
    server.enqueue(okhttp3.mockwebserver.MockResponse().setBody("{\"path\":\"\",\"items\":[],\"total\":0}").throttleBody(8, 50, java.util.concurrent.TimeUnit.MILLISECONDS))
    server.start()
    val readers = java.util.concurrent.CopyOnWriteArrayList<String>()
    val listener = object : okhttp3.EventListener() {
      override fun responseBodyEnd(call: okhttp3.Call, byteCount: Long) { readers += Thread.currentThread().name }
    }
    val address = ServerAddress.parse(server.url("/").toString())!!
    val api = ApiClient(address, CookieStore(address.origin, Memory()), okhttp3.OkHttpClient.Builder().eventListener(listener).build())
    val caller = java.util.concurrent.Executors.newSingleThreadExecutor { Thread(it, "caller") }.asCoroutineDispatcher()
    try {
      kotlinx.coroutines.runBlocking(caller) { api.browse(null) }
    } finally {
      caller.close()
      server.shutdown()
    }
    assertEquals(1, readers.size)
    assertTrue("read on ${readers[0]}", !readers[0].startsWith("caller"))
  }

  // Found in review: an error answer was closed unread on the caller's thread, and closing drains
  // what is left of the body from the socket.
  @Test
  fun `an unread error body is drained off the calling thread`() {
    val server = okhttp3.mockwebserver.MockWebServer()
    server.enqueue(okhttp3.mockwebserver.MockResponse().setResponseCode(500).setBody("x".repeat(64)).throttleBody(8, 50, java.util.concurrent.TimeUnit.MILLISECONDS))
    server.start()
    val readers = java.util.concurrent.CopyOnWriteArrayList<String>()
    val listener = object : okhttp3.EventListener() {
      override fun responseBodyEnd(call: okhttp3.Call, byteCount: Long) { readers += Thread.currentThread().name }
      override fun responseFailed(call: okhttp3.Call, ioe: java.io.IOException) { readers += Thread.currentThread().name }
    }
    val address = ServerAddress.parse(server.url("/").toString())!!
    val api = ApiClient(address, CookieStore(address.origin, Memory()), okhttp3.OkHttpClient.Builder().eventListener(listener).build())
    val caller = java.util.concurrent.Executors.newSingleThreadExecutor { Thread(it, "caller") }.asCoroutineDispatcher()
    try {
      kotlinx.coroutines.runBlocking(caller) { runCatching { api.browse(null) } }
    } finally {
      caller.close()
      server.shutdown()
    }
    assertTrue("closed on $readers", readers.none { it.startsWith("caller") })
  }

  @Test
  fun `the sign-in page of a hotel ends no session`() {
    val server = MockWebServer()
    repeat(2) { server.enqueue(MockResponse().setResponseCode(401).setBody("<html>Welcome to our Wi-Fi</html>")) }
    server.start()
    val address = ServerAddress.parse(server.url("/").toString())!!
    var ended = 0
    val api = ApiClient(address, CookieStore(address.origin, Memory())).apply { onUnauthorized = { ended++ } }
    try {
      runBlocking {
        assertEquals(ApiFailure.Incompatible, (runCatching { api.me() }.exceptionOrNull() as ApiError).failure)
        assertEquals(ApiFailure.Incompatible, (runCatching { api.browse(null) }.exceptionOrNull() as ApiError).failure)
      }
    } finally {
      server.shutdown()
    }
    assertEquals(0, ended)
  }
}
