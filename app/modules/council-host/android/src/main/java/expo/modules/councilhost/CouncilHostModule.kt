package expo.modules.councilhost

import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.AtomicFile
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileNotFoundException
import java.security.SecureRandom

internal object CouncilHost {
  const val HOST = "127.0.0.1"
  const val PORT = 8790

  data class Status(
    val state: String = "stopped",
    val pid: Int? = null,
    val lastHeartbeat: Long? = null,
    val restartCount: Int = 0
  )

  @Volatile var status = Status()

  fun isSupported(context: Context): Boolean =
    Build.VERSION.SDK_INT >= 26 &&
      File(context.applicationInfo.nativeLibraryDir, "libcouncil_node.so").canExecute()

  private fun preferences(context: Context) =
    context.getSharedPreferences("council-host", Context.MODE_PRIVATE)

  fun isEnabled(context: Context) = preferences(context).getBoolean("enabled", true)

  fun setEnabled(context: Context, enabled: Boolean) {
    check(preferences(context).edit().putBoolean("enabled", enabled).commit())
  }

  fun serviceIntent(context: Context) = Intent(context, CouncilHostService::class.java)

  fun startIfEnabled(context: Context) {
    if (isSupported(context) && isEnabled(context)) {
      context.startForegroundService(serviceIntent(context))
    }
  }

  @Synchronized
  fun token(context: Context): String {
    val tokenFile = AtomicFile(File(context.noBackupFilesDir, "council-host-token"))
    try {
      return tokenFile.readFully().toString(Charsets.UTF_8)
    } catch (_: FileNotFoundException) {
      val bytes = ByteArray(32).also(SecureRandom()::nextBytes)
      val token = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
      val output = tokenFile.startWrite()
      try {
        output.write(token.toByteArray(Charsets.UTF_8))
        tokenFile.finishWrite(output)
      } catch (error: Exception) {
        tokenFile.failWrite(output)
        throw error
      }
      return token
    }
  }
}

class CouncilHostModule : Module() {
  private val context: Context
    get() = checkNotNull(appContext.reactContext)

  override fun definition() = ModuleDefinition {
    Name("CouncilHost")

    AsyncFunction("getStatus") {
      val status = CouncilHost.status
      mapOf(
        "supported" to CouncilHost.isSupported(context),
        "enabled" to CouncilHost.isEnabled(context),
        "state" to status.state,
        "pid" to status.pid,
        "lastHeartbeat" to status.lastHeartbeat?.toDouble(),
        "restartCount" to status.restartCount
      )
    }

    AsyncFunction("start") {
      CouncilHost.setEnabled(context, true)
      CouncilHost.startIfEnabled(context)
    }

    AsyncFunction("stop") {
      CouncilHost.setEnabled(context, false)
      context.stopService(CouncilHost.serviceIntent(context))
    }

    AsyncFunction("getToken") { CouncilHost.token(context) }
  }
}
