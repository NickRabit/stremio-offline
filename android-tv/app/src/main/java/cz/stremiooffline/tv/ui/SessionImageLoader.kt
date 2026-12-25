package cz.stremiooffline.tv.ui

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import coil3.ImageLoader
import coil3.SingletonImageLoader
import coil3.compose.LocalPlatformContext
import coil3.disk.DiskCache
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import kotlin.concurrent.thread
import okio.Path.Companion.toOkioPath

internal val LocalSessionImageLoader = staticCompositionLocalOf<ImageLoader?> { null }

@Composable
internal fun sessionImageLoader(): ImageLoader =
  LocalSessionImageLoader.current ?: SingletonImageLoader.get(LocalPlatformContext.current)

private const val IMAGE_CACHE_DIR = "coil3_images"
private const val IMAGE_CACHE_MAX_BYTES = 100L * 1024 * 1024

/** Folder name of one account's image cache: the server and the user, hashed. */
internal fun imageCacheKey(address: String, username: String): String =
  MessageDigest.getInstance("SHA-256")
    .digest("$address\n$username".toByteArray())
    .joinToString("") { "%02x".format(it) }
    .take(16)

/**
 * The disk cache of the signed-in account. Images are cached by URL and the server decides who may
 * see a library's artwork, so another account on the same television must not be served what this
 * one downloaded: every account has its own folder, and the folders of the others are deleted.
 */
internal fun sessionImageDiskCache(context: Context, address: String, username: String): DiskCache {
  val root = context.cacheDir.resolve(IMAGE_CACHE_DIR)
  val key = imageCacheKey(address, username)
  // Renamed first: a quick way back to this account must not open a folder that is being deleted.
  val left = root.listFiles().orEmpty().filter { it.name != key }.mapNotNull { folder ->
    root.resolve("left-${UUID.randomUUID()}").takeIf(folder::renameTo)
  }
  if (left.isNotEmpty()) thread(name = "image-cache-cleanup") { left.forEach(File::deleteRecursively) }
  return DiskCache.Builder()
    .directory(root.resolve(key).toOkioPath())
    .maxSizeBytes(IMAGE_CACHE_MAX_BYTES)
    .build()
}
