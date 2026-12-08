// macOS half of the player: a CAOpenGLLayer fed by the libmpv render API, put below the WKWebView
// of the app window. libmpv is loaded at run time, so its functions arrive as pointers.
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>
#import <OpenGL/OpenGL.h>
#import <OpenGL/gl3.h>
#include <dlfcn.h>
#include <stdatomic.h>

// mpv_render_param and the OpenGL structures of mpv/render_gl.h.
typedef struct {
	int kind;
	void *data;
} RenderParam;
typedef struct {
	void *(*get_proc)(void *context, const char *name);
	void *context;
} GlInit;
typedef struct {
	int fbo, width, height, internal_format;
} GlFbo;
enum { PARAM_API_TYPE = 1, PARAM_OPENGL_INIT = 2, PARAM_OPENGL_FBO = 3, PARAM_FLIP_Y = 4, PARAM_BLOCK_FOR_TARGET_TIME = 12, UPDATE_FRAME = 1 };

typedef struct {
	void *mpv;
	int (*create)(void **context, void *mpv, RenderParam *parameters);
	int (*render)(void *context, RenderParam *parameters);
	uint64_t (*update)(void *context);
	void (*report_swap)(void *context);
	void (*ready)(void *user);
	void *user;
} PlayerApi;

static PlayerApi g_api;
static void *g_render;
static CAOpenGLLayer *g_layer;
static dispatch_queue_t g_queue;
static CVDisplayLinkRef g_link;
static atomic_bool g_busy;

// One display of the layer on the serial render queue: canDraw and draw run there, so update and render share a thread.
static void display_layer(void) {
	dispatch_async(g_queue, ^{
		[CATransaction begin];
		[g_layer display];
		[CATransaction commit];
		[CATransaction flush];
		atomic_store(&g_busy, false);
	});
}

// Paced by the display: each refresh asks mpv whether a frame is due. At most one display is queued,
// so a slow frame never builds a backlog.
static CVReturn on_vsync(CVDisplayLinkRef link, const CVTimeStamp *now, const CVTimeStamp *output, CVOptionFlags in, CVOptionFlags *out, void *context) {
	(void)link, (void)now, (void)output, (void)in, (void)out, (void)context;
	if (!atomic_exchange(&g_busy, true)) display_layer();
	return kCVReturnSuccess;
}

static void *get_proc(void *context, const char *name) {
	(void)context;
	static void *library;
	if (!library) library = dlopen("/System/Library/Frameworks/OpenGL.framework/OpenGL", RTLD_LAZY);
	return dlsym(library, name);
}

// With LIBERSHARE_PLAYER_TRACE: once a second, how many pictures were drawn and the colour in the middle of
// the last one. It tells a real picture from an empty layer where no screenshot can be taken.
static void trace_picture(int width, int height) {
	static int traced = -1, drawn;
	static CFAbsoluteTime since;
	if (traced < 0) {
		traced = getenv("LIBERSHARE_PLAYER_TRACE") != NULL;
		since = CFAbsoluteTimeGetCurrent();
	}
	if (!traced) return;
	drawn++;
	CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
	if (now - since < 1) return;
	unsigned char pixel[4] = {0};
	glReadPixels(width / 2, height / 2, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, pixel);
	fprintf(stderr, "[player] drew %d pictures in %.1f s at %dx%d, the middle is rgb(%d, %d, %d)\n", drawn, now - since, width, height, pixel[0], pixel[1], pixel[2]);
	drawn = 0;
	since = now;
}

@interface PlayerLayer : CAOpenGLLayer
@end

@implementation PlayerLayer
- (CGLPixelFormatObj)copyCGLPixelFormatForDisplayMask:(uint32_t)mask {
	CGLPixelFormatAttribute attributes[] = {kCGLPFAOpenGLProfile, (CGLPixelFormatAttribute)kCGLOGLPVersion_3_2_Core, kCGLPFAAccelerated, kCGLPFADoubleBuffer, kCGLPFAColorSize, (CGLPixelFormatAttribute)24, (CGLPixelFormatAttribute)0};
	CGLPixelFormatObj format = NULL;
	GLint count = 0;
	CGLChoosePixelFormat(attributes, &format, &count);
	return format;
}
- (CGLContextObj)copyCGLContextForPixelFormat:(CGLPixelFormatObj)format {
	CGLContextObj context = [super copyCGLContextForPixelFormat:format];
	CGLSetCurrentContext(context);
	GlInit init = {get_proc, NULL};
	RenderParam parameters[] = {{PARAM_API_TYPE, "opengl"}, {PARAM_OPENGL_INIT, &init}, {0, NULL}};
	if (g_api.create(&g_render, g_api.mpv, parameters) < 0) {
		g_render = NULL;
		return context;
	}
	CVDisplayLinkCreateWithActiveCGDisplays(&g_link);
	CVDisplayLinkSetOutputCallback(g_link, on_vsync, NULL);
	CVDisplayLinkStart(g_link);
	// mpv can draw from here on: a file opened earlier would have found no place for its picture.
	g_api.ready(g_api.user);
	return context;
}
- (BOOL)canDrawInCGLContext:(CGLContextObj)context pixelFormat:(CGLPixelFormatObj)format forLayerTime:(CFTimeInterval)time displayTime:(const CVTimeStamp *)stamp {
	return g_render != NULL && (g_api.update(g_render) & UPDATE_FRAME);
}
- (void)drawInCGLContext:(CGLContextObj)context pixelFormat:(CGLPixelFormatObj)format forLayerTime:(CFTimeInterval)time displayTime:(const CVTimeStamp *)stamp {
	GLint fbo = 0, viewport[4] = {0};
	glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, &fbo);
	glGetIntegerv(GL_VIEWPORT, viewport);
	GlFbo target = {fbo, viewport[2], viewport[3], 0};
	// The display link already paces the frames, so render does not wait for the frame's time itself.
	int flip = 1, block = 0;
	RenderParam parameters[] = {{PARAM_OPENGL_FBO, &target}, {PARAM_FLIP_Y, &flip}, {PARAM_BLOCK_FOR_TARGET_TIME, &block}, {0, NULL}};
	g_api.render(g_render, parameters);
	trace_picture(viewport[2], viewport[3]);
	glFlush();
	g_api.report_swap(g_render);
}
@end

static WKWebView *find_webview(NSView *view) {
	if ([view isKindOfClass:[WKWebView class]]) return (WKWebView *)view;
	for (NSView *child in view.subviews) {
		WKWebView *found = find_webview(child);
		if (found) return found;
	}
	return nil;
}

// Put the video view below the web view of the window. Returns -1 when the window has no web view.
int player_macos_attach(void *nswindow, const PlayerApi *api) {
	NSWindow *window = (__bridge NSWindow *)nswindow;
	NSView *content = window.contentView;
	WKWebView *web = find_webview(content);
	if (!web) return -1;
	g_api = *api;
	// The page decides what is see-through; the web view itself must not paint a background behind it.
	[web setValue:@NO forKey:@"drawsBackground"];
	NSView *host = web.superview ?: content;
	NSView *video = [[NSView alloc] initWithFrame:host.bounds];
	video.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
	PlayerLayer *layer = [PlayerLayer layer];
	layer.asynchronous = NO;
	layer.backgroundColor = CGColorGetConstantColor(kCGColorBlack);
	g_layer = layer;
	g_queue = dispatch_queue_create("player.render", DISPATCH_QUEUE_SERIAL);
	video.layer = layer;
	video.wantsLayer = YES;
	[host addSubview:video positioned:NSWindowBelow relativeTo:web];
	atomic_store(&g_busy, true);
	// The first display creates the OpenGL context and, in it, mpv's render context.
	display_layer();
	return 0;
}
