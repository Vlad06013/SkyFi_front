package com.skyfi.app;

import android.content.Context;
import android.content.Intent;
import android.os.Build;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Мост к {@link DownloadService}: стор закачек зовёт start при первой
 * активной закачке и stop при последней. Ошибки старт не роняет —
 * Android 12+ запрещает поднимать FGS из фона, тогда закачка идёт без
 * защиты, как раньше.
 */
@CapacitorPlugin(name = "DownloadService")
public class DownloadServicePlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        Context context = getContext();
        Intent intent = new Intent(context, DownloadService.class);
        intent.setAction(DownloadService.ACTION_START);
        if (Build.VERSION.SDK_INT >= 26) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (DownloadService.isRunning()) {
            Context context = getContext();
            Intent intent = new Intent(context, DownloadService.class);
            intent.setAction(DownloadService.ACTION_STOP);
            context.startService(intent);
        }
        call.resolve();
    }
}
