// macOS half of the player: a CAOpenGLLayer fed by the libmpv render API, put below the WKWebView
// of the app window. libmpv is loaded at run time, so its functions arrive as pointers.
#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <WebKit/WebKit.h>
#import <OpenGL/OpenGL.h>
#import <OpenGL/gl3.h>
#include <dlfcn.h>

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
enum { PARAM_API_TYPE = 1, PARAM_OPENGL_INIT = 2, PARAM_OPENGL_FBO = 3, PARAM_FLIP_Y = 4, PARAM_BLOCK_FOR_TARGET_TIME = 12, PARAM_SKIP_RENDERING = 13, UPDATE_FRAME = 1 };

typedef struct {
	void *mpv;
	int (*create)(void **context, void *mpv, RenderParam *parameters);
	int (*render)(void *context, RenderParam *parameters);
	void (*on_update)(void *context, void (*callback)(void *user), void *user);
	uint64_t (*update)(void *context);
	void (*report_swap)(void *context);
	void (*ready)(void *user);
	void *user;
} PlayerApi;

static PlayerApi g_api;
static void *g_render;
static CAOpenGLLayer *g_layer;
static CGLContextObj g_context;
static dispatch_queue_t g_queue;
// Set by the draw of the layer; read on the same render queue.
static bool g_drawn;

static void *get_proc(void *context, const char *name) {
	(void)context;
	static void *library;
	if (!library) library = dlopen("/System/Library/Frameworks/OpenGL.framework/OpenGL", RTLD_LAZY);
	return dlsym(library, name);
}

// With LIBERSHARE_PLAYER_TRACE: once a second, how many pictures were drawn and how many taken undrawn, and the
// size and the colour in the middle of the last one drawn. It tells a real picture from an empty layer where no
// screenshot can be taken. A width of 0 stands for a picture that was not drawn; `fbo` is where a drawn one is.
static void trace_picture(int fbo, int width, int height) {
	static int traced = -1, drawn, skipped, size[2];
	static unsigned char pixel[4];
	static CFAbsoluteTime since;
	if (traced < 0) {
		traced = getenv("LIBERSHARE_PLAYER_TRACE") != NULL;
		since = CFAbsoluteTimeGetCurrent();
	}
	if (!traced) return;
	if (width) drawn++;
	else skipped++;
	CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
	if (now - since < 1) return;
	// Read once a second, from the picture drawn just now: reading back every picture waits for the
	// graphics card each time and by itself costs pictures at 60 a second.
	if (width) {
		size[0] = width;
		size[1] = height;
		glBindFramebuffer(GL_READ_FRAMEBUFFER, fbo);
		glReadPixels(width / 2, height / 2, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, pixel);
	}
	fprintf(stderr, "[player] drew %d and skipped %d pictures in %.1f s at %dx%d, the middle is rgb(%d, %d, %d)\n", drawn, skipped, now - since, size[0], size[1], pixel[0], pixel[1], pixel[2]);
	drawn = skipped = size[0] = size[1] = 0;
	memset(pixel, 0, sizeof pixel);
	since = now;
}

// Takes the frame that is due without drawing it.
static void skip_picture(void) {
	CGLSetCurrentContext(g_context);
	int skip = 1, block = 0;
	RenderParam parameters[] = {{PARAM_SKIP_RENDERING, &skip}, {PARAM_BLOCK_FOR_TARGET_TIME, &block}, {0, NULL}};
	g_api.render(g_render, parameters);
	g_api.report_swap(g_render);
	trace_picture(0, 0, 0);
}

// mpv calls this from its own threads whenever a frame is due. The layer is displayed on the serial render
// queue: canDraw and draw run there, so update and render share a thread.
static void display_layer(void *user) {
	(void)user;
	dispatch_async(g_queue, ^{
		g_drawn = false;
		[CATransaction begin];
		[g_layer display];
		[CATransaction commit];
		[CATransaction flush];
		// macOS does not draw a layer nobody can see (locked screen, hidden window), and mpv holds the next
		// frame back until this one is taken: take it undrawn, or the video backs up behind it.
		if (!g_drawn && g_render && (g_api.update(g_render) & UPDATE_FRAME)) skip_picture();
	});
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
	g_context = context;
	GlInit init = {get_proc, NULL};
	RenderParam parameters[] = {{PARAM_API_TYPE, "opengl"}, {PARAM_OPENGL_INIT, &init}, {0, NULL}};
	if (g_api.create(&g_render, g_api.mpv, parameters) < 0) {
		g_render = NULL;
		return context;
	}
	g_api.on_update(g_render, display_layer, NULL);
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
	// mpv asks for the frame when it is due, so render does not wait for the frame's time itself.
	int flip = 1, block = 0;
	RenderParam parameters[] = {{PARAM_OPENGL_FBO, &target}, {PARAM_FLIP_Y, &flip}, {PARAM_BLOCK_FOR_TARGET_TIME, &block}, {0, NULL}};
	g_api.render(g_render, parameters);
	g_drawn = true;
	trace_picture(fbo, viewport[2], viewport[3]);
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
	// The first display creates the OpenGL context and, in it, mpv's render context.
	display_layer(NULL);
	return 0;
}
