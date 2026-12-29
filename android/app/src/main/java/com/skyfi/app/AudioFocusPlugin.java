package com.skyfi.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioManager;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Отключение наушников. Android шлёт ACTION_AUDIO_BECOMING_NOISY, когда
 * звук переезжает с проводной гарнитуры/A2DP на динамик; WebView сам на
 * него не реагирует — музыка продолжала играть в динамик. Ресивер держим
 * всегда (плеер играет и в фоне), в JS уходит событие 'becomingNoisy'.
 * Динамическая регистрация обязательна: этот бродкаст манифест-ресиверам
 * не доходит.
 */
@CapacitorPlugin(name = "AudioFocus")
public class AudioFocusPlugin extends Plugin {

    private BroadcastReceiver noisyReceiver;

    @Override
    public void load() {
        noisyReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                    notifyListeners("becomingNoisy", new JSObject());
                }
            }
        };
        ContextCompat.registerReceiver(
            getContext(),
            noisyReceiver,
            new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
            null,
            null,
            ContextCompat.RECEIVER_NOT_EXPORTED
        );
    }

    @Override
    protected void handleOnDestroy() {
        if (noisyReceiver != null) {
            try {
                getContext().unregisterReceiver(noisyReceiver);
            } catch (IllegalArgumentException ignored) {
            }
            noisyReceiver = null;
        }
    }
}
