// pitbox's probe: a small library pitbox loads into an app it launches on a simulator (DYLD_INSERT_LIBRARIES), so
// the host can ask the app itself whether it is still moving instead of guessing from its accessibility tree.
//
// The tree lags the screen: after a navigation back it still holds the leaving screen's nodes for up to ~270 ms
// after two trees agree, so the host had to compare trees for a while and then look once more. The app knows: a
// Core Animation animation in flight in one of its windows, a view controller transition running, or a main thread
// that does not get to a request at once (a screen being built) all mean the screen is not what it will be.
//
// With PITBOX_PROBE set to a socket path it listens there; every byte read is a question, answered with one JSON
// line from the main thread:
//   {"app":"com.example.app","active":true,"anims":0,"transitions":0,"lag":0.4}
// `anims` counts animations that end (a repeating one — a spinner, a text cursor's blink — never ends and is left
// out) and scroll views still moving, `transitions` the view controllers in a transition, `lag` the ms the main
// thread took to take the question.
// Without PITBOX_PROBE it does nothing. A main thread busy for over a second answers {"main":"busy"}.

#import <UIKit/UIKit.h>
#include <float.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/un.h>

/**
 * Animations that end, in a layer and the layers under it. One that repeats for ever (FLT_MAX or infinite: a
 * spinner, a text cursor's blink) never does and is left out. A scroll view being dragged or gliding on counts too:
 * its momentum is driven frame by frame, not by Core Animation.
 */
static int animating(CALayer *layer) {
  int n = 0;
  // A scroll view's indicators fading out a while after it stops, and the blur its edges fade in and out as content
  // passes under a bar (the scroll edge effect): nothing a person reads or acts on moves.
  NSString *owner = NSStringFromClass([layer.delegate class]);
  if ([owner containsString:@"ScrollIndicator"] || [owner containsString:@"ScrollEdgeEffect"] || [owner containsString:@"ScrollPocket"]) return 0;
  for (NSString *key in layer.animationKeys) {
    CAAnimation *a = [layer animationForKey:key];
    if (a.repeatCount >= FLT_MAX || a.repeatDuration >= FLT_MAX || isinf(a.duration)) continue;
    n++;
  }
  id view = layer.delegate;
  if ([view isKindOfClass:UIScrollView.class]) {
    UIScrollView *scroll = view;
    BOOL gliding = scroll.isDragging || scroll.isDecelerating || scroll.isTracking;
    // Carried on by UIKit after the finger's own momentum: a large title snapping open or shut.
    if (@available(iOS 17.4, tvOS 17.4, *)) gliding = gliding || scroll.isScrollAnimating;
    if (gliding) n++;
  }
  for (CALayer *sub in layer.sublayers) n += animating(sub);
  return n;
}

/** View controllers in a transition (a push, a pop, a sheet coming up or going), here and below. */
static int transitioning(UIViewController *vc) {
  if (!vc) return 0;
  int n = vc.transitionCoordinator ? 1 : 0;
  for (UIViewController *child in vc.childViewControllers) n += transitioning(child);
  return n + transitioning(vc.presentedViewController);
}

static NSString *state(void) {
  __block NSString *out = @"{\"main\":\"busy\"}\n";
  CFTimeInterval asked = CACurrentMediaTime();
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  dispatch_async(dispatch_get_main_queue(), ^{
    double lag = (CACurrentMediaTime() - asked) * 1000;
    int anims = 0, transitions = 0;
    UIApplication *app = UIApplication.sharedApplication;
    for (UIScene *scene in app.connectedScenes) {
      if (![scene isKindOfClass:UIWindowScene.class]) continue;
      for (UIWindow *w in ((UIWindowScene *)scene).windows) {
        if (w.hidden) continue;
        anims += animating(w.layer);
        transitions += transitioning(w.rootViewController);
      }
    }
    BOOL active = app.applicationState == UIApplicationStateActive;
    NSString *bundle = NSBundle.mainBundle.bundleIdentifier ?: @"";
    out = [NSString stringWithFormat:@"{\"app\":\"%@\",\"active\":%s,\"anims\":%d,\"transitions\":%d,\"lag\":%.1f}\n", bundle, active ? "true" : "false", anims, transitions, lag];
    dispatch_semaphore_signal(done);
  });
  dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC));
  return out;
}

static void *serve(void *arg) {
  int s = (int)(intptr_t)arg;
  for (;;) {
    int c = accept(s, NULL, NULL);
    if (c < 0) continue;
    char buf[16];
    while (read(c, buf, sizeof buf) > 0) {
      const char *r = state().UTF8String;
      if (write(c, r, strlen(r)) < 0) break;
    }
    close(c);
  }
  return NULL;
}

static char socketPath[104];

static void removeSocket(void) {
  if (socketPath[0]) unlink(socketPath);
}

__attribute__((constructor)) static void start(void) {
  const char *path = getenv("PITBOX_PROBE");
  if (!path || strlen(path) >= sizeof socketPath) return;
  // Not handed down to what the app starts itself (an extension, a helper process).
  unsetenv("DYLD_INSERT_LIBRARIES");
  strlcpy(socketPath, path, sizeof socketPath);
  int s = socket(AF_UNIX, SOCK_STREAM, 0);
  if (s < 0) return;
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  strlcpy(a.sun_path, socketPath, sizeof a.sun_path);
  unlink(socketPath);
  if (bind(s, (struct sockaddr *)&a, sizeof a) || listen(s, 4)) {
    close(s);
    return;
  }
  atexit(removeSocket);
  pthread_t t;
  if (pthread_create(&t, NULL, serve, (void *)(intptr_t)s) == 0) pthread_detach(t);
}
