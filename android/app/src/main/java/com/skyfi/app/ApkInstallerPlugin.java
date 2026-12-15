package com.skyfi.app;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/**
 * Обновление оболочки внутри приложения: скачивает APK нативным потоком
 * в cacheDir (покрыт file_paths.xml FileProvider'а) и поднимает системный
 * установщик. Через JS/WebView не качаем: ответ на десятки мегабайт
 * base64-строкой через мост вешал интерфейс (баги 46/60 — та же причина,
 * по которой треки качает {@link TrackDownloadPlugin}).
 * .part + переименование: обрыв не оставляет «скачанный» битый файл.
 * Метод status — зонд для JS: резолвится только если плагин нативно есть
 * (старая оболочка с новым бандлом падает «not implemented» — тогда
 * скачивание отдаём браузеру).
 */
@CapacitorPlugin(name = "ApkInstaller")
public class ApkInstallerPlugin extends Plugin {

    private static final String APK_NAME = "skyfi-update.apk";
    private static final int BUFFER_SIZE = 64 * 1024;
    private static final int CONNECT_TIMEOUT = 15000;
    private static final int READ_TIMEOUT = 30000;

    private File downloadedApk;

    @PluginMethod
    public void status(PluginCall call) {
        JSObject result = new JSObject();
        result.put("ok", true);
        call.resolve(result);
    }

    @PluginMethod
    public void download(PluginCall call) {
        String url = call.getString("url");
        String sha256 = call.getString("sha256");
        if (url == null) {
            call.reject("url обязателен");
            return;
        }
        new Thread(() -> downloadInBackground(call, url, sha256)).start();
    }

    private void downloadInBackground(PluginCall call, String url, String sha256) {
        File part = new File(getContext().getCacheDir(), APK_NAME + ".part");
        File target = new File(getContext().getCacheDir(), APK_NAME);
        part.delete();
        target.delete();
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT);
            conn.setReadTimeout(READ_TIMEOUT);
            conn.setInstanceFollowRedirects(true);
            int code = conn.getResponseCode();
            if (code / 100 != 2) {
                call.reject("Сервер ответил " + code);
                return;
            }
            long total = conn.getContentLengthLong();
            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 OutputStream out = new FileOutputStream(part)) {
                byte[] buffer = new byte[BUFFER_SIZE];
                long done = 0;
                int lastPercent = -1;
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    done += read;
                    if (total > 0) {
                        int percent = (int) Math.min(100, done * 100 / total);
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            JSObject event = new JSObject();
                            event.put("percent", percent);
                            notifyListeners("progress", event);
                        }
                    }
                }
            }
            if (total >= 0 && part.length() != total) {
                part.delete();
                call.reject("Файл скачался не полностью");
                return;
            }
            if (!part.renameTo(target)) {
                call.reject("Не удалось сохранить файл обновления");
                return;
            }
            if (sha256 != null && !sha256.isEmpty()) {
                String actual = sha256(target);
                if (actual == null || !actual.equalsIgnoreCase(sha256)) {
                    target.delete();
                    call.reject("Хеш файла не совпал с релизом — попробуй ещё раз");
                    return;
                }
            }
            downloadedApk = target;
            call.resolve();
        } catch (IOException e) {
            part.delete();
            call.reject("Скачивание прервалось: " + e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    @PluginMethod
    public void install(PluginCall call) {
        if (downloadedApk == null || !downloadedApk.exists()) {
            call.reject("Файл обновления не найден — скачай обновление заново");
            return;
        }
        Uri uri = FileProvider.getUriForFile(
            getContext(), getContext().getPackageName() + ".fileprovider", downloadedApk);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            getContext().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("Не найдено приложение для установки пакетов");
        } catch (Exception e) {
            call.reject("Не удалось открыть установщик: " + e.getMessage());
        }
    }

    private String sha256(File file) {
        try (InputStream in = new FileInputStream(file)) {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[BUFFER_SIZE];
            int read;
            while ((read = in.read(buffer)) != -1) {
                digest.update(buffer, 0, read);
            }
            StringBuilder hex = new StringBuilder();
            for (byte b : digest.digest()) {
                hex.append(String.format("%02x", b));
            }
            return hex.toString();
        } catch (IOException | NoSuchAlgorithmException e) {
            return null;
        }
    }
}
