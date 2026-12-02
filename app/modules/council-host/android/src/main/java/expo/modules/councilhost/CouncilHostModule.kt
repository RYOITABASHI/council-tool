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
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.security.SecureRandom
import org.json.JSONObject

internal object CouncilHost {
  const val CODEX_LOGIN_ACTION = "expo.modules.councilhost.CODEX_LOGIN"
  const val HOST = "127.0.0.1"
  const val PORT = 8790
  const val EXECUTOR_PORT = 8791
  const val EXECUTOR_URL = "http://127.0.0.1:8791"

  data class Status(
    val state: String = "stopped",
    val pid: Int? = null,
    val lastHeartbeat: Long? = null,
    val restartCount: Int = 0
  )

  data class ExecutorStatus(val running: Boolean = false, val restartCount: Int = 0)

  data class CodexLoginStatus(val state: String = "idle", val url: String? = null, val code: String? = null)

  @Volatile var codexLoginStatus = CodexLoginStatus()

  fun cliHome(context: Context) = File(context.noBackupFilesDir, "council-cli-home")

  fun codexAuthFile(context: Context) = File(cliHome(context), ".codex/auth.json")

  @Volatile var status = Status()
  @Volatile var internalExecutorStatus = ExecutorStatus()

  const val START_CLAUDE_LOGIN = "expo.modules.councilhost.START_CLAUDE_LOGIN"
  const val SUBMIT_CLAUDE_LOGIN_CODE = "expo.modules.councilhost.SUBMIT_CLAUDE_LOGIN_CODE"
  const val CLAUDE_LOGIN_CODE_EXTRA = "claudeLoginCode"
  data class ClaudeLoginStatus(val state: String = "idle", val url: String? = null)
  @Volatile var claudeLogin = ClaudeLoginStatus()

  fun claudeCredentialsExist(context: Context) =
    File(cliHome(context), ".claude/.credentials.json").isFile

  fun isSupported(context: Context): Boolean =
    Build.VERSION.SDK_INT >= 26 &&
      File(context.applicationInfo.nativeLibraryDir, "libcouncil_node.so").canExecute()

  private fun preferences(context: Context) =
    context.getSharedPreferences("council-host", Context.MODE_PRIVATE)

  fun isEnabled(context: Context) = preferences(context).getBoolean("enabled", true)

  fun setEnabled(context: Context, enabled: Boolean) {
    check(preferences(context).edit().putBoolean("enabled", enabled).commit())
  }

  fun isInternalExecutorEnabled(context: Context) =
    preferences(context).getBoolean("internal-executor-enabled", false)

  fun setInternalExecutorEnabled(context: Context, enabled: Boolean) {
    check(preferences(context).edit().putBoolean("internal-executor-enabled", enabled).commit())
  }

  fun serviceIntent(context: Context) = Intent(context, CouncilHostService::class.java)

  fun startIfEnabled(context: Context) {
    if (isSupported(context) && isEnabled(context)) {
      context.startForegroundService(serviceIntent(context))
    }
  }

  fun token(context: Context) = persistedToken(context, "council-host-token")

  fun internalExecutorToken(context: Context) =
    persistedToken(context, "council-executor-internal-token")

  @Synchronized
  private fun persistedToken(context: Context, name: String): String {
    val tokenFile = AtomicFile(File(context.noBackupFilesDir, name))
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

  private fun executorTokenFile(context: Context) =
    AtomicFile(File(context.noBackupFilesDir, "council-executor-token"))

  @Synchronized
  fun executorToken(context: Context): String? = try {
    executorTokenFile(context).readFully().toString(Charsets.UTF_8).takeIf { it.isNotBlank() }
  } catch (_: FileNotFoundException) {
    null
  }

  @Synchronized
  fun claimExecutor(context: Context) {
    if (executorToken(context) != null) return
    val connection = URL("$EXECUTOR_URL/pairing/claim").openConnection(Proxy.NO_PROXY) as HttpURLConnection
    val token = try {
      connection.requestMethod = "POST"
      connection.connectTimeout = 3000
      connection.readTimeout = 3000
      connection.instanceFollowRedirects = false
      connection.useCaches = false
      check(connection.responseCode == HttpURLConnection.HTTP_OK) { "Executor claim failed" }
      connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
        val value = JSONObject(reader.readText()).opt("token")
        check(value is String && value.isNotBlank()) { "Invalid executor claim response" }
        value
      }
    } finally {
      connection.disconnect()
    }

    val file = executorTokenFile(context)
    val output = file.startWrite()
    try {
      output.write(token.toByteArray(Charsets.UTF_8))
      file.finishWrite(output)
    } catch (error: Exception) {
      file.failWrite(output)
      throw error
    }
    check(executorToken(context) == token) { "Unable to save executor token" }
  }

  @Synchronized
  fun clearExecutorToken(context: Context) {
    executorTokenFile(context).delete()
    check(executorToken(context) == null) { "Unable to delete executor token" }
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

    AsyncFunction("startCodexLogin") {
      check(CouncilHost.isSupported(context) && CouncilHost.isEnabled(context)) {
        "Council host is unavailable"
      }
      context.startForegroundService(CouncilHost.serviceIntent(context).setAction(CouncilHost.CODEX_LOGIN_ACTION))
      Unit
    }

    AsyncFunction("getCodexLoginStatus") {
      val status = when {
        CouncilHost.codexAuthFile(context).isFile -> CouncilHost.CodexLoginStatus("signed_in")
        !File(context.applicationInfo.nativeLibraryDir, "libcouncil_codex.so").canExecute() ->
          CouncilHost.CodexLoginStatus("unavailable")
        CouncilHost.codexLoginStatus.state == "signed_in" -> CouncilHost.CodexLoginStatus()
        else -> CouncilHost.codexLoginStatus
      }
      mapOf("state" to status.state, "url" to status.url, "code" to status.code)
    }

    AsyncFunction("startClaudeLogin") {
      check(CouncilHost.isSupported(context) && CouncilHost.isEnabled(context))
      context.startForegroundService(CouncilHost.serviceIntent(context).setAction(CouncilHost.START_CLAUDE_LOGIN))
      Unit
    }
    AsyncFunction("submitClaudeLoginCode") { code: String ->
      check(CouncilHost.isSupported(context) && CouncilHost.isEnabled(context))
      context.startForegroundService(
        CouncilHost.serviceIntent(context).setAction(CouncilHost.SUBMIT_CLAUDE_LOGIN_CODE)
          .putExtra(CouncilHost.CLAUDE_LOGIN_CODE_EXTRA, code)
      )
      Unit
    }
    AsyncFunction("getClaudeLoginStatus") {
      val status = CouncilHost.claudeLogin
      mapOf(
        "state" to status.state,
        "url" to status.url,
        "signedIn" to CouncilHost.claudeCredentialsExist(context),
        "available" to File(context.applicationInfo.nativeLibraryDir, "libcouncil_claude.so").isFile
      )
    }

    AsyncFunction("getToken") { CouncilHost.token(context) }
    AsyncFunction("getInternalExecutorStatus") {
      val status = CouncilHost.internalExecutorStatus
      mapOf(
        "enabled" to CouncilHost.isInternalExecutorEnabled(context),
        "running" to status.running,
        "restartCount" to status.restartCount
      )
    }
    AsyncFunction("setInternalExecutorEnabled") { enabled: Boolean ->
      CouncilHost.setInternalExecutorEnabled(context, enabled)
    }
    AsyncFunction("getExecutorStatus") { CouncilHost.executorToken(context) != null }
    AsyncFunction("claimExecutor") { CouncilHost.claimExecutor(context) }
    AsyncFunction("clearExecutorToken") { CouncilHost.clearExecutorToken(context) }
  }
}
