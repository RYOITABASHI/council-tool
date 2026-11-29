package expo.modules.councilhost

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

class CouncilHostReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_BOOT_COMPLETED &&
      intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
    try {
      CouncilHost.startIfEnabled(context)
    } catch (error: IllegalStateException) {
      Log.w("CouncilHost", "Cannot start host after ${intent.action}", error)
    }
  }
}
