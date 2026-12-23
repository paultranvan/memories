package com.paultranvan.memories;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Parcelable;
import android.provider.OpenableColumns;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.List;

/**
 * Receives audio files shared from other apps (WhatsApp, Telegram, a recorder)
 * and hands their content:// addresses to the web app, which reads them
 * through Capacitor's local server: nothing is copied here.
 *
 * Only handleOnNewIntent is implemented: BridgeActivity.load() passes the
 * launching intent to it as well, so a second hook would deliver it twice.
 */
@CapacitorPlugin(name = "ShareTarget")
public class ShareTargetPlugin extends Plugin {

    static final String EVENT = "shared";
    private static final String HANDLED = "com.paultranvan.memories.SHARE_HANDLED";

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;
        // Reopened from the recent apps: the share was already offered.
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        if (intent.getBooleanExtra(HANDLED, false)) return;
        markHandled(intent);

        String intentType = intent.getType();
        String fallbackType = intentType != null && !intentType.contains("*") ? intentType : null;
        ContentResolver resolver = getContext().getContentResolver();
        JSArray files = new JSArray();
        for (Uri uri : streams(intent, action)) {
            if (!isForeignContent(uri)) continue;
            String type = null;
            try {
                type = resolver.getType(uri);
            } catch (RuntimeException ignored) {
                // Some providers refuse the query: fall back on the intent's type.
            }
            if (type == null) type = fallbackType;
            JSObject file = new JSObject();
            file.put("uri", uri.toString());
            file.put("name", displayName(resolver, uri));
            if (type != null) file.put("type", type);
            files.put(file);
        }
        if (files.length() == 0) return;
        JSObject data = new JSObject();
        data.put("files", files);
        // Kept until the web app adds its listener, which happens after the page loads.
        notifyListeners(EVENT, data, true);
    }

    /** Flags the intent, kept as the activity's own, so that a recreated activity does not offer it again. */
    private void markHandled(Intent intent) {
        intent.putExtra(HANDLED, true);
        Activity activity = getActivity();
        if (activity != null) activity.setIntent(intent);
    }

    /**
     * Only content:// addresses from another app: one served by this app's own
     * providers (its FileProvider) could point at its private files.
     */
    private boolean isForeignContent(Uri uri) {
        return uri != null && isForeignContent(uri.getScheme(), uri.getAuthority(), getContext().getPackageName());
    }

    /**
     * The rule itself, on plain strings so that it can be tested off a device.
     * Android resolves "userId@authority" to the provider named after the "@"
     * (ContentProvider.getAuthorityWithoutUserId), so a qualified authority
     * could reach this app's own provider: such addresses are refused, as is
     * any authority that is the app's package or starts with it.
     */
    static boolean isForeignContent(String scheme, String authority, String pkg) {
        if (!ContentResolver.SCHEME_CONTENT.equals(scheme)) return false;
        if (authority == null || authority.isEmpty() || authority.indexOf('@') >= 0) return false;
        return !authority.startsWith(pkg);
    }

    @SuppressWarnings("deprecation")
    private static List<Uri> streams(Intent intent, String action) {
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri uri = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                : (Uri) intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) uris.add(uri);
        } else {
            ArrayList<? extends Parcelable> list = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) {
                for (Parcelable p : list) if (p instanceof Uri) uris.add((Uri) p);
            }
        }
        return uris;
    }

    private static String displayName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0 && !cursor.isNull(index)) return cursor.getString(index);
            }
        } catch (RuntimeException ignored) {
            // No name: the last segment of the address stands in for it.
        }
        String last = uri.getLastPathSegment();
        return last != null ? last : "audio";
    }
}
