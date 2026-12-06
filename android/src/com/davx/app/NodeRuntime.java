package com.davx.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;

/** Runs the bundled DavX Node.js server inside the app process on 127.0.0.1. */
public final class NodeRuntime {
    private static final String TAG = "DAVX-NODE";
    private static final String ASSET_ROOT = "nodejs-project";
    private static final String PREFS = "davx_node_runtime";
    private static final Object LOCK = new Object();
    private static Thread worker;

    static {
        System.loadLibrary("node");
        System.loadLibrary("node_runtime");
    }

    private NodeRuntime() {}

    private static native int startNode(String script, String projectDir, String dataDir, String cacheDir);

    public static void start(final Context ctx) {
        synchronized (LOCK) {
            if (worker != null) return;
            final Context app = ctx.getApplicationContext();
            worker = new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        File project = new File(app.getFilesDir(), "nodejs-project");
                        File data = new File(app.getFilesDir(), "davx-data");
                        if (!data.exists()) data.mkdirs();
                        syncAssets(app, project);
                        File script = new File(project, "main.mjs");
                        if (!script.isFile()) {
                            Log.e(TAG, "main.mjs missing after asset sync");
                            return;
                        }
                        int code = startNode(script.getAbsolutePath(), project.getAbsolutePath(),
                                data.getAbsolutePath(), app.getCacheDir().getAbsolutePath());
                        Log.i(TAG, "node exited with " + code);
                    } catch (Throwable t) {
                        Log.e(TAG, "node start failed", t);
                    }
                }
            }, "davx-node");
            worker.start();
        }
    }

    private static void syncAssets(Context ctx, File project) throws IOException {
        int version;
        try {
            PackageInfo pi = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            version = pi.versionCode;
        } catch (Throwable t) {
            version = 0;
        }
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        boolean current = sp.getInt("assets_version", -1) == version
                && new File(project, "main.mjs").isFile();
        if (current) return;

        deleteRecursive(project);
        project.mkdirs();
        copyAssetDir(ctx, ASSET_ROOT, project);
        sp.edit().putInt("assets_version", version).apply();
        Log.i(TAG, "node assets synced for version " + version);
    }

    private static void copyAssetDir(Context ctx, String assetPath, File dest) throws IOException {
        String[] children = ctx.getAssets().list(assetPath);
        if (children == null || children.length == 0) {
            copyAssetFile(ctx, assetPath, dest);
            return;
        }
        if (!dest.exists() && !dest.mkdirs()) throw new IOException("mkdir " + dest);
        for (String child : children) {
            copyAssetDir(ctx, assetPath + "/" + child, new File(dest, child));
        }
    }

    private static void copyAssetFile(Context ctx, String assetPath, File dest) throws IOException {
        File parent = dest.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) throw new IOException("mkdir " + parent);
        InputStream in = ctx.getAssets().open(assetPath);
        FileOutputStream out = new FileOutputStream(dest);
        try {
            byte[] buf = new byte[32768];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        } finally {
            try { in.close(); } catch (Throwable ignored) {}
            try { out.close(); } catch (Throwable ignored) {}
        }
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) {
            for (File k : kids) deleteRecursive(k);
        }
        f.delete();
    }
}
