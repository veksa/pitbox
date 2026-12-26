# Push notifications

`push` sends a push notification to the app on an iOS simulator or an Android emulator with no credentials: no
APNs key, no Firebase project of its own, no Google account on the emulator, no app code. The app takes it the way
it takes a real one — its foreground handler, the notification the system posts while it is in the background,
the tap that opens it, data-only messages — and the answer is one line about what the system showed.

```sh
pitbox push title="New message" body="Hi there" data='{"chat":"c1"}'
# ✓ android com.example.app (background): notification posted "New message" — "Hi there" · channel messages
#   sent "New message" — "Hi there" · data chat · via ExpoFirebaseMessagingService

pitbox push tap          # tap the app's latest notification: the shade on Android, the banner or Notification Center on iOS
# tapped "New message" → app foreground
pitbox push tap Sale --expect away   # a notification whose tap opens https://shop.example.test in the browser
# tapped "Sale" → com.example.browser in front
```

The stand can take pushes from the project's own server too: a [push gateway](#the-push-gateway) that answers
the APNs and FCM requests a server sends, and delivers them to the running device.

## The command

| | |
|---|---|
| `push title=… body=… [data='{…}']` | the simple form; `subtitle`, `badge`, `sound`, `category`, `threadId`, `collapseId`, `channel` (Android), `image`, `tag` (Android), `priority=high\|normal`, `silent=true` (data-only / `content-available`) |
| `push file=payload.json` | a payload file: an APNs payload (`{"aps": …}`, the `.apns` files Xcode makes) or an FCM message |
| `push apns='{"aps":…}'` · `push fcm='{"notification":…,"data":…}'` | a raw payload for one platform, converted for the other when the device is of the other kind |
| `delay=s` · `repeat=n` | send later (the call answers at once; `push log` tells how it went) · send n copies |
| `grant=true` | allow notifications first (Android 13+ runtime permission) |
| `push tap [title]` | tap the latest notification (or the one with that text) and check the app came to the front. Android: only the app's own posted notifications are candidates (`dumpsys notification`, by package); the shade is opened and the row found in System UI's own window by that notification's title and text — not another app's row with the same title, not the app behind the shade — and tapped there; another app showing the same title and text word for word is refused, and a screen the runner could not read is never taken for a notification gone. Without a title, the latest one pitbox delivered that is still posted. iOS: the banner, or the notification in Notification Center. `✗ tapped …` with a note when the app did not come to the front |
| `push tap [title] --expect away` · `expect=away` | a tap that is meant to leave the app — a notification that opens a web page in the browser, or another app: passes when another app comes to the front (`tapped "Sale" → com.example.browser in front`), fails when the app stays in front or nothing opens (the shade only closes to the home screen). `--expect any` takes either the app or another app; the default is `app` |
| `push respond <action\|open\|dismiss> [title=…] [id=…] [text=…]` | answer a delivered notification with one of its actions, by identifier or title, `text` for a reply ([Notification actions](#notification-actions)); an action the notification does not have is refused with the list of those it has |
| `push clear` | remove the app's delivered notifications (Android; iOS through the app's PitboxNotifications hook) |
| `push grant` | grant POST_NOTIFICATIONS (Android) |
| `push status` | can the app take pushes here: the receiver, the FCM service, Firebase, the permission |
| `push log [-n 10] [wait=ms]` | the last pushes (from `push` and from the gateway) with their verdicts; with `wait`, waits up to that long for a new one (a scheduled push, a delivery the server sends through the gateway) and answers as soon as it lands, marking it `new` |
| `push bind <token>` | send the gateway's pushes for this device token to this device |
| `push activity start\|update\|end …` · `push activities` | iOS Live Activities through the app's debug hook ([Live Activities](#live-activities)) |

`--device` picks the device, `--app` the package or bundle id (default: `app.android` / `app.apple` from the
config). Over MCP it is the `push` tool with an `action`. A typical answer is one or two lines.

Simple fields go on top of a raw payload, so `push file=chat.json body="another text"` reuses a file. Data
values are kept as they are on iOS (APNs custom keys may be any JSON) and turned into strings on Android (FCM
data is strings only; objects become JSON).

### Verdicts

| Verdict | Meaning |
|---|---|
| `notification posted "…" · channel …` | Android posted a notification for the app: Firebase's own (the app in the background or not running) or one the app made |
| `banner shown "…"` | iOS showed a banner: over the home screen, or over the app when its notification handler asks for one |
| `delivered with the app in front: no notification posted` | Android: the app was in front, Firebase handed the message to the app's handler (`onMessage`, expo's handler), which showed nothing |
| `delivered; no banner seen` | iOS: the app is in front and its handler shows nothing, or notifications are not allowed |
| `data message delivered` | a data-only message: nothing is expected on screen |
| `not delivered: notifications are not allowed …` | iOS: the app has not asked for permission yet, or it was declined — answer the app's prompt with "Allow" |
| `delivered, but no notification: POST_NOTIFICATIONS not granted` | Android 13+: `push grant` |

## How it is delivered

### iOS simulator

`xcrun simctl push` with the APNs payload, the app named in `Simulator Target Bundle`. The app needs nothing
from pitbox; it must have asked for notification permission (the prompt answered "Allow"). The banner is read
from the system shell by the runner, which sees it over any app.

A message that came as an FCM message gets `gcm.message_id`, as FCM adds it: React Native Firebase on iOS treats a
notification as its own (`onMessage`, `getInitialNotification`) only with it.

Limits of the simulator:

- **No `apns-collapse-id`**: `simctl push` takes no headers, so every push shows on its own. `thread-id` groups.
- **Background pushes** (`content-available`, no alert) reach an app in front; one that is suspended may not wake.
- **No VoIP (PushKit)**: the gateway answers a VoIP push with `400 BadTopic`.
- **No permission from outside**: iOS gives notification permission only in the app's own prompt
  (`press Allow`); `push grant` is Android-only.
- **`push clear` goes through the app**: no command removes delivered notifications, so the app's
  PitboxNotifications hook does (`removeAllDeliveredNotifications`); an app without it is told so.
- **No Notification Service Extension**: `simctl push` hands the payload straight to the system, so a
  `mutable-content` push shows as sent — no rewritten text, no image from `fcm_options.image`. The verdict notes it.

### iPhone or iPad

A device takes pushes only from APNs, and a Personal Team signs no push entitlement. pitbox hands the APNs payload to
the app's debug hook instead — `PitboxNotifications.start()`, the one [notification actions](#notification-actions)
use — through the app's container (`devicectl device copy`) and a Darwin notification:

- an alert becomes a local notification with the same title, subtitle, body, category, thread, badge and sound,
  and the whole payload as its `userInfo`: the app's `willPresent` and `didReceive` see what a push would bring;
- a background push (`content-available` alone) goes to the app delegate's
  `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`;
- the app must have asked for notifications and been allowed, as for a real push; a suspended or stopped app is
  launched to take the push (the verdict notes it); a Notification Service Extension does not run.

### Android emulator

A real FCM message comes from Google Play services as the broadcast `com.google.android.c2dm.intent.RECEIVE`,
which only a holder of Play services' signature may send. The pitbox connect library — autolinked into React
Native apps, `debugImplementation` in native ones — carries a receiver that stands in for it:

1. `push` puts the app on the temporary power allowlist (`cmd deviceidle tempwhitelist`), as Play services does
   for a high-priority message, so Android 8+ lets the app start services from the background;
2. sends the message to the receiver with `am broadcast` (explicit component, foreground, stopped packages
   included);
3. the receiver gives the message, in the FCM wire format (`gcm.n.e`, `gcm.notification.*`, `google.message_id`,
   data keys…), to Firebase's own `FcmBroadcastProcessor` — exactly what Firebase's receiver does with a message
   from Play services — which starts or binds the app's `FirebaseMessagingService` (expo-notifications'
   `ExpoFirebaseMessagingService`, React Native Firebase's, or the app's own: the one Firebase itself would pick);
4. every other receiver of the app that listens for FCM messages gets it too, as the system would broadcast it:
   React Native Firebase takes its messages (`onMessage`, `setBackgroundMessageHandler`, the tap) in one.

From there it is the app's code and Firebase's: in the background Firebase posts the notification itself (with the
default channel from the manifest, or its fallback channel), a tap opens the app with the message's extras, and
`getInitialNotification` / `getLastNotificationResponseAsync` see it on a cold start.

It needs no Google Play services on the emulator (a `google_apis` image works, and so does one without Play
services) and no network: only the app's Firebase client library and an initialised Firebase app (its
`google-services.json`). A message is delivered to an app that was force-stopped too (`app stop`); real FCM
would not wake one, so the verdict then carries a note saying so.

**Release builds are not affected.** The receiver exists only in the library's debug variant: the release variant
carries nothing but the empty package class React Native autolinking needs, so a release build has no receiver, no
connect components and none of their code. In a debug build the receiver answers only in a debuggable app, and it
is guarded by the `DUMP` permission, which the adb shell holds and no installed app can.

## Recipes

### expo-notifications

```sh
pitbox push grant                                         # Android 13+: or answer the app's prompt
pitbox push title="New message" body="Hi" data='{"chat":"c1"}'
pitbox push tap                                           # addNotificationResponseReceivedListener gets it
pitbox app stop && pitbox push title="Cold" body="start" && pitbox push tap   # getLastNotificationResponseAsync
```

The token from `getDevicePushTokenAsync` is a real FCM token only when the emulator has Play services and a
network; the push itself needs no token.

### React Native Firebase

```sh
pitbox push fcm='{"notification":{"title":"Hi","body":"there"},"data":{"url":"/item/1"},"android":{"priority":"high"}}'
pitbox push data='{"type":"sync"}'                        # data-only: setBackgroundMessageHandler runs
pitbox push tap                                           # onNotificationOpenedApp / getInitialNotification
```

### A payload file

```json
{"aps": {"alert": {"title": "Order shipped", "body": "Arrives Friday"}, "sound": "default", "thread-id": "orders"}, "orderId": "42"}
```

```sh
pitbox push file=pushes/shipped.json                      # both platforms: converted for Android
```

### In a flow

The `push` step sends, opens and clears notifications (`push send|tap|clear|grant`, [flows](flows.md#app-and-navigation)):

```text
key home
push send title="New message" body="Hi" data='{"chat":"c1"}'
push tap "New message"
wait id=chat
```

A push the backend sends goes through the gateway: a project tool, or the app itself, makes the server send it.

## The push gateway

A stand-in for APNs and FCM that the project's server uses in its local environment. Turn it on in the config;
`up` starts it:

```ts
mocks: {push: {port: 4980}},   // host: '127.0.0.1' by default
```

It answers the requests the real services take, on the same paths, so a server only swaps the origin:

| Request | As |
|---|---|
| `POST /3/device/<token>` | APNs, over HTTP/2 cleartext (what an HTTP/2 APNs client opens with `http2.connect('http://127.0.0.1:4980')`) or HTTP/1.1; headers `apns-topic` (the bundle id), `apns-collapse-id`, `apns-push-type`, `apns-priority`; answers `200` with `apns-id` |
| `POST /v1/projects/<id>/messages:send` | FCM HTTP v1: `{"message": {"token", "notification", "data", "android", "apns"}}`; answers `{"name": "projects/<id>/messages/<id>"}` |
| `POST /fcm/send` | the legacy FCM API: `{"to" \| "registration_ids", "notification", "data", …}` |
| `POST /push` | pitbox's own: `{token?, device?, app?, apns? + headers? \| fcm? \| title, body, data…}`; answers the verdict as JSON |
| `GET /health` | `200` while it runs |

A Live Activity push — `apns-push-type: liveactivity` with the topic `<bundle id>.push-type.liveactivity`, or an FCM
message with `apns.live_activity_token` (`liveActivityToken` in firebase-admin) — goes to the app's Live Activity
hook on the simulator that has its token: [Live Activities](#live-activities).

Every answer carries the verdict in `x-pitbox-verdict`, and `push log` lists what the server sent. The status
codes are the ones the real services use, so the server's token handling runs as in production:

| Case | APNs | FCM |
|---|---|---|
| delivered, whatever the device did with it (permission off, no banner): the verdict says | `200` | `200` |
| the app is not installed, has no pitbox receiver or no FCM client: the token is dead | `400 BadDeviceToken` | `404 UNREGISTERED` |
| payload over 4 KB | `413 PayloadTooLarge` | `400 INVALID_ARGUMENT` |
| no device of this session online | `503` | `503` |

Only a dead token should make the server drop it; a denied permission is not one. Authorization headers are
ignored. The gateway refuses what a web page could send to it: a request with an `Origin` header (`403`), and an
HTTP/1.1 `POST` whose `Content-Type` is not `application/json` (`415`). Package names and bundle ids are checked
before they reach a shell. A gateway request does not start a UI runner on a simulator: until one runs there (any
`snapshot`, `press`, `push tap`), the verdict is `delivered (banner not checked …)`.

When the port is taken, `up` brings the rest of the stand up and reports `push gateway :4980 not started: port
4980 is in use`; `status` says the same.

**Which device.** Only a device this session holds ([device leases](parallel.md)): never one another session
holds, never one that runs with no lease. A token bound with `push bind <token> --device …` goes to that device
while the session holds it (a binding to a device it no longer holds is skipped, and the verdict says so); so does
one that came with a `device` in a `POST /push` — which the session must hold: the gateway never takes a device,
and a device it does not hold is refused with its holder in the verdict. Bindings are kept in the state directory (`push-tokens.json`)
across daemon restarts. Otherwise an APNs
request goes to the booted simulator; an FCM request goes to the Android device online, or to the simulator when
the token is an APNs token (64 hex digits) or no Android device is online — React Native Firebase registers FCM
tokens on iOS too. An FCM token routed while both an emulator and a simulator are online is a guess, and the
verdict says which one it took. With several Android devices online the app on each is asked which FCM token it holds (a debug
build, through `run-as`): the push goes to the one that has it, and a token none of them has is answered as a dead token,
as FCM answers for an app that was reinstalled or wiped. An app that cannot be asked leaves it a guess, said in the
verdict. The token the app registered does not need to be real: an app on an emulator without Play
services can register any placeholder in debug.

**Placeholder tokens.** A simulator has no APNs token and an emulator without Play services no FCM token, so a debug
build that wants its server to send it pushes registers a placeholder instead: `pitbox-ios-<id>` or
`pitbox-android-<id>`, with a random id the app keeps. The gateway sends such a token to a device of that platform,
never a guess; when the session holds exactly one, the token is bound to it, so it keeps finding that device when
more come online. An Android placeholder on an APNs request is answered as a dead token. Keep the placeholder to
debug builds pointed at the local stand: a production server would send it to FCM and get `INVALID_ARGUMENT`.

### From a server

The helper needs nothing but `fetch`:

```ts
import {sendToPitbox} from '@veksa/pitbox/push';

// In the server's push transport, when it runs locally (PITBOX_PUSH_URL, default http://127.0.0.1:4980):
await sendToPitbox({token, fcm: message});                          // the firebase-admin Message it would send
await sendToPitbox({token, apns: payload, headers: {'apns-collapse-id': id}});
await sendToPitbox({title: 'Hi', body: 'There', data: {chat: 'c1'}});
```

It resolves with `{ok, id, platform, device, app, verdict}` and rejects when the gateway is down or the push
could not be delivered. Or point the existing client at the gateway: an FCM HTTP v1 client at
`http://127.0.0.1:4980` instead of `https://fcm.googleapis.com`, an HTTP/2 APNs client at `http://127.0.0.1:4980`
instead of `https://api.push.apple.com`.

firebase-admin itself has no option for another FCM origin; a server that uses it adds a local transport that
posts the same message object to `/push` as `{token, fcm: message}` (with `sendToPitbox`, or with `fetch` to keep a
dev tool out of the server's dependencies). The gateway reads it as firebase-admin would send it: the renames
firebase-admin makes before the request goes out (`apns.liveActivityToken`, `apns.fcmOptions.imageUrl`,
`notification.imageUrl`, the aps `contentAvailable`, `mutableContent` and `threadId`, the alert's `locKey` family)
are made here too, and nothing else — an aps key such as `interruptionLevel` reaches APNs as it is written, so it
must be written `interruption-level`, and is passed on unchanged here as well.

A Live Activity's `apns-topic` (`com.example.app.push-type.liveactivity`) names the app by the bundle id before the
suffix.

The [React Native example](../examples/react-native) has the whole loop: `tool notify` runs a backend script that
sends an FCM v1 request to the gateway; the app shows it and opens the link a tapped push carries.

## Notification actions

`push respond` answers a delivered notification as a person would: its own tap (`open`, the default), a dismissal
(`dismiss`), or one of its custom actions (Reply, Mark as read, Accept…), with `text=` for a text input action.

```
push respond Reply title="New message" text="On my way"
# ✓ answered with REPLY "New message" (text "On my way") — the app's notification delegate got it
push respond archive
# ✗ the category MSG has no action "archive"
#   actions: REPLY "Reply", READ "Mark as read"
```

**iOS simulator.** The simulator shows a notification's actions only in its expanded form, which a synthesized long
press does not reliably open (it often shows nothing but Open), and no `simctl` command answers a notification.
The connect library's debug-only hook does it inside the app instead: it takes the delivered notification from
`UNUserNotificationCenter`, checks the action against the category the app registered, and calls the app's
notification delegate — `userNotificationCenter(_:didReceive:withCompletionHandler:)` — with the response the system
would build (a `UNTextInputNotificationResponse` for a text input action). The app's handler runs as it does on a
device: React Native's, expo-notifications', Firebase's or its own. The app calls it once at launch:

```swift
#if DEBUG
PitboxNotifications.start()   // import PitboxConnect; a no-op in release builds
#endif
```

`value` is the action's identifier or its title; `title=` picks the notification by text (else the newest), `id=`
by its request identifier. For the tap and for an action with the `.foreground` option pitbox brings the app to the
front, as the system would. `dismiss` reaches the app only when its category has `.customDismissAction`, as on a
device. The response object has no public initializer, so the hook makes it with UserNotifications' own class
method: private API, compiled only into debug builds. Without the hook the answer says so.

**Android emulator.** The notification's actions come from `dumpsys notification` (by title); pitbox opens the
shade, finds the notification's row (a messaging notification by the newest message it shows), expands its group and
then the notification when its buttons are hidden, and taps the button inside that row — never one of the next
notification — so System UI fires the action's intent, as for a person's tap. With `text=`, the reply field the
action opens gets the text and its send button is pressed. `dismiss` swipes the notification's own row away, the
group expanded first so the swipe does not take the whole group. Nothing in the app is needed.

## Live Activities

A simulator takes no Live Activity push from outside: `simctl push` has no such push type. pitbox stands in for one
through a debug-only hook in the app, `PitboxLiveActivity` in the Swift connect library, which calls the ActivityKit
API the system would act on — `Activity.request`, `update`, `end` — and reports the push tokens the system gives.
Every verdict says `(stand-in)`.

```swift
import PitboxConnect   // the pod or package, in debug builds only

if #available(iOS 16.2, *) {
  PitboxLiveActivity.register(DeliveryAttributes.self)   // by the name pushes give in attributes-type
  PitboxLiveActivity.start()
}
```

The attributes type (and its `ContentState`) must be visible to the code that registers it; the widget extension
draws the activity as it always does. With CocoaPods: `pod 'PitboxConnect', :path => '../node_modules/@veksa/pitbox',
:configurations => ['Debug']` in the app's target.

```sh
pitbox push activity start type=DeliveryAttributes attributes='{"order":"42"}' state='{"status":"Packed","progress":0.2}'
# ✓ ios com.example.app: Live Activity started (stand-in) · DeliveryAttributes E904A4D9 · token 80473b77…0ed6
pitbox push activity update state='{"status":"On the way","progress":0.6}' alert="Out for delivery"
pitbox push activity end state='{"status":"Delivered","progress":1}' dismissal=0
pitbox push activities     # types, running activities, push-to-start and activity tokens (real or synthetic)
pitbox push file=start.json   # an APNs Live Activity payload goes the same way, as does one sent to the gateway
```

`update` and `end` take the only running activity, or `id=<activity id>` / `token=<its push token>`. `stale`,
`dismissal`: seconds from now, epoch seconds or an ISO date; `relevance`; `alert` (a title, or `{"title","body"}`).
`push status` on iOS adds whether the app carries the aps-environment entitlement, the hook, its types and its tokens.

**How it is delivered.** pitbox writes the push into the app's data container
(`Library/Caches/pitbox/liveactivity/in/`) and posts the Darwin notification `dev.pitbox.liveactivity.<bundle id>`
in the simulator; the hook takes waiting pushes then and whenever the app becomes active, and answers in `out/`. A
start is an `Activity.request`, which only an app in front may make, so pitbox brings the app to the front first; an
update or an end goes to the running app, and brings it to the front only when it does not answer in 2 s (it is
suspended). The verdict notes either. `key home` then shows the activity in the Dynamic Island.

**Tokens and routing.** The hook writes the tokens ActivityKit gives — push-to-start per type (iOS 17.2+), one per
activity — to `state.json`, where the gateway looks a request's token up on the simulators the session holds: the
APNs path's device token, or FCM's `live_activity_token` (the FCM token itself picks the device, as for any push).
A simulator gives real tokens to an app with the `aps-environment` entitlement (a simulator build carries it as it
is), so the app's own token code sends them to its server unchanged. Without the entitlement the system gives none,
and refuses a start with a push type: the hook then starts the activity without one and makes up stable 64-hex
tokens, passed to `PitboxLiveActivity.onSyntheticToken` for the app to send on — again on every launch, as the
system does with real tokens, so an app that reports them on sign-in still has them after a restart.

| Gateway answer | When |
|---|---|
| `200` | handed to the hook; the verdict says what it did, or why the system would drop the push (no `timestamp`, an update with no `content-state`, a start with no `attributes-type`, an older `timestamp` than the last one applied, an update sent to a push-to-start token) |
| APNs `410 Unregistered` · FCM and `/push` `400 INVALID_ARGUMENT` | no simulator of the session has an activity or push-to-start token like it (the activity ended, the app was reinstalled). FCM routes by `live_activity_token`, not by the FCM token, and never answers `UNREGISTERED` for it: a gone activity is no reason to delete a live FCM token |
| `500` | the app has no hook to tell which activity the token is |
| `503` | no simulator of the session booted |

**What the stand-in is not.**

| | A real push | The stand-in |
|---|---|---|
| App code | none: the system starts, updates and ends the activity | the debug hook, which calls the same ActivityKit API |
| App state | the app may be killed or suspended | a start brings the app to the front; an update to a suspended app does too |
| Start alert | shown with a push-to-start | not shown (an update's alert is) |
| `input-push-token` | a token only when asked for | always a token (real, or synthetic without aps-environment) |
| Broadcast channels (`input-push-channel`) | honoured | ignored |
| Throttling, the budget of high-priority updates | applied | not applied |
| Release builds | — | untouched: the hook is debug-only, and the pod is linked in Debug only |

## Troubleshooting

| Answer | What to do |
|---|---|
| `… has no pitbox push receiver` | the debug build predates push support in the connect library: rebuild it with the current @veksa/pitbox |
| `no-fcm-service` | the app has no FCM client (expo-notifications, @react-native-firebase/messaging, firebase-messaging); on such an app a push cannot arrive in production either |
| `firebase-not-initialized` | no default Firebase app: the app lacks `google-services.json` (or `FirebaseApp.initializeApp`) |
| `service-start <code>` | Android refused to start or bind the messaging service (a background-start limit the temporary allowlist did not lift, a device policy); open the app and send again |
| `firebase-obfuscated` | R8 renamed Firebase's classes in a minified debug build: the connect library's consumer rules keep them, unless the app's own rules strip them again |
| `POST_NOTIFICATIONS not granted` | `push grant`, or answer the app's prompt |
| iOS `not delivered: notifications are not allowed` | the app asks for permission at some point: get there and press "Allow" |
| no notification in the background on Android | the app counted as in front for a moment after leaving it; send again a second later |
