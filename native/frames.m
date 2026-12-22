// Streams a booted Simulator's display from its IOSurface, because
// `simctl io screenshot` costs about a second per frame. Private API, the
// same one idb, serve-sim and @appium/coresim use; it never opens a window.
//
// Output is a sequence of frames on stdout: a big-endian 32-bit length, then
// that many JPEG bytes.
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ImageIO/ImageIO.h>
#import <IOSurface/IOSurface.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <dlfcn.h>
#import <unistd.h>

static NSString *developerDir = @"/Applications/Xcode.app/Contents/Developer";

static id sharedContext(void) {
    NSError *error = nil;
    id context = ((id (*)(id, SEL, NSString *, NSError **))objc_msgSend)(
        NSClassFromString(@"SimServiceContext"),
        sel_registerName("sharedServiceContextForDeveloperDir:error:"),
        developerDir, &error);
    if (!context) {
        fprintf(stderr, "CoreSimulator context: %s\n", error.localizedDescription.UTF8String);
        exit(1);
    }
    return context;
}

static id deviceFor(NSString *udid) {
    NSError *error = nil;
    id set = ((id (*)(id, SEL, NSError **))objc_msgSend)(sharedContext(), sel_registerName("defaultDeviceSetWithError:"), &error);
    id devices = ((id (*)(id, SEL))objc_msgSend)(set, sel_registerName("devicesByUDID"));
    id device = devices[udid] ?: devices[[[NSUUID alloc] initWithUUIDString:udid]];
    if (!device) {
        fprintf(stderr, "Simulator %s was not found.\n", udid.UTF8String);
        exit(1);
    }
    return device;
}

// The main display is the port whose descriptor reports displayClass 0; the
// other display ports are external or wireless surfaces.
static id displayDescriptor(id device) {
    id io = ((id (*)(id, SEL))objc_msgSend)(device, sel_registerName("io"));
    if (!io) return nil;
    ((void (*)(id, SEL))objc_msgSend)(io, sel_registerName("updateIOPorts"));
    NSArray *ports = ((id (*)(id, SEL))objc_msgSend)(io, sel_registerName("ioPorts"));
    for (id port in ports) {
        @try {
            id descriptor = ((id (*)(id, SEL))objc_msgSend)(port, sel_registerName("descriptor"));
            if (!((BOOL (*)(id, SEL, SEL))objc_msgSend)(descriptor, sel_registerName("respondsToSelector:"),
                    sel_registerName("framebufferSurface"))) continue;
            id state = ((id (*)(id, SEL))objc_msgSend)(descriptor, sel_registerName("state"));
            NSInteger displayClass = ((NSInteger (*)(id, SEL))objc_msgSend)(state, sel_registerName("displayClass"));
            if (displayClass == 0) return descriptor;
        } @catch (NSException *exception) {
            continue;
        }
    }
    return nil;
}

static size_t encode(IOSurfaceRef surface, double scale, double quality, unsigned char **output) {
    IOSurfaceLock(surface, kIOSurfaceLockReadOnly, NULL);
    size_t width = IOSurfaceGetWidth(surface);
    size_t height = IOSurfaceGetHeight(surface);
    size_t stride = IOSurfaceGetBytesPerRow(surface);
    void *base = IOSurfaceGetBaseAddress(surface);
    CGColorSpaceRef space = CGColorSpaceCreateDeviceRGB();
    CGContextRef source = CGBitmapContextCreate(base, width, height, 8, stride, space,
        kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
    size_t scaledWidth = width, scaledHeight = height;
    CGContextRef scaled = NULL;
    unsigned char *buffer = NULL;
    CGImageRef image = NULL;
    if (source) {
        image = CGBitmapContextCreateImage(source);
        CGContextRelease(source);
    }
    IOSurfaceUnlock(surface, kIOSurfaceLockReadOnly, NULL);
    if (!image) {
        CGColorSpaceRelease(space);
        return 0;
    }
    if (scale < 0.999) {
        scaledWidth = (size_t)(width * scale + 0.5);
        scaledHeight = (size_t)(height * scale + 0.5);
        size_t scaledStride = scaledWidth * 4;
        buffer = calloc(scaledHeight, scaledStride);
        if (buffer) {
            scaled = CGBitmapContextCreate(buffer, scaledWidth, scaledHeight, 8, scaledStride, space,
                kCGImageAlphaNoneSkipFirst | kCGBitmapByteOrder32Little);
            if (scaled) {
                CGContextSetInterpolationQuality(scaled, kCGInterpolationHigh);
                CGContextDrawImage(scaled, CGRectMake(0, 0, scaledWidth, scaledHeight), image);
            }
        }
    }
    CGColorSpaceRelease(space);
    CGImageRef output_ = scaled ? CGBitmapContextCreateImage(scaled) : CGImageRetain(image);
    CGImageRelease(image);
    if (scaled) CGContextRelease(scaled);
    if (!output_) {
        free(buffer);
        return 0;
    }

    CFMutableDataRef data = CFDataCreateMutable(NULL, 0);
    CGImageDestinationRef destination = CGImageDestinationCreateWithData(data, CFSTR("public.jpeg"), 1, NULL);
    NSDictionary *options = @{ (id)kCGImageDestinationLossyCompressionQuality: @(quality) };
    CGImageDestinationAddImage(destination, output_, (__bridge CFDictionaryRef)options);
    CGImageDestinationFinalize(destination);
    CGImageRelease(output_);
    free(buffer);
    size_t length = CFDataGetLength(data);
    *output = malloc(length ? length : 1);
    if (length) memcpy(*output, CFDataGetBytePtr(data), length);
    CFRelease(destination);
    CFRelease(data);
    return length;
}

static void emit(const unsigned char *bytes, size_t length) {
    uint32_t size = htonl((uint32_t)length);
    fwrite(&size, 4, 1, stdout);
    fwrite(bytes, 1, length, stdout);
    fflush(stdout);
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc < 2) {
            fprintf(stderr, "usage: frames <udid> [--once] [--fps <n>] [--scale <n>] [--quality <n>] [--developer <path>]\n");
            return 2;
        }
        NSString *udid = [NSString stringWithUTF8String:argv[1]];
        int once = 0;
        double fps = 30;
        double scale = 1;
        double quality = 0.62;
        for (int index = 2; index < argc; index++) {
            if (!strcmp(argv[index], "--once")) once = 1;
            else if (!strcmp(argv[index], "--fps") && index + 1 < argc) fps = atof(argv[++index]);
            else if (!strcmp(argv[index], "--scale") && index + 1 < argc) scale = atof(argv[++index]);
            else if (!strcmp(argv[index], "--quality") && index + 1 < argc) quality = atof(argv[++index]);
            else if (!strcmp(argv[index], "--developer") && index + 1 < argc) developerDir = [NSString stringWithUTF8String:argv[++index]];
        }
        // Xcode 26 and later keep the private frameworks inside the app bundle;
        // older installs and the system runtime share /Library/Developer.
        NSString *installed = [developerDir stringByDeletingLastPathComponent];
        for (NSString *base in @[[installed stringByAppendingPathComponent:@"SharedFrameworks"],
                                 [installed stringByAppendingPathComponent:@"PrivateFrameworks"],
                                 @"/Library/Developer/PrivateFrameworks"]) {
            NSString *library = [base stringByAppendingPathComponent:@"CoreSimulator.framework/CoreSimulator"];
            if (dlopen(library.fileSystemRepresentation, RTLD_NOW)) break;
        }
        id device = deviceFor(udid);
        id descriptor = displayDescriptor(device);
        if (!descriptor) {
            fprintf(stderr, "This Simulator exposes no display port.\n");
            return 1;
        }
        double interval = fps > 0 ? 1.0 / fps : 1.0 / 30;
        uint32_t lastSeed = 0;
        int frames = 0;
        for (;;) {
            @autoreleasepool {
                IOSurfaceRef surface = ((IOSurfaceRef (*)(id, SEL))objc_msgSend)(descriptor, sel_registerName("framebufferSurface"));
                if (!surface) {
                    if (once) break;
                    usleep((useconds_t)(interval * 1000000));
                    continue;
                }
                uint32_t seed = IOSurfaceGetSeed(surface);
                if (once || seed != lastSeed) {
                    unsigned char *jpeg = NULL;
                    size_t length = encode(surface, scale, quality, &jpeg);
                    if (length) {
                        emit(jpeg, length);
                        free(jpeg);
                        frames++;
                    }
                    lastSeed = seed;
                }
                if (once) break;
                if (fps <= 0) break;
            }
            usleep((useconds_t)(interval * 1000000));
        }
        return frames ? 0 : 1;
    }
}
