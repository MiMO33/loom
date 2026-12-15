//go:build darwin

package gui

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

static int windowOpen(void *win) {
	NSWindow *w = (NSWindow *)win;
	return w.isVisible && !w.isMiniaturized;
}

static void activateApp(void) {
	[NSApp activateIgnoringOtherApps:YES];
}

static void setPageZoom(void *w, double z) {
	NSWindow *win = (NSWindow *)w;
	dispatch_async(dispatch_get_main_queue(), ^{
		if (![win respondsToSelector:@selector(webView)]) return;
		id web = [win performSelector:@selector(webView)];
		if (![web isKindOfClass:[WKWebView class]]) return;
		if (@available(macOS 11.0, *)) {
			((WKWebView *)web).pageZoom = z;
		}
	});
}
*/
import "C"

import "github.com/wailsapp/wails/v3/pkg/application"

func windowOpen(w *application.WebviewWindow) bool {
	p := w.NativeWindow()
	return p != nil && C.windowOpen(p) != 0
}

func activateApp() { C.activateApp() }

func setWindowZoom(w *application.WebviewWindow, percent int) {
	if w == nil {
		return
	}
	z := float64(percent) / 100.0
	if z < 1.0 || z > 2.0 {
		z = 1.0
	}
	application.InvokeSync(func() {
		if p := w.NativeWindow(); p != nil {
			C.setPageZoom(p, C.double(z))
		}
	})
}
