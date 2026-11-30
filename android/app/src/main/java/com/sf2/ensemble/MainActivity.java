package com.sf2.ensemble;

import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.webkit.WebView;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.sf2ensemble.midi.MidiBridgePlugin;
import com.sf2ensemble.synth.SynthBridgePlugin;

public class MainActivity extends BridgeActivity {

    private boolean pianoJsAttached = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(MidiBridgePlugin.class);
        registerPlugin(SynthBridgePlugin.class);
        super.onCreate(savedInstanceState);
        getWindow().getDecorView().setBackgroundColor(Color.parseColor("#0e1116"));
        applyImmersive();
        tintWebViewBackground();
        installMidiHidKeyHooks();
    }

    @Override
    public void onStart() {
        super.onStart();
        attachPianoJsBridge();
        tintWebViewBackground();
    }

    @Override
    public void onResume() {
        super.onResume();
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        dispatchWebLifecycle("sf2-app-foreground");
        attachPianoJsBridge();
        tintWebViewBackground();
        installMidiHidKeyHooks();
        MidiBridgePlugin plugin = MidiBridgePlugin.getInstance();
        if (plugin != null) plugin.scanHidMidiControllers();
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        MidiBridgePlugin plugin = MidiBridgePlugin.getInstance();
        if (plugin != null && plugin.handleHostKeyEvent(event)) return true;
        return super.dispatchKeyEvent(event);
    }

    @Override
    public boolean onGenericMotionEvent(MotionEvent event) {
        MidiBridgePlugin plugin = MidiBridgePlugin.getInstance();
        if (plugin != null && plugin.handleHostMotionEvent(event)) return true;
        return super.onGenericMotionEvent(event);
    }

    @Override
    public void onPause() {
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        dispatchWebLifecycle("sf2-app-background");
        super.onPause();
    }

    private void dispatchWebLifecycle(String eventName) {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        String js = "window.dispatchEvent(new Event('" + eventName + "'));";
        webView.post(() -> webView.evaluateJavascript(js, null));
    }

    /** 屏幕钢琴：WebView JavascriptInterface → nativeNoteOn/Off */
    private void attachPianoJsBridge() {
        if (pianoJsAttached || getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView == null) return;
        webView.addJavascriptInterface(new PianoJsBridge(), "Sf2PianoNative");
        webView.setOnKeyListener((v, keyCode, event) -> {
            MidiBridgePlugin plugin = MidiBridgePlugin.getInstance();
            return plugin != null && plugin.handleHostKeyEvent(event);
        });
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            View.OnUnhandledKeyEventListener l = (v, event) -> {
                MidiBridgePlugin plugin = MidiBridgePlugin.getInstance();
                return plugin != null && plugin.handleHostKeyEvent(event);
            };
            webView.addOnUnhandledKeyEventListener(l);
            View decor = getWindow() != null ? getWindow().getDecorView() : null;
            if (decor != null) decor.addOnUnhandledKeyEventListener(l);
        }
        pianoJsAttached = true;
    }

    /** 在 Window 回调链最前拦截外接 HID 琴键（Capacitor WebView 常会吃掉 KeyEvent） */
    private void installMidiHidKeyHooks() {
        final Window win = getWindow();
        if (win == null) return;
        final Window.Callback prior = win.getCallback();
        if (prior instanceof MidiHidWindowCallback) return;
        win.setCallback(new MidiHidWindowCallback(prior));
    }

    private final class MidiHidWindowCallback implements Window.Callback {
        private final Window.Callback delegate;

        MidiHidWindowCallback(Window.Callback delegate) {
            this.delegate = delegate;
        }

        @Override
        public boolean dispatchKeyEvent(KeyEvent event) {
            MidiBridgePlugin plugin = MidiBridgePlugin.getInstance();
            if (plugin != null && plugin.handleHostKeyEvent(event)) return true;
            return delegate != null && delegate.dispatchKeyEvent(event);
        }

        @Override
        public boolean dispatchKeyShortcutEvent(KeyEvent event) {
            MidiBridgePlugin plugin = MidiBridgePlugin.getInstance();
            if (plugin != null && plugin.handleHostKeyEvent(event)) return true;
            return delegate != null && delegate.dispatchKeyShortcutEvent(event);
        }

        @Override
        public boolean dispatchTouchEvent(android.view.MotionEvent event) {
            return delegate != null && delegate.dispatchTouchEvent(event);
        }

        @Override
        public boolean dispatchTrackballEvent(android.view.MotionEvent event) {
            return delegate != null && delegate.dispatchTrackballEvent(event);
        }

        @Override
        public boolean dispatchGenericMotionEvent(MotionEvent event) {
            MidiBridgePlugin plugin = MidiBridgePlugin.getInstance();
            if (plugin != null && plugin.handleHostMotionEvent(event)) return true;
            return delegate != null && delegate.dispatchGenericMotionEvent(event);
        }

        @Override
        public boolean dispatchPopulateAccessibilityEvent(android.view.accessibility.AccessibilityEvent event) {
            return delegate != null && delegate.dispatchPopulateAccessibilityEvent(event);
        }

        @Override
        public android.view.View onCreatePanelView(int featureId) {
            return delegate != null ? delegate.onCreatePanelView(featureId) : null;
        }

        @Override
        public boolean onCreatePanelMenu(int featureId, android.view.Menu menu) {
            return delegate != null && delegate.onCreatePanelMenu(featureId, menu);
        }

        @Override
        public boolean onPreparePanel(int featureId, View view, android.view.Menu menu) {
            return delegate != null && delegate.onPreparePanel(featureId, view, menu);
        }

        @Override
        public boolean onMenuOpened(int featureId, android.view.Menu menu) {
            return delegate != null && delegate.onMenuOpened(featureId, menu);
        }

        @Override
        public boolean onMenuItemSelected(int featureId, android.view.MenuItem item) {
            return delegate != null && delegate.onMenuItemSelected(featureId, item);
        }

        @Override
        public void onWindowAttributesChanged(android.view.WindowManager.LayoutParams attrs) {
            if (delegate != null) delegate.onWindowAttributesChanged(attrs);
        }

        @Override
        public void onContentChanged() {
            if (delegate != null) delegate.onContentChanged();
        }

        @Override
        public void onWindowFocusChanged(boolean hasFocus) {
            if (delegate != null) delegate.onWindowFocusChanged(hasFocus);
        }

        @Override
        public void onAttachedToWindow() {
            if (delegate != null) delegate.onAttachedToWindow();
        }

        @Override
        public void onDetachedFromWindow() {
            if (delegate != null) delegate.onDetachedFromWindow();
        }

        @Override
        public void onPanelClosed(int featureId, android.view.Menu menu) {
            if (delegate != null) delegate.onPanelClosed(featureId, menu);
        }

        @Override
        public boolean onSearchRequested() {
            return delegate != null && delegate.onSearchRequested();
        }

        @Override
        public boolean onSearchRequested(android.view.SearchEvent searchEvent) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && delegate != null) {
                return delegate.onSearchRequested(searchEvent);
            }
            return false;
        }

        @Override
        public android.view.ActionMode onWindowStartingActionMode(android.view.ActionMode.Callback callback) {
            return delegate != null ? delegate.onWindowStartingActionMode(callback) : null;
        }

        @Override
        public android.view.ActionMode onWindowStartingActionMode(
                android.view.ActionMode.Callback callback, int type) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && delegate != null) {
                return delegate.onWindowStartingActionMode(callback, type);
            }
            return null;
        }

        @Override
        public void onActionModeStarted(android.view.ActionMode mode) {
            if (delegate != null) delegate.onActionModeStarted(mode);
        }

        @Override
        public void onActionModeFinished(android.view.ActionMode mode) {
            if (delegate != null) delegate.onActionModeFinished(mode);
        }
    }

    /** WebView 默认白底，在 HTML/CSS 就绪前会闪白屏 */
    private void tintWebViewBackground() {
        if (getBridge() == null) return;
        WebView webView = getBridge().getWebView();
        if (webView != null) {
            webView.setBackgroundColor(Color.parseColor("#0e1116"));
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) applyImmersive();
    }

    /** 全屏沉浸：内容延伸到状态栏/导航栏，手势边缘唤出系统栏 */
    private void applyImmersive() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            getWindow().getAttributes().layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
        WindowInsetsControllerCompat ctrl =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (ctrl == null) return;
        ctrl.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        ctrl.hide(WindowInsetsCompat.Type.statusBars() | WindowInsetsCompat.Type.navigationBars());
    }
}
