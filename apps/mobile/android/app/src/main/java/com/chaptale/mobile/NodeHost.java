package com.chaptale.mobile;

import android.content.Context;
import android.content.res.AssetManager;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * 应用进程内的 Node 宿主。一个进程只启动一次 Node，Activity 重建时沿用；
 * 与 Node 之间用一对 Unix 套接字收发，每行一个 JSON 包。
 */
final class NodeHost {

    interface Listener {
        void onPacket(String line);
    }

    /** Node 需要的栈比 Java 线程默认的 1 MB 大。 */
    private static final long STACK_BYTES = 8L << 20;

    private static NodeHost instance;

    private final Context context;
    private final List<Consumer<String>> waiting = new ArrayList<>();
    private ParcelFileDescriptor channel;
    private OutputStream output;
    private volatile Listener listener;
    /** 启动结果：null 表示还在启动，空串表示就绪，其余是失败原因。 */
    private String outcome;

    static synchronized NodeHost start(Context context) {
        if (instance == null) {
            instance = new NodeHost(context);
            new Thread(null, instance::run, "node-host", STACK_BYTES).start();
        }
        return instance;
    }

    private NodeHost(Context context) {
        this.context = context;
    }

    void setListener(Listener listener) {
        this.listener = listener;
    }

    /** 启动有结果时回调一次：就绪传 null，失败传原因。 */
    synchronized void whenStarted(Consumer<String> callback) {
        if (outcome == null) waiting.add(callback);
        else callback.accept(outcome.isEmpty() ? null : outcome);
    }

    synchronized void send(String line) {
        try {
            output.write((line + "\n").getBytes(StandardCharsets.UTF_8));
        } catch (IOException error) {
            throw new IllegalStateException("Node 宿主的连接已断开", error);
        }
    }

    private synchronized void settle(String result) {
        if (outcome != null) return;
        outcome = result;
        for (Consumer<String> callback : waiting) callback.accept(result.isEmpty() ? null : result);
        waiting.clear();
    }

    private void run() {
        File files = context.getFilesDir();
        File runtime = new File(files, "host");
        int descriptor;
        try {
            install(runtime);
            ParcelFileDescriptor[] pair = ParcelFileDescriptor.createSocketPair();
            channel = pair[0];
            synchronized (this) {
                output = new FileOutputStream(channel.getFileDescriptor());
            }
            descriptor = pair[1].detachFd();
            redirectOutput(new File(files, "host.log"));
            Os.setenv("HOME", files.getPath(), true);
            Os.setenv("TMPDIR", context.getCacheDir().getPath(), true);
        } catch (IOException | ErrnoException error) {
            settle("应用宿主启动失败：" + error.getMessage());
            return;
        }
        new Thread(this::read, "node-host-reader").start();
        System.loadLibrary("chaptale_host");
        run(new String[] { "node", new File(runtime, "main.mjs").getPath(), String.valueOf(descriptor), files.getPath() });
        // Node 退出后不能在原进程重启；应用一起退出，下次打开走同一条恢复路径。
        Process.killProcess(Process.myPid());
    }

    private void read() {
        try (
            BufferedReader reader = new BufferedReader(
                new InputStreamReader(new FileInputStream(channel.getFileDescriptor()), StandardCharsets.UTF_8)
            )
        ) {
            for (String line = reader.readLine(); line != null; line = reader.readLine()) {
                observeStart(line);
                Listener current = listener;
                if (current != null) current.onPacket(line);
            }
        } catch (IOException | JSONException error) {
            settle("应用宿主启动失败：" + error.getMessage());
        }
    }

    /** 只在启动有结果前解析包，用来记住 ready 或 failed；之后的包原样转给界面。 */
    private synchronized void observeStart(String line) throws JSONException {
        if (outcome != null) return;
        JSONObject packet = new JSONObject(line);
        String type = packet.getString("type");
        if (type.equals("ready")) settle("");
        else if (type.equals("failed")) settle(packet.getString("error"));
    }

    /** 宿主脚本每次启动都从安装包取出；依赖只在安装包里的版本变化后重新解压。 */
    private void install(File runtime) throws IOException {
        AssetManager assets = context.getAssets();
        File stamp = new File(runtime, "stamp");
        String packaged = text(assets.open("host/stamp"));
        if (!stamp.isFile() || !packaged.equals(text(new FileInputStream(stamp)))) {
            delete(runtime);
            unzip(assets.open("host/node_modules.zip"), runtime);
            Files.write(stamp.toPath(), packaged.getBytes(StandardCharsets.UTF_8));
        }
        try (InputStream script = assets.open("host/main.mjs")) {
            Files.copy(script, new File(runtime, "main.mjs").toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private static String text(InputStream input) throws IOException {
        try (InputStream stream = input) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            for (int count = stream.read(buffer); count >= 0; count = stream.read(buffer)) bytes.write(buffer, 0, count);
            return bytes.toString("UTF-8");
        }
    }

    private static void unzip(InputStream input, File target) throws IOException {
        try (ZipInputStream zip = new ZipInputStream(input)) {
            for (ZipEntry entry = zip.getNextEntry(); entry != null; entry = zip.getNextEntry()) {
                if (entry.isDirectory()) continue;
                File file = new File(target, entry.getName());
                file.getParentFile().mkdirs();
                Files.copy(zip, file.toPath());
            }
        }
    }

    private static void delete(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) delete(child);
        file.delete();
    }

    /** 整个进程（含 Node 与 WebView）的标准输出与错误写进日志文件；上一次的日志留一份，供崩溃后查看。 */
    private static void redirectOutput(File log) throws IOException, ErrnoException {
        if (log.isFile()) {
            Files.move(log.toPath(), new File(log.getPath() + ".previous").toPath(), StandardCopyOption.REPLACE_EXISTING);
        }
        FileDescriptor file = Os.open(
            log.getPath(),
            OsConstants.O_CREAT | OsConstants.O_WRONLY | OsConstants.O_APPEND,
            0600
        );
        Os.dup2(file, OsConstants.STDOUT_FILENO);
        Os.dup2(file, OsConstants.STDERR_FILENO);
        Os.close(file);
    }

    private static native int run(String[] arguments);
}
