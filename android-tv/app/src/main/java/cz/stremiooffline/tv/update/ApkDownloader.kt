package cz.stremiooffline.tv.update

import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request

sealed interface DownloadResult {
  data object Done : DownloadResult
  data object NotFound : DownloadResult
  data object Storage : DownloadResult
  data class Failed(val reason: String) : DownloadResult
}

interface Downloader {
  /** Streams [url] into `target.path + ".part"`, then renames it to [target]. Never leaves a
   *  `.part` file or a partial [target] behind on failure or cancellation. */
  suspend fun download(url: String, target: File): DownloadResult
}

class ApkDownloader(
  private val client: OkHttpClient = defaultClient(),
  private val maxBytes: Long = UpdatePolicy.MAX_APK_BYTES,
) : Downloader {
  companion object {
    fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
      .cookieJar(CookieJar.NO_COOKIES)
      .followRedirects(true)
      .connectTimeout(10, TimeUnit.SECONDS)
      .readTimeout(30, TimeUnit.SECONDS)
      .build()
  }

  override suspend fun download(url: String, target: File): DownloadResult = withContext(Dispatchers.IO) {
    val part = File(target.path + ".part")
    val call = client.newCall(Request.Builder().url(url).get().build())
    val cancel = coroutineContext[Job]?.invokeOnCompletion {
      if (it is CancellationException) call.cancel()
    }
    part.delete()
    target.parentFile?.mkdirs()
    try {
      call.execute().use { response ->
        if (response.code == 404) return@withContext DownloadResult.NotFound
        if (!response.isSuccessful) return@withContext DownloadResult.Failed("HTTP ${response.code}")
        if (response.body.contentLength() > maxBytes) return@withContext DownloadResult.Failed("too large")
        val required = response.body.contentLength()
        if (required >= 0 && target.parentFile?.usableSpace?.let { it < required + 1024 * 1024 } == true) {
          return@withContext DownloadResult.Storage
        }

        var written = 0L
        FileOutputStream(part).use { output ->
          response.body.byteStream().use { input ->
            val buffer = ByteArray(16 * 1024)
            while (true) {
              ensureActive()
              val read = input.read(buffer)
              if (read < 0) break
              written += read
              if (written > maxBytes) return@withContext DownloadResult.Failed("too large")
              output.write(buffer, 0, read)
            }
          }
        }
        if (target.exists() && !target.delete()) return@withContext DownloadResult.Storage
        if (!part.renameTo(target)) return@withContext DownloadResult.Storage
        return@withContext DownloadResult.Done
      }
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      ensureActive()
      if (target.parentFile?.usableSpace?.let { it < 1024 * 1024 } == true) DownloadResult.Storage
      else DownloadResult.Failed(error.message ?: error.javaClass.simpleName)
    } finally {
      cancel?.dispose()
      if (part.exists()) part.delete()
    }
  }
}
