package cz.stremiooffline.tv.data

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class ListsApiTest {

  private val server = MockWebServer()

  @After
  fun shutdown() {
    server.shutdown()
  }

  @Test
  fun `every list call uses its method path and body`() = runTest {
    server.enqueue(
      MockResponse().setBody(
        """{"lists":[{"id":"lst a","name":"Films","own":true,"owner":{"id":"u1","name":"Ada"},"pinned":true,"count":2,"posters":["p"],"updatedAt":"t","unknown":true}],"available":true}""",
      ),
    )
    server.enqueue(
      MockResponse().setBody(
        """{"list":{"id":"lst a","name":"Films","own":true,"owner":{"id":"u1","name":"Ada"},"pinned":true,"count":2,"posters":["p"],"updatedAt":"t"},"items":[{"type":"movie","id":"tt1","name":"Heat","year":"1995","poster":"p","addedAt":"t","available":["local"]}],"total":2}""",
      ),
    )
    server.enqueue(MockResponse().setBody("""{"id":"lst a","name":"Films","pinned":false}"""))
    server.enqueue(MockResponse().setBody("""{"lists":["lst a"]}"""))
    server.enqueue(
      MockResponse().setBody(
        """{"type":"movie","id":"tt2","name":"Alien","year":"1979","poster":"p2","addedAt":"t","available":[]}""",
      ),
    )
    server.enqueue(MockResponse().setResponseCode(204))

    val client = client(start())
    val lists = client.lists()
    val page = client.list("lst a", offset = 60, limit = 60)
    val pinned = client.pinList("lst a", false)
    val containing = client.listsContaining("movie", "tt/1")
    val added = client.addToList(
      "lst a",
      ListItemView(type = "movie", id = "tt2", name = "Alien", year = "1979", poster = "p2"),
    )
    client.removeFromList("lst a", "movie", "tt/1")

    val getLists = server.takeRequest()
    assertEquals("GET", getLists.method)
    assertEquals("/api/lists", getLists.path)
    assertEquals("", getLists.body.readUtf8())
    assertEquals("lst a", lists.lists.single().id)
    assertEquals("Ada", lists.lists.single().owner.name)
    assertEquals(2, lists.lists.single().count)

    val getList = server.takeRequest()
    assertEquals("GET", getList.method)
    assertEquals("/api/lists/lst%20a?offset=60&limit=60", getList.path)
    assertEquals("", getList.body.readUtf8())
    assertEquals("tt1", page.items.single().id)
    assertEquals(listOf("local"), page.items.single().available)

    val pin = server.takeRequest()
    assertEquals("PUT", pin.method)
    assertEquals("/api/lists/lst%20a/pin", pin.path)
    assertEquals("""{"pinned":false}""", pin.body.readUtf8())
    assertFalse(pinned.pinned)

    val containingRequest = server.takeRequest()
    assertEquals("GET", containingRequest.method)
    assertEquals("/api/lists/containing?type=movie&id=tt%2F1", containingRequest.path)
    assertEquals("", containingRequest.body.readUtf8())
    assertEquals(listOf("lst a"), containing)

    val add = server.takeRequest()
    assertEquals("POST", add.method)
    assertEquals("/api/lists/lst%20a/items", add.path)
    val addBody = Json.parseToJsonElement(add.body.readUtf8()).jsonObject
    assertEquals("movie", addBody.getValue("type").jsonPrimitive.content)
    assertEquals("tt2", addBody.getValue("id").jsonPrimitive.content)
    assertEquals("Alien", addBody.getValue("name").jsonPrimitive.content)
    assertEquals("1979", addBody.getValue("year").jsonPrimitive.content)
    assertEquals("p2", addBody.getValue("poster").jsonPrimitive.content)
    assertEquals("catalog", addBody.getValue("origin").jsonObject.getValue("kind").jsonPrimitive.content)
    assertEquals("tt2", added.id)

    val remove = server.takeRequest()
    assertEquals("DELETE", remove.method)
    assertEquals("/api/lists/lst%20a/items/movie/tt%2F1", remove.path)
    assertEquals("", remove.body.readUtf8())
  }

  @Test
  fun `an unavailable lists answer is kept`() = runTest {
    server.enqueue(MockResponse().setBody("""{"lists":[],"available":false}"""))

    val answer = client(start()).lists()

    assertEquals("/api/lists", server.takeRequest().path)
    assertFalse(answer.available)
  }

  private fun start(): ServerAddress {
    server.start()
    return ServerAddress.parse(server.url("/").toString())!!
  }

  private fun client(address: ServerAddress) = ApiClient(address, CookieStore(address.origin, Memory()))

  private class Memory : SessionPersistence {
    override fun loadSession(origin: String): String? = null
    override fun saveSession(origin: String, value: String?) = Unit
  }
}
