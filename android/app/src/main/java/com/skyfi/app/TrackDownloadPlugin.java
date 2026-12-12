package com.skyfi.app;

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
import java.nio.charset.StandardCharsets;
import java.util.Iterator;

/**
 * Скачивание файла трека целиком нативным потоком: POST с JSON-телом,
 * байты сразу пишутся в файл, в JS уходит только размер. Через
 * CapacitorHttp ответ везёт в WebView base64 всего трека (~14 МБ строка)
 * — её парсинг на JS-потоке вешал плазму и бегущую строку ровно в момент
 * готовности файла (повтор бага 46 на нативном транспорте, баг 60).
 * Пишет туда же, куда Filesystem-плагин с Directory.EXTERNAL
 * (context.getExternalFilesDir(null)) — пути совпадают.
 * Во временный .part и переименование: обрыв не оставляет «скачанный»
 * файл, который стор ещё не записал в индекс.
 */
@CapacitorPlugin(name = "TrackDownload")
public class TrackDownloadPlugin extends Plugin {

    private static final int BUFFER_SIZE = 64 * 1024;
    /** Столько тела ошибки читаем в текст (Laravel кладёт message/errors). */
    private static final int MAX_ERROR_BODY = 4096;

    @PluginMethod
    public void downloadFile(PluginCall call) {
        String url = call.getString("url");
        String path = call.getString("path");
        JSObject headers = call.getObject("headers");
        JSObject data = call.getObject("data");
        int connectTimeout = call.getInt("connectTimeout", 15000);
        int readTimeout = call.getInt("readTimeout", 30000);
        if (url == null || path == null) {
            call.reject("url и path обязательны");
            return;
        }
        new Thread(() -> download(call, url, path, headers, data, connectTimeout, readTimeout)).start();
    }

    private void download(PluginCall call, String url, String path, JSObject headers, JSObject data, int connectTimeout, int readTimeout) {
        File base = getContext().getExternalFilesDir(null);
        File part = base == null ? null : new File(base, path + ".part");
        try {
            if (base == null) throw new IOException("папка приложения недоступна");
            File target = new File(base, path);
            File parent = target.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs()) {
                throw new IOException("не удалось создать папку " + parent);
            }

            HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
            try {
                conn.setConnectTimeout(connectTimeout);
                conn.setReadTimeout(readTimeout);
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                if (headers != null) {
                    Iterator<String> keys = headers.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        conn.setRequestProperty(key, headers.getString(key));
                    }
                }
                byte[] body = (data == null ? "{}" : data.toString()).getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(body.length);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(body);
                }

                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    String detail = readLimited(conn.getErrorStream());
                    throw new IOException("HTTP " + status + (detail.isEmpty() ? "" : ": " + detail));
                }

                long total = 0;
                // readTimeout считается на каждое чтение из потока: тишина
                // дольше таймаута рвёт сокет — как readTimeout у CapacitorHttp.
                try (BufferedInputStream in = new BufferedInputStream(conn.getInputStream());
                     FileOutputStream file = new FileOutputStream(part)) {
                    byte[] buffer = new byte[BUFFER_SIZE];
                    int read;
                    while ((read = in.read(buffer)) != -1) {
                        file.write(buffer, 0, read);
                        total += read;
                    }
                    file.flush();
                }

                if (!part.renameTo(target)) {
                    copyAndDelete(part, target);
                }
                JSObject result = new JSObject();
                result.put("size", total);
                call.resolve(result);
            } finally {
                conn.disconnect();
            }
        } catch (Exception error) {
            if (part != null && part.exists() && !part.delete()) {
                part.deleteOnExit();
            }
            call.reject(error.getMessage() == null ? "network" : error.getMessage());
        }
    }

    /** Тело ошибки в строку, не больше MAX_ERROR_BODY байт. */
    private String readLimited(InputStream stream) throws IOException {
        if (stream == null) return "";
        try (InputStream in = stream) {
            byte[] buffer = new byte[MAX_ERROR_BODY];
            int read = in.read(buffer, 0, buffer.length);
            if (read <= 0) return "";
            return new String(buffer, 0, read, StandardCharsets.UTF_8);
        }
    }

    /** renameTo не сработал (другой диск/фс) — копируем и сносим временный. */
    private void copyAndDelete(File from, File to) throws IOException {
        try (FileInputStream in = new FileInputStream(from);
             FileOutputStream out = new FileOutputStream(to)) {
            byte[] buffer = new byte[BUFFER_SIZE];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            out.flush();
        }
        if (!from.delete()) {
            from.deleteOnExit();
        }
    }
}
