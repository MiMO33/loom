//go:build darwin

package gui

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <objc/runtime.h>

static void runJSAlert(id self, SEL _cmd, WKWebView *webView, NSString *message, WKFrameInfo *frame, void (^completionHandler)(void)) {
	NSAlert *alert = [[[NSAlert alloc] init] autorelease];
	alert.messageText = message ?: @"";
	[alert addButtonWithTitle:@"好"];
	NSWindow *w = webView.window;
	if (w != nil) {
		[alert beginSheetModalForWindow:w completionHandler:^(NSModalResponse returnCode) {
			completionHandler();
		}];
	} else {
		[alert runModal];
		completionHandler();
	}
}

static void runJSConfirm(id self, SEL _cmd, WKWebView *webView, NSString *message, WKFrameInfo *frame, void (^completionHandler)(BOOL)) {
	NSAlert *alert = [[[NSAlert alloc] init] autorelease];
	alert.messageText = message ?: @"";
	[alert addButtonWithTitle:@"确认"];
	[alert addButtonWithTitle:@"取消"];
	NSWindow *w = webView.window;
	if (w != nil) {
		[alert beginSheetModalForWindow:w completionHandler:^(NSModalResponse returnCode) {
			completionHandler(returnCode == NSAlertFirstButtonReturn);
		}];
	} else {
		NSModalResponse returnCode = [alert runModal];
		completionHandler(returnCode == NSAlertFirstButtonReturn);
	}
}

static WKWebView *findWKWebViewInView(NSView *view) {
	if (view == nil) return nil;
	if ([view isKindOfClass:[WKWebView class]]) {
		return (WKWebView *)view;
	}
	for (NSView *sub in view.subviews) {
		WKWebView *found = findWKWebViewInView(sub);
		if (found != nil) return found;
	}
	return nil;
}

static WKWebView *findPanelWebView(NSWindow *w) {
	if (w == nil) return nil;
	if ([w respondsToSelector:@selector(webView)]) {
		id web = [w performSelector:@selector(webView)];
		if ([web isKindOfClass:[WKWebView class]]) {
			return (WKWebView *)web;
		}
	}
	return findWKWebViewInView(w.contentView);
}

static WKWebView *openNewTabInBrowser(id self, SEL _cmd, WKWebView *webView, WKWebViewConfiguration *configuration, WKNavigationAction *navigationAction, WKWindowFeatures *windowFeatures) {
	NSURL *url = navigationAction.request.URL;
	if (url != nil) {
		NSString *scheme = url.scheme.lowercaseString;
		if ([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"]) {
			[[NSWorkspace sharedWorkspace] openURL:url];
			// 打开外部链接后收起 AlwaysOnTop 面板，避免遮挡浏览器窗口。
			NSWindow *win = webView.window;
			if (win != nil) {
				[win orderOut:nil];
			}
		}
	}
	return nil;
}

static void setupPanelWebView(void *p) {
	NSWindow *w = (NSWindow *)p;
	if (w == nil) return;
	id d = w.delegate;
	if (d == nil) return;
	Class cls = [d class];
	SEL alertSel = @selector(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:);
	if (![d respondsToSelector:alertSel])
		class_addMethod(cls, alertSel, (IMP)runJSAlert, protocol_getMethodDescription(@protocol(WKUIDelegate), alertSel, NO, YES).types);
	SEL confirmSel = @selector(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:);
	if (![d respondsToSelector:confirmSel])
		class_addMethod(cls, confirmSel, (IMP)runJSConfirm, protocol_getMethodDescription(@protocol(WKUIDelegate), confirmSel, NO, YES).types);
	SEL createSel = @selector(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:);
	if (![d respondsToSelector:createSel])
		class_addMethod(cls, createSel, (IMP)openNewTabInBrowser, protocol_getMethodDescription(@protocol(WKUIDelegate), createSel, NO, YES).types);

	// WebKit 在设置 UIDelegate 时会缓存 respondsToSelector 位图，动态添加方法后必须重设 UIDelegate 强制刷新。
	WKWebView *wv = findPanelWebView(w);
	if (wv != nil) {
		wv.UIDelegate = nil;
		wv.UIDelegate = d;
	}
}
*/
import "C"

import "github.com/wailsapp/wails/v3/pkg/application"

func configurePanelWebView(w *application.WebviewWindow) {
	if w == nil {
		return
	}
	application.InvokeSync(func() {
		if p := w.NativeWindow(); p != nil {
			C.setupPanelWebView(p)
		}
	})
}
