package com.chaptale.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** 界面与进程内 Node 宿主之间的通道，以及作品包文件的系统选择、保存与分享。 */
@CapacitorPlugin(name = "NodeHost")
public class NodeHostPlugin extends Plugin {

    private static final String WORK_PACKAGE_DIR = "work-packages";
    private static final String EXPORT_PREFIX = "export-";
    private static final long STALE_EXPORT_MS = 60L * 60L * 1000L;
    private static final int COPY_BUFFER_SIZE = 64 * 1024;

    private NodeHost host;
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();

    @Override
    public void load() {
        host = NodeHost.start(getContext().getApplicationContext());
        host.setListener(line -> notifyListeners("packet", new JSObject().put("data", line)));
    }

    @Override
    protected void handleOnDestroy() {
        ioExecutor.shutdown();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void connect(PluginCall call) {
        host.whenStarted(error -> {
            if (error == null) call.resolve();
            else call.reject(error);
        });
    }

    @PluginMethod
    public void send(PluginCall call) {
        host.send(call.getString("data"));
        call.resolve();
    }

    /** 通过系统文件选择器挑选 .chaptale 作品包，并流式复制到应用缓存目录供 Node 宿主读取。 */
    @PluginMethod
    public void pickWorkPackage(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        // .chaptale 没有系统标准 MIME 类型，使用 */* 避免部分系统文件管理器将其置灰不可选。
        intent.setType("*/*");
        try {
            startActivityForResult(call, intent, "onPickWorkPackageResult");
        } catch (ActivityNotFoundException error) {
            call.reject("当前设备缺少可用的系统文件选择器", error);
        }
    }

    @ActivityCallback
    private void onPickWorkPackageResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        Uri uri = result.getData().getData();
        Context appContext = getContext().getApplicationContext();
        ioExecutor.execute(() -> {
            File target = null;
            try {
                File dir = ensureWorkPackageDir(appContext);
                String name = queryDisplayName(appContext.getContentResolver(), uri);
                target = new File(dir, "import-" + UUID.randomUUID() + ".chaptale");
                try (
                    InputStream input = appContext.getContentResolver().openInputStream(uri);
                    OutputStream output = new FileOutputStream(target)
                ) {
                    if (input == null) {
                        throw new IOException("无法读取所选作品包文件");
                    }
                    copyStream(input, output);
                }
                JSObject payload = new JSObject();
                payload.put("cancelled", false);
                payload.put("path", target.getAbsolutePath());
                payload.put("name", name);
                call.resolve(payload);
            } catch (Exception error) {
                if (target != null && target.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    target.delete();
                }
                call.reject(error.getMessage() != null ? error.getMessage() : "读取所选作品包失败", error);
            }
        });
    }

    /** 为宿主导出作品包准备缓存目录内的独立临时路径，保留可读文件名供保存与分享复用。 */
    @PluginMethod
    public void prepareWorkPackageExport(PluginCall call) {
        String rawName = call.getString("fileName", "work.chaptale");
        String safeName = sanitizeFileName(rawName);
        Context appContext = getContext().getApplicationContext();
        ioExecutor.execute(() -> {
            try {
                File root = ensureWorkPackageDir(appContext);
                pruneStaleExports(root);
                File slot = new File(root, EXPORT_PREFIX + UUID.randomUUID());
                if (!slot.mkdirs()) {
                    throw new IOException("无法创建作品包导出临时目录");
                }
                File target = new File(slot, safeName);
                JSObject payload = new JSObject();
                payload.put("path", target.getAbsolutePath());
                payload.put("fileName", safeName);
                call.resolve(payload);
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "准备作品包导出路径失败", error);
            }
        });
    }

    /** 通过系统文档保存器把已导出的临时 .chaptale 文件保存到用户指定位置。 */
    @PluginMethod
    public void saveExportedWorkPackage(PluginCall call) {
        String rawPath = call.getString("path");
        String safeName = sanitizeFileName(call.getString("fileName", "work.chaptale"));
        try {
            File source = resolveTempWorkPackage(getContext().getApplicationContext(), rawPath);
            if (!source.isFile()) {
                call.reject("导出的临时作品包文件不存在");
                return;
            }
        } catch (IOException error) {
            call.reject(error.getMessage(), error);
            return;
        }

        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/octet-stream");
        intent.putExtra(Intent.EXTRA_TITLE, safeName);
        try {
            startActivityForResult(call, intent, "onSaveWorkPackageResult");
        } catch (ActivityNotFoundException error) {
            call.reject("当前设备缺少可用的系统文件保存器", error);
        }
    }

    @ActivityCallback
    private void onSaveWorkPackageResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        String rawPath = call.getString("path");
        Uri targetUri = result.getData().getData();
        Context appContext = getContext().getApplicationContext();
        ioExecutor.execute(() -> {
            try {
                File source = resolveTempWorkPackage(appContext, rawPath);
                if (!source.isFile()) {
                    throw new IOException("导出的临时作品包文件不存在");
                }
                ContentResolver resolver = appContext.getContentResolver();
                try (
                    InputStream input = new FileInputStream(source);
                    OutputStream output = openOutputStream(resolver, targetUri)
                ) {
                    if (output == null) {
                        throw new IOException("无法写入目标文件");
                    }
                    copyStream(input, output);
                    output.flush();
                }
                call.resolve(new JSObject().put("cancelled", false));
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "保存作品包失败", error);
            }
        });
    }

    /** 通过 FileProvider 调起 Android 系统分享面板发送临时 .chaptale 文件。 */
    @PluginMethod
    public void shareWorkPackage(PluginCall call) {
        String rawPath = call.getString("path");
        String title = call.getString("title", "分享作品包");
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("当前界面未就绪，无法调起系统分享");
            return;
        }
        try {
            Context appContext = getContext().getApplicationContext();
            File source = resolveTempWorkPackage(appContext, rawPath);
            if (!source.isFile()) {
                call.reject("导出的临时作品包文件不存在");
                return;
            }
            Uri uri = FileProvider.getUriForFile(appContext, appContext.getPackageName() + ".fileprovider", source);
            Intent shareIntent = new Intent(Intent.ACTION_SEND);
            shareIntent.setType("application/octet-stream");
            shareIntent.putExtra(Intent.EXTRA_STREAM, uri);
            shareIntent.putExtra(Intent.EXTRA_SUBJECT, title);
            shareIntent.setClipData(ClipData.newRawUri(title, uri));
            shareIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            Intent chooser = Intent.createChooser(shareIntent, title);
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            activity.runOnUiThread(() -> {
                try {
                    activity.startActivity(chooser);
                    call.resolve();
                } catch (ActivityNotFoundException error) {
                    call.reject("没有找到可接收该文件的应用", error);
                }
            });
        } catch (Exception error) {
            call.reject(error.getMessage() != null ? error.getMessage() : "调起系统分享失败", error);
        }
    }

    /** 清理缓存目录内的临时作品包文件；仅允许操作 work-packages 临时目录内路径。 */
    @PluginMethod
    public void discardTempWorkPackage(PluginCall call) {
        String rawPath = call.getString("path");
        if (rawPath == null || rawPath.isEmpty()) {
            call.resolve();
            return;
        }
        Context appContext = getContext().getApplicationContext();
        ioExecutor.execute(() -> {
            try {
                File root = ensureWorkPackageDir(appContext).getCanonicalFile();
                File target = resolveTempWorkPackage(appContext, rawPath);
                if (target.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    target.delete();
                }
                File parent = target.getParentFile();
                if (parent != null && !parent.equals(root) && parent.getName().startsWith(EXPORT_PREFIX)) {
                    deleteRecursively(parent);
                }
                call.resolve();
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "清理临时作品包失败", error);
            }
        });
    }

    private static File ensureWorkPackageDir(Context context) throws IOException {
        File dir = new File(context.getCacheDir(), WORK_PACKAGE_DIR);
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("无法创建作品包临时缓存目录");
        }
        return dir;
    }

    private static File resolveTempWorkPackage(Context context, String rawPath) throws IOException {
        if (rawPath == null || rawPath.trim().isEmpty()) {
            throw new IOException("临时作品包路径不能为空");
        }
        File root = ensureWorkPackageDir(context).getCanonicalFile();
        File target = new File(rawPath).getCanonicalFile();
        String rootPrefix = root.getPath() + File.separator;
        if (!target.getPath().startsWith(rootPrefix)) {
            throw new IOException("拒绝访问作品包缓存目录之外的路径");
        }
        return target;
    }

    private static void pruneStaleExports(File root) {
        File[] children = root.listFiles();
        if (children == null) return;
        long cutoff = System.currentTimeMillis() - STALE_EXPORT_MS;
        for (File child : children) {
            if (child.getName().startsWith(EXPORT_PREFIX) && child.lastModified() < cutoff) {
                deleteRecursively(child);
            }
        }
    }

    private static void deleteRecursively(File file) {
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursively(child);
                }
            }
        }
        //noinspection ResultOfMethodCallIgnored
        file.delete();
    }

    private static String sanitizeFileName(String rawName) {
        String base = rawName == null ? "" : rawName.trim();
        base = base.replaceAll("[\\\\/:*?\"<>|\\r\\n\\t]+", "_");
        base = base.replaceAll("^[.\\s]+|[.\\s]+$", "");
        if (base.isEmpty()) base = "work";
        if (!base.toLowerCase(Locale.ROOT).endsWith(".chaptale")) {
            base = base + ".chaptale";
        }
        return base;
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) {
                    String name = cursor.getString(index);
                    if (name != null && !name.trim().isEmpty()) return name.trim();
                }
            }
        } catch (Exception ignored) {
            // 部分第三方文档提供者不支持 DISPLAY_NAME 查询，回退默认文件名。
        }
        return "work.chaptale";
    }

    private static OutputStream openOutputStream(ContentResolver resolver, Uri uri) throws IOException {
        try {
            return resolver.openOutputStream(uri, "wt");
        } catch (IllegalArgumentException | UnsupportedOperationException ignored) {
            return resolver.openOutputStream(uri);
        }
    }

    private static void copyStream(InputStream input, OutputStream output) throws IOException {
        byte[] buffer = new byte[COPY_BUFFER_SIZE];
        int read;
        while ((read = input.read(buffer)) != -1) {
            output.write(buffer, 0, read);
        }
    }
}
