package com.paultranvan.memories;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ShareTargetPluginTest {

    private static final String PKG = "com.paultranvan.memories";

    @Test
    public void acceptsAnotherAppsProvider() {
        assertTrue(ShareTargetPlugin.isForeignContent("content", "com.whatsapp.provider.media", PKG));
    }

    @Test
    public void refusesTheAppsOwnProviders() {
        assertFalse(ShareTargetPlugin.isForeignContent("content", PKG, PKG));
        assertFalse(ShareTargetPlugin.isForeignContent("content", PKG + ".fileprovider", PKG));
    }

    @Test
    public void refusesUserQualifiedAuthorities() {
        // Android drops "0@" and resolves the app's own FileProvider.
        assertFalse(ShareTargetPlugin.isForeignContent("content", "0@" + PKG + ".fileprovider", PKG));
        assertFalse(ShareTargetPlugin.isForeignContent("content", "10@com.whatsapp.provider.media", PKG));
    }

    @Test
    public void refusesOtherSchemesAndMissingAuthorities() {
        assertFalse(ShareTargetPlugin.isForeignContent("file", "", PKG));
        assertFalse(ShareTargetPlugin.isForeignContent("https", "example.test", PKG));
        assertFalse(ShareTargetPlugin.isForeignContent(null, "com.whatsapp.provider.media", PKG));
        assertFalse(ShareTargetPlugin.isForeignContent("content", null, PKG));
        assertFalse(ShareTargetPlugin.isForeignContent("content", "", PKG));
    }
}
