package dev.rstream.app

import android.app.Activity
import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  companion object {
    init {
      System.loadLibrary("rstream_lib")
    }

    @JvmStatic external fun nativeInitContext(activity: Activity)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    nativeInitContext(this)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
