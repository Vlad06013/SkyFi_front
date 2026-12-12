package com.skyfi.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.core.app.NotificationCompat;

/**
 * Foreground-service закачки (тип dataSync). Пока сервис жив, приложение
 * для системы «на переднем плане»: фоновые ограничения сети (заморозка
 * процесса при сворачивании) закачку не останавливают — ни WebView-запрос,
 * ни нативный поток плагина. Живёт ровно между первой и последней
 * активной закачкой (стор следит за счётчиком и флагом прогона): баннер
 * висит только пока реально качается, 24/7 «на связи» не возвращаем.
 */
public class DownloadService extends Service {

    static final String ACTION_START = "com.skyfi.app.action.DOWNLOADS_START";
    static final String ACTION_STOP = "com.skyfi.app.action.DOWNLOADS_STOP";

    private static final String CHANNEL_ID = "downloads2";
    private static final String LEGACY_CHANNEL_ID = "downloads";
    private static final int NOTIFICATION_ID = 4101;

    private static boolean running = false;

    private PowerManager.WakeLock wakeLock;

    static boolean isRunning() {
        return running;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            stopDownloads();
            return START_NOT_STICKY;
        }
        running = true;
        acquireWakeLock();
        startForegroundWithNotification();
        return START_NOT_STICKY;
    }

    /** Экран выключен — устройство засыпает и без блокировки потоки встают:
     *  держим CPU пока идёт закачка (потолок 30 мин — страховка от утечки).
     *  Каждый старт сервиса (трек за треком «скачать всё») берёт лок заново:
     *  30-минутный бюджет продлевается, длинный прогон в глубоком сне
     *  не остаётся без CPU. */
    private void acquireWakeLock() {
        releaseWakeLock();
        PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (power == null) return;
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "skyfi:downloads");
        wakeLock.acquire(30 * 60 * 1000L);
    }

    private void releaseWakeLock() {
        if (wakeLock == null || !wakeLock.isHeld()) return;
        try {
            wakeLock.release();
        } catch (RuntimeException ignored) {
            /* уже отпущен системой */
        }
        wakeLock = null;
    }

    private void startForegroundWithNotification() {
        ensureChannel();
        Intent open = new Intent(this, MainActivity.class);
        int pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) pendingFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent tap = PendingIntent.getActivity(this, 0, open, pendingFlags);
        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_skyfi)
            .setContentTitle("SkyFi")
            .setContentText("Скачивание треков")
            .setContentIntent(tap)
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            // Показывать текст уведомления на заблокированном экране,
            // а не «Скрытое содержимое» (канал v1 такого не имел).
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .build();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            );
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void stopDownloads() {
        running = false;
        releaseWakeLock();
        if (Build.VERSION.SDK_INT >= 24) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        releaseWakeLock();
        super.onDestroy();
    }

    /** Каналы после создания не меняются — v1 на устройствах уже создан
     *  с LOW и без видимости на локскрине, поднимаем v2 и старый сносим. */
    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        if (manager.getNotificationChannel(CHANNEL_ID) == null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Скачивание", NotificationManager.IMPORTANCE_DEFAULT);
            channel.setDescription("Показывает, что SkyFi скачивает треки");
            channel.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(channel);
        }
        manager.deleteNotificationChannel(LEGACY_CHANNEL_ID);
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Задачу смахнули из недавних — JS мёртв, закачкам некому
        // продолжаться: гасим сервис вместе с приложением.
        stopDownloads();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
