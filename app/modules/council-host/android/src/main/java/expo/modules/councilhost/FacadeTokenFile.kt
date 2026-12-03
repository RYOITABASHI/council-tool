package expo.modules.councilhost

import java.io.File

internal fun publishFacadeToken(token: String, externalFilesDir: () -> File?) {
  try {
    val directory = externalFilesDir() ?: return
    val target = File(directory, "facade-token.txt")
    val staging = File.createTempFile("facade-token-", ".tmp", directory)
    try {
      staging.writeText("$token\n")
      staging.setReadable(true, false)
      staging.renameTo(target)
    } finally {
      staging.delete()
    }
  } catch (_: Exception) {
    // External storage is optional. Keep the facade running and omit credential output.
  }
}
