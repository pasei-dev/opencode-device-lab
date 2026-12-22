// Sends touches to a booted Simulator through SimulatorKit's host HID
// pipeline, because no supported API can tap a Simulator. Coordinates are
// normalized 0..1 and every message goes to target 0x32, the phone digitizer;
// a message for a target with no guest service takes SpringBoard down.
#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <dlfcn.h>
#import <unistd.h>

typedef void *(*MouseMessage)(CGPoint *, CGPoint *, uint32_t, uint32_t, uint32_t,
    double, double, double, double);
typedef void *(*KeyMessage)(uint32_t, uint32_t, uint32_t, uint32_t);

static void fail(NSString *message) {
    fprintf(stderr, "%s\n", message.UTF8String);
    exit(1);
}

static id findDevice(NSString *udid) {
    NSError *error = nil;
    NSString *developer = [NSProcessInfo.processInfo.environment[@"DEVICE_LAB_DEVELOPER_DIR"]
        ?: @"/Applications/Xcode.app/Contents/Developer" copy];
    NSString *installed = [developer stringByDeletingLastPathComponent];
    for (NSString *base in @[[installed stringByAppendingPathComponent:@"SharedFrameworks"],
                             [installed stringByAppendingPathComponent:@"PrivateFrameworks"],
                             @"/Library/Developer/PrivateFrameworks"]) {
        dlopen([[base stringByAppendingPathComponent:@"CoreSimulator.framework/CoreSimulator"] fileSystemRepresentation], RTLD_NOW);
    }
    id context = ((id (*)(id, SEL, NSString *, NSError **))objc_msgSend)(NSClassFromString(@"SimServiceContext"),
        sel_registerName("sharedServiceContextForDeveloperDir:error:"), developer, &error);
    if (!context) fail([NSString stringWithFormat:@"CoreSimulator context: %@", error.localizedDescription]);
    id set = ((id (*)(id, SEL, NSError **))objc_msgSend)(context, sel_registerName("defaultDeviceSetWithError:"), &error);
    if (!set) fail([NSString stringWithFormat:@"device set: %@", error.localizedDescription]);
    NSDictionary *devices = ((id (*)(id, SEL))objc_msgSend)(set, sel_registerName("devicesByUDID"));
    id device = devices[udid];
    if (!device) {
        NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:udid];
        if (uuid) device = devices[uuid];
    }
    if (!device) fail([NSString stringWithFormat:@"Simulator %@ was not found.", udid]);
    return device;
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc < 3) {
            fprintf(stderr, "usage: input <udid> tap <x> <y> <w> <h>\n"
                            "       input <udid> drag <x1> <y1> <x2> <y2> <w> <h> [steps] [ms]\n"
                            "       input <udid> text <string>\n"
                            "       input <udid> key <name>\n");
            return 2;
        }
        NSString *udid = [NSString stringWithUTF8String:argv[1]];
        NSString *action = [NSString stringWithUTF8String:argv[2]];
        id device = findDevice(udid);

        NSString *developer = [NSProcessInfo.processInfo.environment[@"DEVICE_LAB_DEVELOPER_DIR"]
            ?: @"/Applications/Xcode.app/Contents/Developer" copy];
        NSString *installed = [developer stringByDeletingLastPathComponent];
        void *kit = NULL;
        for (NSString *path in @[[installed stringByAppendingPathComponent:@"SharedFrameworks/SimulatorKit.framework/SimulatorKit"],
                                 @"/Applications/Xcode.app/Contents/SharedFrameworks/SimulatorKit.framework/SimulatorKit",
                                 @"/Library/Developer/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"]) {
            kit = dlopen(path.fileSystemRepresentation, RTLD_NOW);
            if (kit) break;
        }
        if (!kit) fail(@"SimulatorKit could not be loaded.");
        MouseMessage message = (MouseMessage)dlsym(kit, "IndigoHIDMessageForMouseNSEvent");
        KeyMessage key = (KeyMessage)dlsym(kit, "IndigoHIDMessageForHIDArbitrary");
        if (!message) fail(@"IndigoHIDMessageForMouseNSEvent is unavailable.");
        if (!key) fail(@"IndigoHIDMessageForHIDArbitrary is unavailable.");

        NSError *error = nil;
        Class clientClass = NSClassFromString(@"SimulatorKit.SimDeviceLegacyHIDClient")
            ?: NSClassFromString(@"SimDeviceLegacyHIDClient");
        id client = ((id (*)(id, SEL, id, NSError **))objc_msgSend)([clientClass alloc],
            sel_registerName("initWithDevice:error:"), device, &error);
        if (!client) fail([NSString stringWithFormat:@"HID client: %@", error.localizedDescription]);

        SEL send = sel_registerName("sendWithMessage:freeWhenDone:completionQueue:completion:");
        void (^deliver)(CGPoint, CGPoint, uint32_t, uint32_t, uint32_t, double, double) =
            ^(CGPoint point, CGPoint second, uint32_t type, uint32_t direction, uint32_t target,
              double width, double height) {
            void *payload = message(&point, &second, target, type, direction, 1.0, 1.0, width, height);
            if (!payload) fail(@"The HID message could not be built.");
            ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, void *))objc_msgSend)(
                client, send, payload, YES, NULL, NULL);
        };

        // Keyboard usages arrive on the same digitizer target: page 0x07,
        // operation 1 for down and 2 for up.
        void (^press)(uint32_t, BOOL) = ^(uint32_t usage, BOOL shifted) {
            if (shifted) {
                ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, void *))objc_msgSend)(
                    client, send, key(0x32, 0x07, 0xE1, 1), YES, NULL, NULL);
                usleep(20000);
            }
            ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, void *))objc_msgSend)(
                client, send, key(0x32, 0x07, usage, 1), YES, NULL, NULL);
            usleep(100000);
            ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, void *))objc_msgSend)(
                client, send, key(0x32, 0x07, usage, 2), YES, NULL, NULL);
            usleep(100000);
            if (shifted) {
                ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, void *))objc_msgSend)(
                    client, send, key(0x32, 0x07, 0xE1, 2), YES, NULL, NULL);
                usleep(20000);
            }
        };

        // 1 = touch down, 6 = dragged, 2 = touch up; the direction slot moves
        // with it (1 = down, 0 = move, 2 = up).
        if ([action isEqualToString:@"tap"]) {
            if (argc < 7) fail(@"tap needs x, y, width and height.");
            double width = atof(argv[5]), height = atof(argv[6]);
            CGPoint point = CGPointMake(atof(argv[3]) / width, atof(argv[4]) / height);
            CGPoint zero = CGPointZero;
            deliver(point, zero, 1, 1, 0x32, width, height);
            usleep(40000);
            deliver(point, zero, 2, 2, 0x32, width, height);
        } else if ([action isEqualToString:@"drag"]) {
            if (argc < 9) fail(@"drag needs x1, y1, x2, y2, width and height.");
            double width = atof(argv[7]), height = atof(argv[8]);
            int steps = argc > 9 ? atoi(argv[9]) : 12;
            if (steps < 2) steps = 2;
            int pause = argc > 10 ? atoi(argv[10]) : 16;
            CGPoint start = CGPointMake(atof(argv[3]) / width, atof(argv[4]) / height);
            CGPoint end = CGPointMake(atof(argv[5]) / width, atof(argv[6]) / height);
            CGPoint zero = CGPointZero;
            deliver(start, zero, 1, 1, 0x32, width, height);
            for (int step = 1; step <= steps; step++) {
                usleep(pause * 1000);
                CGPoint point = CGPointMake(
                    start.x + (end.x - start.x) * step / steps,
                    start.y + (end.y - start.y) * step / steps);
                deliver(point, zero, 6, 0, 0x32, width, height);
            }
            usleep(pause * 1000);
            deliver(end, zero, 2, 2, 0x32, width, height);
        } else if ([action isEqualToString:@"button"]) {
            // Hardware buttons carry the consumer-page usages DeviceHub itself
            // sends; they take the down/up pair like a key. A switch instead
            // holds a position, so it sends only the edge that selects it.
            if (argc < 5) fail(@"button needs a usage page and a usage.");
            uint32_t page = (uint32_t)strtoul(argv[3], NULL, 0);
            uint32_t usage = (uint32_t)strtoul(argv[4], NULL, 0);
            NSString *edge = argc > 5 ? [NSString stringWithUTF8String:argv[5]] : nil;
            if (edge && ![edge isEqualToString:@"down"] && ![edge isEqualToString:@"up"])
                fail(@"button edge must be down or up.");
            for (uint32_t operation = 1; operation <= 2; operation++) {
                if (edge && ((operation == 1) != [edge isEqualToString:@"down"])) continue;
                ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, void *))objc_msgSend)(
                    client, send, key(0x32, page, usage, operation), YES, NULL, NULL);
                usleep(120000);
            }
        } else if ([action isEqualToString:@"text"]) {
            if (argc < 4) fail(@"text needs a string.");
            NSString *text = [NSString stringWithUTF8String:argv[3]];
            for (NSUInteger index = 0; index < text.length; index++) {
                unichar character = [text characterAtIndex:index];
                uint32_t usage = 0;
                BOOL shifted = NO;
                if (character >= 'a' && character <= 'z') usage = 0x04 + character - 'a';
                else if (character >= 'A' && character <= 'Z') { usage = 0x04 + character - 'A'; shifted = YES; }
                else if (character >= '1' && character <= '9') usage = 0x1E + character - '1';
                else if (character == '0') usage = 0x27;
                else if (character == ' ') usage = 0x2C;
                else if (character == '-') usage = 0x2D;
                else if (character == '_') { usage = 0x2D; shifted = YES; }
                else if (character == '=') usage = 0x2E;
                else if (character == '+') { usage = 0x2E; shifted = YES; }
                else if (character == '[') usage = 0x2F;
                else if (character == '{') { usage = 0x2F; shifted = YES; }
                else if (character == ']') usage = 0x30;
                else if (character == '}') { usage = 0x30; shifted = YES; }
                else if (character == '\\') usage = 0x31;
                else if (character == '|') { usage = 0x31; shifted = YES; }
                else if (character == ';') usage = 0x33;
                else if (character == ':') { usage = 0x33; shifted = YES; }
                else if (character == '\'') usage = 0x34;
                else if (character == '"') { usage = 0x34; shifted = YES; }
                else if (character == '`') usage = 0x35;
                else if (character == '~') { usage = 0x35; shifted = YES; }
                else if (character == ',') usage = 0x36;
                else if (character == '<') { usage = 0x36; shifted = YES; }
                else if (character == '.') usage = 0x37;
                else if (character == '>') { usage = 0x37; shifted = YES; }
                else if (character == '/') usage = 0x38;
                else if (character == '?') { usage = 0x38; shifted = YES; }
                else if (character == '!') { usage = 0x1E; shifted = YES; }
                else if (character == '@') { usage = 0x1F; shifted = YES; }
                else if (character == '#') { usage = 0x20; shifted = YES; }
                else if (character == '$') { usage = 0x21; shifted = YES; }
                else if (character == '%') { usage = 0x22; shifted = YES; }
                else if (character == '^') { usage = 0x23; shifted = YES; }
                else if (character == '&') { usage = 0x24; shifted = YES; }
                else if (character == '*') { usage = 0x25; shifted = YES; }
                else if (character == '(') { usage = 0x26; shifted = YES; }
                else if (character == ')') { usage = 0x27; shifted = YES; }
                else if (character == '\n') usage = 0x28;
                else fail([NSString stringWithFormat:@"Unsupported character %C.", character]);
                press(usage, shifted);
                usleep(150000);
            }
        } else if ([action isEqualToString:@"key"]) {
            if (argc < 4) fail(@"key needs a name.");
            NSString *name = [NSString stringWithUTF8String:argv[3]];
            static NSDictionary<NSString *, NSNumber *> *usages;
            static dispatch_once_t once;
            dispatch_once(&once, ^{
                usages = @{ @"Backspace": @0x2A, @"Enter": @0x28, @"Escape": @0x29, @"Tab": @0x2B,
                            @"Delete": @0x4C, @"ArrowLeft": @0x50, @"ArrowRight": @0x4F,
                            @"ArrowDown": @0x51, @"ArrowUp": @0x52, @"Home": @0x4A, @"End": @0x4D };
            });
            NSNumber *usage = usages[name];
            if (!usage) fail([NSString stringWithFormat:@"Unknown key %@.", name]);
            press(usage.unsignedIntValue, NO);
        } else {
            fail([NSString stringWithFormat:@"Unknown action %@.", action]);
        }
        printf("%s sent\n", action.UTF8String);
    }
    return 0;
}
