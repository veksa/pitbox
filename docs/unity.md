# Unity apps

Unity draws a whole screen into one surface: the system's accessibility tree has one node for it, so without help
pitbox sees no button, no text and no field of a Unity app. pitbox's Unity package (`connect/unity`, UPM name
`dev.pitbox.connect`), compiled into development builds, answers on a port of the device's loopback with what is on
the screen. pitbox puts it into the runner's tree under the surface: selectors, `wait`, `press`, `fill`, `scroll …
until`, settling, crashes per step and flows work as with any other app, and touches still go through the runner as a
finger's would. iOS simulators, Android emulators and Android phones; not physical iPhones yet.

## In the app

The package comes with the npm package: add it to `Packages/manifest.json` from `node_modules`.

```json
"dev.pitbox.connect": "file:../../node_modules/@veksa/pitbox/connect/unity"
```

It is compiled only into the Editor, a Development Build, or a build whose scripting defines have `PITBOX_CONNECT`
(`BuildPlayerOptions.extraScriptingDefines`); in the Editor it starts nothing. A build for a store is neither: check for
the assembly `Pitbox.Connect` in your release checks all the same.

What it finds by itself, on every active uGUI canvas (UI Toolkit is not read: the app adds its elements, below):

| Element | Line in a snapshot |
|---|---|
| a `Button`, any `Selectable`, an object with a pointer click or down handler | a button; its `id` is the GameObject's name |
| an `InputField`, a `TMP_InputField` | a field with its text, placeholder as hint, password and focus flags |
| a `Toggle` · a `Slider` | a switch, on or off · a slider, its value as label |
| a `ScrollRect` | a list: `scroll … until` and `swipe in` work in it |
| a `Text`, a `TMP_Text` | a text; inside a control it belongs to the control; a default name (`Text`, `Text (TMP)`, `Label`) is no id |

Not listed: what a `CanvasGroup` fades out, what a mask clips away, what lies off the screen, a control that no touch
reaches (a page over it takes the touch) and text under an opaque page. Name the GameObjects of controls: that name is
the selector that survives languages.

`fill` and `type` write into the field through the package, with its events. On iOS, where XCUITest sees no field in the
surface, `key enter` submits the field that has the keyboard and closes it, and a press of a control under the keyboard
closes it the same way without submitting.

What the app adds, from an assembly with the same define constraints:

```csharp
using Pitbox.Connect;

// Places of a 3D scene by name: `press id=e4`. Only what is in sight and can be reached now.
Elements.Add(() => Board.Squares.Select(s => new Element { Id = s.Name, Label = s.Piece, Place = s.ScreenRect }));
// A control of the app's own that only it can describe.
Elements.Describe<MySwitch>((control, element) => element.IsOn = control.IsOn);
// The screen counts as settled only while this is false.
Elements.BusyWhile(() => Board.IsAnimating);
// A field pitbox does not find itself (UI Toolkit): `fill` and `type` write into it, `key enter` and `key back` let it go.
Elements.Add(() => new[] { new Element { Id = "email", Text = field.value, Place = place, IsFocused = hasKeyboard, Limit = field.maxLength,
    Write = words => field.value = words, Leave = isSent => field.Blur() } });
// Whether a touch at a point gets to an object, past everything drawn over it.
Elements.Reaches(point, boardTouches.gameObject);
```

`Place` is in pixels of the screen from the bottom left, as Unity counts; a press goes to its centre, so a place of a 3D
object is best a small rectangle around the point a touch means it.

## In the config

```ts
unity: {
  project: 'game',
  build: {
    ios: {method: 'MyGame.Editor.Builder.ExportIosSimulator', output: 'game/Build/iOSSimulator'},
    android: {method: 'MyGame.Editor.Builder.ExportAndroid', output: 'game/Build/Android', env: ['MYGAME_*']},
  },
},
```

| Field | Meaning |
|---|---|
| `project` | the Unity project, relative to the config |
| `build` | `pitbox build ios|android`: the Editor's command line runs `method`, a static method of the project that writes an Xcode or Gradle project into `output`, then xcodebuild (for the simulator, unsigned) or the Gradle of the Editor (`:launcher:assembleDebug`) makes the app. As any native build it is made once per fingerprint ([config](config.md#app)): the inputs default to the project's `Assets`, `Packages` and `ProjectSettings` and the folders of its `file:` packages; `env`, `files`, `keep`, `timeout` as there |
| `cli` | the Unity CLI, as a word of the shell; default `"$HOME/.unity/bin/unity"` (`unity run <project> -- <arguments>`) |
| `editors` | where the Editors are, a folder per version; default Unity Hub's `/Applications/Unity/Hub/Editor` |

The method writes the project with the define (an export, not a build: the native step is pitbox's):

```csharp
public static void ExportIosSimulator()
{
    PlayerSettings.iOS.sdkVersion = iOSSdkVersion.SimulatorSDK;
    var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
    {
        scenes = new[] { "Assets/Scenes/Main.unity" }, locationPathName = "Build/iOSSimulator", target = BuildTarget.iOS,
        extraScriptingDefines = new[] { "PITBOX_CONNECT" },
    });
    if (report.summary.result != BuildResult.Succeeded) throw new Exception("export failed");
}
```

For Android set `EditorUserBuildSettings.exportAsGoogleAndroidProject = true` and `BuildTarget.Android`. The Editor
must not have the project open while it builds.

## Logs and errors

`inspect what=console` and `what=errors` read the player's log from the app: the last 300 lines, an exception with its
stack. An exception nobody caught is a `JS error` of the step it happened in, as a flow's verdict shows it.

## When the elements are not seen

The surface's line says why: `a Unity app whose elements are not seen: … (pitbox's Unity package, port N)`. The app is
still starting, or it is a build without the package (no define, an old build from the cache). `doctor` (`unity`) says
when the package is missing from the manifest or from where the manifest takes it, and when the Editor of the project
or the CLI is missing. The port is counted from the app's id (and a simulator's udid): a second app with the same id on
one simulator is not told apart. An app that has shown its elements and then stalls (it
loads something, the computer is busy) is waited for, up to 10 seconds, before they count as not seen; a run names each such wait over 1.5 seconds, passed or failed.
