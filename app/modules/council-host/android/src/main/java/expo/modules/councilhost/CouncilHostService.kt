package expo.modules.councilhost

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.IBinder
import android.os.Process as AndroidProcess
import android.system.Os
import android.util.Log
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.util.UUID
import java.util.concurrent.TimeUnit

class CouncilHostService : Service() {
  private var worker: Thread? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (!CouncilHost.isEnabled(this) || !CouncilHost.isSupported(this)) {
      stopSelf(startId)
      return START_NOT_STICKY
    }

    val channelId = "council-host"
    getSystemService(NotificationManager::class.java).createNotificationChannel(
      NotificationChannel(channelId, "Council ホスト", NotificationManager.IMPORTANCE_LOW)
    )
    val notification = Notification.Builder(this, channelId)
      .setContentTitle("Council ホスト")
      .setContentText("首脳会議のローカルサーバーを監視しています")
      .setSmallIcon(android.R.drawable.ic_menu_info_details)
      .setOngoing(true)
    packageManager.getLaunchIntentForPackage(packageName)?.let { launch ->
      notification.setContentIntent(
        PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE)
      )
    }
    startForeground(8790, notification.build())

    if (worker == null) {
      publish(CouncilHost.Status(state = "starting"))
      worker = Thread(::supervise, "CouncilHostSupervisor").also { it.start() }
    }
    return START_STICKY
  }

  override fun onDestroy() {
    worker?.interrupt()
    worker = null
    publish(CouncilHost.Status())
    super.onDestroy()
  }

  private fun publish(status: CouncilHost.Status) = synchronized(this) {
    // A finishing worker must never overwrite the stopped status.
    if (!Thread.currentThread().isInterrupted) CouncilHost.status = status
  }

  private fun supervise() {
    var status = CouncilHost.Status(state = "starting")
    try {
      importCouncilStore()
      while (!Thread.currentThread().isInterrupted) {
        var child: Process? = null
        var ready: File? = null
        try {
          val root = deployFacade()
          val readyFile = File.createTempFile("council-ready-", ".pid", cacheDir)
          ready = readyFile
          val process = launch(root, readyFile)
          child = process
          drainOutput(process)
          var failures = 0
          while (process.isAlive) {
            val pid = readyFile.readText().toIntOrNull()
            if (pid != null && heartbeat()) {
              failures = 0
              status = status.copy(state = "running", pid = pid, lastHeartbeat = System.currentTimeMillis())
              publish(status)
            } else if (++failures >= 5) {
              Log.w(TAG, "Node heartbeat timed out")
              break
            } else {
              status = status.copy(state = "starting", pid = pid)
              publish(status)
            }
            if (process.waitFor(if (pid == null) 3L else 5L, TimeUnit.SECONDS)) break
          }
          if (!process.isAlive) Log.w(TAG, "Node exited with code ${process.exitValue()}")
        } catch (error: InterruptedException) {
          throw error
        } catch (error: Exception) {
          Log.w(TAG, "Unable to run the Council host", error)
        } finally {
          child?.destroyForcibly()
          ready?.delete()
        }

        status = status.copy(state = "restarting", pid = null, restartCount = status.restartCount + 1)
        publish(status)
        Thread.sleep(5000)
      }
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
    }
  }

  private fun importCouncilStore() {
    val home = File(filesDir, "council-home")
    var temporary: File? = null
    var backup: File? = null
    var installed = false
    try {
      val external = getExternalFilesDir(null) ?: return
      val staging = File(external, "council-migration")
      if (!staging.exists() || !File(staging, "manifest.json").exists()) return

      val importDir = File(filesDir, "council-home-import-${UUID.randomUUID()}")
      check(importDir.mkdir()) { "Unable to create the temporary Council store" }
      temporary = importDir
      Log.i(TAG, "Copying staged Council store to ${importDir.name}")
      check(staging.copyRecursively(importDir, overwrite = true)) { "Unable to copy the staged Council store" }

      if (home.exists()) {
        val entries = checkNotNull(home.list()) { "Unable to list the current Council store" }
        if (entries.isNotEmpty()) {
          val backups = checkNotNull(filesDir.listFiles { file ->
            file.name.startsWith("council-home-backup-")
          }) { "Unable to list Council store backups" }
          for (older in backups) {
            Log.i(TAG, "Removing older Council store backup ${older.name}")
            check(older.deleteRecursively()) { "Unable to remove Council store backup ${older.name}" }
          }
          val destination = File(filesDir, "council-home-backup-${System.currentTimeMillis()}")
          Log.i(TAG, "Moving current Council store to ${destination.name}")
          check(home.renameTo(destination)) { "Unable to back up the current Council store" }
          backup = destination
        }
      }

      Log.i(TAG, "Installing staged Council store")
      check(importDir.renameTo(home)) { "Unable to install the staged Council store" }
      installed = true
      Log.i(TAG, "Removing consumed Council migration staging directory")
      check(staging.deleteRecursively()) { "Unable to remove the consumed Council migration staging directory" }
      Log.i(TAG, "Council store migration complete")
    } catch (error: Exception) {
      Log.w(TAG, "Council store migration failed", error)
      if (!installed) {
        backup?.let { previous ->
          if (previous.renameTo(home)) {
            Log.i(TAG, "Restored the previous Council store")
          } else {
            Log.e(TAG, "Unable to restore the previous Council store from ${previous.name}")
          }
        }
        temporary?.let { directory ->
          if (!directory.deleteRecursively()) {
            Log.w(TAG, "Unable to remove temporary Council store ${directory.name}")
          }
        }
      }
    }
  }

  private fun launch(root: File, ready: File): Process {
    val nativeDir = File(applicationInfo.nativeLibraryDir)
    val linkerDir = File(root, "linker").apply { mkdirs() }
    for (soname in SONAMES) {
      val library = File(nativeDir, "libcouncil_${soname.removePrefix("lib")}.so")
      check(library.isFile) { "Missing bundled Node library: $soname" }
      val link = File(linkerDir, soname)
      link.delete()
      Os.symlink(library.absolutePath, link.absolutePath)
    }
    val home = File(filesDir, "council-home").apply { mkdirs() }
    val builder = ProcessBuilder(
      File(nativeDir, "libcouncil_node.so").absolutePath,
      File(root, "start.mjs").absolutePath
    ).directory(home)
    builder.environment().apply {
      put("COUNCIL_HOME", home.absolutePath)
      put("COUNCIL_PRINCIPAL", "human")
      put("COUNCIL_HUMAN_PRINCIPALS", "human")
      put("COUNCIL_HTTP_HOST", CouncilHost.HOST)
      put("COUNCIL_HTTP_PORT", CouncilHost.PORT.toString())
      put("COUNCIL_HTTP_TOKEN", CouncilHost.token(this@CouncilHostService))
      CouncilHost.executorToken(this@CouncilHostService)?.let { token ->
        put("COUNCIL_EXECUTOR_URL", CouncilHost.EXECUTOR_URL)
        put("COUNCIL_EXECUTOR_TOKEN", token)
        put("COUNCIL_EXECUTOR_KINDS", "codex,claude")
      }
      put("COUNCIL_SUPERVISOR_PID", AndroidProcess.myPid().toString())
      put("COUNCIL_READY_FILE", ready.absolutePath)
      put("LD_LIBRARY_PATH", linkerDir.absolutePath)
      put("HOME", home.absolutePath)
      put("TMPDIR", cacheDir.absolutePath)
      put("PATH", "/system/bin")
    }
    return builder.redirectErrorStream(true).start()
  }

  private fun drainOutput(process: Process) {
    // Drain the child's output without retaining an ever-growing log file.
    process.outputStream.close()
    Thread({
      try {
        process.inputStream.bufferedReader().useLines { lines ->
          lines.forEach { line -> Log.i(TAG, line) }
        }
      } catch (_: IOException) {
        // The process was closed during shutdown.
      }
    }, "CouncilNodeOutput").start()
  }

  private fun heartbeat(): Boolean {
    val connection = URL("http://${CouncilHost.HOST}:${CouncilHost.PORT}/health")
      .openConnection(Proxy.NO_PROXY) as HttpURLConnection
    return try {
      connection.connectTimeout = 1500
      connection.readTimeout = 1500
      connection.instanceFollowRedirects = false
      connection.responseCode == 200
    } catch (_: IOException) {
      false
    } finally {
      connection.disconnect()
    }
  }

  private fun deployFacade(): File {
    val version = assets.open("$ASSETS/version.txt").bufferedReader().use { it.readText().trim() }
    val root = File(filesDir, "council-facade")
    val marker = File(root, "version.txt")
    if (marker.isFile && marker.readText().trim() == version) return root

    val staging = File(filesDir, "council-facade-staging")
    staging.deleteRecursively()
    copyAssets(ASSETS, staging)
    check(root.deleteRecursively() && staging.renameTo(root)) { "Unable to deploy the Council facade" }
    return root
  }

  private fun copyAssets(path: String, output: File) {
    val entries = checkNotNull(assets.list(path))
    if (entries.isNotEmpty()) {
      output.mkdirs()
      for (entry in entries) copyAssets("$path/$entry", File(output, entry))
    } else {
      assets.open(path).use { input ->
        output.outputStream().use { input.copyTo(it) }
      }
    }
  }

  private companion object {
    const val TAG = "CouncilHost"
    const val ASSETS = "council-facade"
    val SONAMES = listOf(
      "libz.so.1", "libcares.so", "libsqlite3.so", "libcrypto.so.3", "libssl.so.3",
      "libicui18n.so.79", "libicuuc.so.79", "libicudata.so.79", "libc++_shared.so"
    )
  }
}
