package sh.paseo.camera

import android.content.Intent
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.UUID

class PaseoCameraModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PaseoCamera")

    AsyncFunction("launch") { draftKey: String ->
      val activity = requireNotNull(appContext.currentActivity)
      activity.startActivity(Intent(activity, CaptureActivity::class.java).apply {
        putExtra("id", UUID.randomUUID().toString())
        putExtra("draftKey", draftKey)
        putExtra("startedAt", System.currentTimeMillis())
      })
    }

    AsyncFunction("results") {
      CaptureActivity.directory(requireNotNull(appContext.reactContext)).listFiles().orEmpty()
        .mapNotNull { File(it, "result.json").takeIf(File::isFile)?.readText() }
    }

    AsyncFunction("acknowledge") { id: String ->
      File(CaptureActivity.directory(requireNotNull(appContext.reactContext)), UUID.fromString(id).toString())
        .deleteRecursively()
    }
  }
}
