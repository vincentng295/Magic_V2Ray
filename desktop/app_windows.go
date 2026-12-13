// Windows: a WebView2 window. Requests for appOrigin are answered inside the process,
// so no TCP port is opened for the UI.
package main

import (
	"bytes"
	"flag"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"github.com/wailsapp/go-webview2/webviewloader"
)

const (
	appOrigin = "https://magicv2ray.invalid" // .invalid can never resolve on a network
	title     = "Magic V2Ray"

	wmDestroy, wmSize, wmClose, wmApp = 0x0002, 0x0005, 0x0010, 0x8000
)

var (
	user32        = syscall.NewLazyDLL("user32.dll")
	kernel32      = syscall.NewLazyDLL("kernel32.dll")
	pRegister     = user32.NewProc("RegisterClassExW")
	pCreate       = user32.NewProc("CreateWindowExW")
	pDefProc      = user32.NewProc("DefWindowProcW")
	pShow         = user32.NewProc("ShowWindow")
	pGetMessage   = user32.NewProc("GetMessageW")
	pTranslate    = user32.NewProc("TranslateMessage")
	pDispatch     = user32.NewProc("DispatchMessageW")
	pPost         = user32.NewProc("PostMessageW")
	pQuit         = user32.NewProc("PostQuitMessage")
	pDestroy      = user32.NewProc("DestroyWindow")
	pLoadIcon     = user32.NewProc("LoadIconW")
	pLoadCursor   = user32.NewProc("LoadCursorW")
	pFind         = user32.NewProc("FindWindowW")
	pForeground   = user32.NewProc("SetForegroundWindow")
	pMessageBox   = user32.NewProc("MessageBoxW")
	pModuleHandle = kernel32.NewProc("GetModuleHandleW")
	pCreateMutex  = kernel32.NewProc("CreateMutexW")

	view    *edge.Chromium
	hwnd    uintptr
	uiMu    sync.Mutex
	uiQueue []func()
)

type wndClassEx struct {
	size, style                        uint32
	wndProc                            uintptr
	clsExtra, wndExtra                 int32
	instance, icon, cursor, background uintptr
	menuName, className                *uint16
	iconSm                             uintptr
}

type winMsg struct {
	hwnd           uintptr
	message        uint32
	wParam, lParam uintptr
	time           uint32
	x, y           int32
}

func utf16(s string) *uint16 { p, _ := syscall.UTF16PtrFromString(s); return p }

func messageBox(s string) {
	pMessageBox.Call(0, uintptr(unsafe.Pointer(utf16(s))), uintptr(unsafe.Pointer(utf16(title))), 0x10)
}

var startInTray *bool

func frontFlags() { startInTray = flag.Bool("tray", false, "start hidden in the tray and reconnect") }

func fatal(v any) {
	if err, ok := v.(error); ok {
		messageBox(err.Error())
	}
	core.stop()
	os.Exit(1)
}

// onUI runs f on the window's thread; WebView2 objects may only be used there.
func onUI(f func()) {
	uiMu.Lock()
	uiQueue = append(uiQueue, f)
	uiMu.Unlock()
	pPost.Call(hwnd, wmApp, 0, 0)
}

func wndProc(h, m, w, l uintptr) uintptr {
	switch m {
	case wmSize:
		if view != nil {
			view.Resize()
		}
	case wmApp:
		uiMu.Lock()
		q := uiQueue
		uiQueue = nil
		uiMu.Unlock()
		for _, f := range q {
			f()
		}
		return 0
	case wmClose: // keep running in the tray
		pShow.Call(h, 0)
		return 0
	case wmTray:
		switch l {
		case 0x0202: // left button up
			showMainWindow()
		case 0x0205: // right button up
			trayMenu()
		}
		return 0
	case wmEndSession:
		if w != 0 {
			core.stop()
		}
	case wmDestroy:
		pQuit.Call(0)
		return 0
	}
	if taskbarCreated != 0 && uintptr(m) == taskbarCreated {
		tray(0) // Explorer restarted
	}
	r, _, _ := pDefProc.Call(h, m, w, l)
	return r
}

// serve turns a WebView2 request into an http.Request, runs it off the UI thread and hands back the answer.
func serve(handler http.Handler, req *edge.ICoreWebView2WebResourceRequest, args *edge.ICoreWebView2WebResourceRequestedEventArgs) {
	uri, err := req.GetUri()
	if err != nil || !strings.HasPrefix(uri, appOrigin+"/") {
		return
	}
	method, _ := req.GetMethod()
	var in []byte
	if method != http.MethodGet && method != http.MethodHead {
		if stream, err := req.GetContent(); err == nil && stream != nil {
			in, _ = io.ReadAll(io.LimitReader(stream, 8<<20))
			stream.Release()
		}
	}
	r, err := http.NewRequest(method, uri, bytes.NewReader(in))
	if err != nil {
		return
	}
	if headers, err := req.GetHeaders(); err == nil {
		for _, name := range []string{"Content-Type", "X-MV-CSRF"} {
			if v, err := headers.GetHeader(name); err == nil && v != "" {
				r.Header.Set(name, v)
			}
		}
		headers.Release()
	}
	deferral, err := args.GetDeferral()
	if err != nil {
		return
	}
	args.AddRef()
	go func() {
		rec := httptest.NewRecorder()
		if method != http.MethodGet && r.Header.Get("X-MV-CSRF") != csrf {
			rec.WriteHeader(http.StatusForbidden)
		} else {
			handler.ServeHTTP(rec, r)
		}
		onUI(func() {
			defer deferral.Complete()
			head := "Cache-Control: no-store"
			if t := rec.Header().Get("Content-Type"); t != "" {
				head += "\r\nContent-Type: " + t
			}
			res, err := view.Environment().CreateWebResourceResponse(nil, rec.Code, http.StatusText(rec.Code), head)
			if err != nil {
				return
			}
			defer res.Release()
			if err := res.PutByteContent(rec.Body.Bytes()); err == nil {
				args.PutResponse(res)
			}
		})
	}()
}

func run() {
	runtime.LockOSThread()
	// the third result of Call is GetLastError
	if _, _, e := pCreateMutex.Call(0, 0, uintptr(unsafe.Pointer(utf16("Local\\MagicV2RayPC")))); e == syscall.ERROR_ALREADY_EXISTS {
		if other, _, _ := pFind.Call(uintptr(unsafe.Pointer(utf16(title))), uintptr(unsafe.Pointer(utf16(title)))); other != 0 {
			pShow.Call(other, 5) // it may be hidden in the tray
			pShow.Call(other, 9)
			pForeground.Call(other)
			return
		}
	}
	if v, err := webviewloader.GetAvailableCoreWebView2BrowserVersionString(""); err != nil || v == "" {
		messageBox("Microsoft Edge WebView2 Runtime is required. The download page will open.")
		openBrowser("https://developer.microsoft.com/microsoft-edge/webview2/")
		return
	}

	instance, _, _ := pModuleHandle.Call(0)
	icon, _, _ := pLoadIcon.Call(instance, 1) // resource 1 of rsrc_windows_amd64.syso
	cursor, _, _ := pLoadCursor.Call(0, 32512)
	class := utf16(title) // the class name is what a second copy looks for
	wc := wndClassEx{wndProc: syscall.NewCallback(wndProc), instance: instance, icon: icon, iconSm: icon,
		cursor: cursor, background: 6, className: class}
	wc.size = uint32(unsafe.Sizeof(wc))
	pRegister.Call(uintptr(unsafe.Pointer(&wc)))
	const overlapped, useDefault = 0x00CF0000, 0x80000000
	hwnd, _, _ = pCreate.Call(0, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(class)), overlapped,
		useDefault, useDefault, 1100, 800, 0, 0, instance, 0)
	if hwnd == 0 {
		messageBox("Cannot create the window.")
		return
	}
	trayIcon = icon
	taskbarCreated, _, _ = pRegisterMsg.Call(uintptr(unsafe.Pointer(utf16("TaskbarCreated"))))
	tray(0)
	defer tray(2)
	if *startInTray {
		if _, err := os.Stat(marker()); err == nil {
			go func() {
				// the network may not be ready right after logon
				for i := 0; i < 12 && physicalIface() == ""; i++ {
					time.Sleep(5 * time.Second)
				}
				if err := startByUser(); err != nil {
					messageBox(err.Error())
				}
			}()
		}
	} else {
		pShow.Call(hwnd, 5)
	}

	handler := appHandler()
	view = edge.NewChromium()
	view.DataPath = filepath.Join(dataDir, "webview2")
	view.WebResourceRequestedCallback = func(req *edge.ICoreWebView2WebResourceRequest, args *edge.ICoreWebView2WebResourceRequestedEventArgs) {
		serve(handler, req, args)
	}
	view.SetPermission(edge.CoreWebView2PermissionKindClipboardRead, edge.CoreWebView2PermissionStateAllow)
	view.Embed(hwnd)
	view.Resize()
	view.AddWebResourceRequestedFilter(appOrigin+"/*", edge.COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL)
	view.Navigate(appOrigin + "/index.html")

	var m winMsg
	for {
		r, _, _ := pGetMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 {
			break
		}
		pTranslate.Call(uintptr(unsafe.Pointer(&m)))
		pDispatch.Call(uintptr(unsafe.Pointer(&m)))
	}
	core.stop()
}
