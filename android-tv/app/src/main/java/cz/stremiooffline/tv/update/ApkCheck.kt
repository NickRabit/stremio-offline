package cz.stremiooffline.tv.update

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.content.pm.PackageInfoCompat
import cz.stremiooffline.tv.Versions
import java.io.File
import java.security.MessageDigest

data class PackageFacts(val packageName: String, val versionCode: Long, val signers: Set<String>)

object ApkCheck {
  /** Pure. Package name and version code must match exactly; signers are compared only when both
   *  sides are non-empty, and must then be equal. A null archive never matches. */
  fun matches(archive: PackageFacts?, installed: PackageFacts, expectedVersion: String): Boolean {
    if (archive == null) return false
    if (archive.packageName != installed.packageName) return false
    if (archive.versionCode != Versions.code(expectedVersion).toLong()) return false
    if (archive.signers.isNotEmpty() && installed.signers.isNotEmpty() && archive.signers != installed.signers) {
      return false
    }
    return true
  }

  /** `getPackageArchiveInfo` with `GET_SIGNING_CERTIFICATES or GET_SIGNATURES` on API 28+
   *  (`GET_SIGNATURES` below); signers from `signingInfo.apkContentsSigners` when present, else
   *  `signatures`. Null when the archive cannot be parsed. */
  @Suppress("DEPRECATION")
  fun archiveFacts(context: Context, file: File): PackageFacts? = runCatching {
    val manager = context.packageManager
    val flags = if (Build.VERSION.SDK_INT >= 28) {
      PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
    } else {
      PackageManager.GET_SIGNATURES
    }
    val info = manager.getPackageArchiveInfo(file.absolutePath, flags) ?: return null
    val signing = if (Build.VERSION.SDK_INT >= 28) info.signingInfo else null
    facts(info.packageName, PackageInfoCompat.getLongVersionCode(info), signing, info.signatures)
  }.getOrNull()

  /** The same for the installed package (`getPackageInfo`). */
  @Suppress("DEPRECATION")
  fun installedFacts(context: Context): PackageFacts {
    val manager = context.packageManager
    val flags = if (Build.VERSION.SDK_INT >= 28) {
      PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
    } else {
      PackageManager.GET_SIGNATURES
    }
    val info = manager.getPackageInfo(context.packageName, flags)
    val signing = if (Build.VERSION.SDK_INT >= 28) info.signingInfo else null
    return facts(info.packageName, PackageInfoCompat.getLongVersionCode(info), signing, info.signatures)
  }

  private fun facts(
    packageName: String,
    versionCode: Long,
    signingInfo: android.content.pm.SigningInfo?,
    signatures: Array<android.content.pm.Signature>?,
  ): PackageFacts {
    val apkSigners = if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners else null
    val readable = apkSigners ?: signatures
    return PackageFacts(
      packageName = packageName,
      versionCode = versionCode,
      signers = readable.orEmpty().mapTo(mutableSetOf()) { signature ->
        MessageDigest.getInstance("SHA-256").digest(signature.toByteArray()).joinToString("") { byte ->
          "%02x".format(byte)
        }
      },
    )
  }
}
