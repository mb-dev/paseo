package sh.paseo.camera

import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.MediaStore
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.util.UUID

class CaptureFileProvider : FileProvider()

// Android restores this activity and its original intent before delivering the camera result,
// even if the JS runtime that opened the camera no longer exists.
class CaptureActivity : Activity() {
  companion object {
    fun directory(context: Context) = File(context.cacheDir, "paseo-camera")
  }

  private val captureDir by lazy {
    File(directory(this), UUID.fromString(intent.getStringExtra("id")).toString())
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (savedInstanceState != null) return
    try {
      check(captureDir.mkdirs())
      val uri = FileProvider.getUriForFile(this, "$packageName.paseo.capture", File(captureDir, "photo.jpg"))
      val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
        putExtra(MediaStore.EXTRA_OUTPUT, uri)
        clipData = ClipData.newRawUri("photo", uri)
        addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      startActivityForResult(camera, 1)
    } catch (error: Exception) {
      complete(error.message ?: "Unable to open camera")
    }
  }

  @Deprecated("Android activity result callback")
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode != 1) return
    if (resultCode == RESULT_OK && File(captureDir, "photo.jpg").length() > 0) {
      complete(null)
    } else if (resultCode == RESULT_CANCELED) {
      captureDir.deleteRecursively()
      finish()
    } else {
      complete("Camera returned no photo")
    }
  }

  private fun complete(error: String?) {
    val record = JSONObject()
      .put("id", captureDir.name)
      .put("draftKey", intent.getStringExtra("draftKey"))
      .put("startedAt", intent.getLongExtra("startedAt", 0))
      .put("uri", Uri.fromFile(File(captureDir, "photo.jpg")).toString())
      .put("error", error)
    val pending = File(captureDir, "result.tmp")
    pending.writeText(record.toString())
    check(pending.renameTo(File(captureDir, "result.json")))
    finish()
  }
}
