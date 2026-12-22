using System;
using System.Collections.Generic;
using TMPro;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.UI;

namespace Pitbox.Connect
{
    /// <summary>One element as it goes to pitbox, in the words of its runners (UiNode in src/ui/snapshot.ts).</summary>
    [Serializable]
    sealed class Node
    {
        /// <summary>The index of the parent, -1 at the top.</summary>
        public int p = -1;

        /// <summary>What it is: Button, Text, TextField, Switch, Slider, ScrollView, View.</summary>
        public string c;

        /// <summary>Left, top, right, bottom in pixels of the screen from the top left.</summary>
        public int[] b;

        public string id, t, d, h;

        /// <summary>c can be pressed, e takes text, F has the keyboard, s scrolls, x off, X on, S selected, d disabled, p a password.</summary>
        public string f;

        /// <summary>Its place in the painting, later on top; 0 for what stops no touch.</summary>
        public int z;
    }

    /// <summary>Everything on the screen now: what uGUI draws, read from its canvases, then what the app adds.</summary>
    sealed class Screenful
    {
        static readonly Vector3[] Corners = new Vector3[4];

        /// <summary>The names Unity gives to the text objects it makes: no names at all.</summary>
        static readonly HashSet<string> Nameless = new() { "Text", "Text (TMP)", "Text (Legacy)", "Label", "Placeholder", "GameObject" };

        /// <summary>Less than this is not seen.</summary>
        const float Faint = 0.05f;

        const float Solid = 0.95f;

        readonly List<Node> nodes = new();
        readonly Rect screen = new(0, 0, Screen.width, Screen.height);

        internal static Node[] Read()
        {
            var read = new Screenful();
            var canvases = new List<Canvas>();
            foreach (var canvas in UnityEngine.Object.FindObjectsByType<Canvas>())
                if (canvas.isRootCanvas && canvas.isActiveAndEnabled) canvases.Add(canvas);
            canvases.Sort(ByPainting);
            foreach (var canvas in canvases) read.Walk(canvas.transform, new Branch { camera = CameraOf(canvas), clip = read.screen, parent = -1, alpha = 1 });
            foreach (var element in Elements.OfTheApp()) read.Take(element);
            return read.nodes.ToArray();
        }

        /// <summary>The field under the finger of pitbox: the one at these bounds, or the one that has the keyboard.</summary>
        internal static Component Field(int[] bounds)
        {
            Component focused = null;
            foreach (var selectable in Selectable.allSelectablesArray)
            {
                if (selectable is not (InputField or TMP_InputField)) continue;
                if (selectable is InputField { isFocused: true } or TMP_InputField { isFocused: true }) focused = selectable;
                if (bounds is not { Length: 4 }) continue;
                var place = PlaceOf((RectTransform)selectable.transform, CameraOf(selectable.GetComponentInParent<Canvas>().rootCanvas));
                var centre = new Vector2((bounds[0] + bounds[2]) / 2f, Screen.height - (bounds[1] + bounds[3]) / 2f);
                if (place.Contains(centre) && selectable.isActiveAndEnabled) return selectable;
            }

            return focused;
        }

        /// <summary>The same among what the app adds; without bounds only the one that has the keyboard.</summary>
        internal static Element FieldOfTheApp(int[] bounds)
        {
            foreach (var element in Elements.OfTheApp())
            {
                if (element.Write == null || element.IsDisabled) continue;
                if (bounds is not { Length: 4 } ? element.IsFocused : element.Place.Contains(new Vector2((bounds[0] + bounds[2]) / 2f, Screen.height - (bounds[1] + bounds[3]) / 2f))) return element;
            }

            return null;
        }

        /// <summary>What a canvas hands down to what is in it.</summary>
        struct Branch
        {
            internal Camera camera;
            internal Rect clip;
            internal int parent;
            internal float alpha;
            internal bool isInControl, isScrolled, isInField;
        }

        static int ByPainting(Canvas a, Canvas b)
        {
            var (overA, overB) = (a.renderMode == RenderMode.ScreenSpaceOverlay, b.renderMode == RenderMode.ScreenSpaceOverlay);
            if (overA != overB) return overA ? 1 : -1;
            var layer = SortingLayer.GetLayerValueFromID(a.sortingLayerID).CompareTo(SortingLayer.GetLayerValueFromID(b.sortingLayerID));
            if (layer != 0) return layer;
            return a.sortingOrder != b.sortingOrder ? a.sortingOrder.CompareTo(b.sortingOrder) : b.planeDistance.CompareTo(a.planeDistance);
        }

        static Camera CameraOf(Canvas canvas) => canvas.renderMode == RenderMode.ScreenSpaceOverlay ? null
            : canvas.worldCamera != null ? canvas.worldCamera
            : canvas.renderMode == RenderMode.WorldSpace ? Camera.main : null;

        void Walk(Transform item, Branch branch)
        {
            if (!item.gameObject.activeInHierarchy) return;
            if (item.TryGetComponent<Canvas>(out var canvas) && !canvas.enabled) return;
            if (item.TryGetComponent<CanvasGroup>(out var group) && group.enabled)
                branch.alpha = group.ignoreParentGroups ? group.alpha : branch.alpha * group.alpha;
            if (branch.alpha < Faint) return;
            if (item is RectTransform box)
            {
                var place = PlaceOf(box, branch.camera);
                var isMask = item.TryGetComponent<RectMask2D>(out var cut) && cut.enabled || item.TryGetComponent<Mask>(out var mask) && mask.enabled;
                if (isMask) branch.clip = Meet(branch.clip, place);
                if (branch.clip.width <= 0 || branch.clip.height <= 0) return;
                if (NodeOf(box, place, branch) is { } node)
                {
                    branch.parent = nodes.Count;
                    var isScroller = node.c == "ScrollView";
                    (branch.isInControl, branch.isScrolled) = (branch.isInControl || node.z > 0 && !isScroller, branch.isScrolled || isScroller);
                    branch.isInField |= node.c == "TextField"; // its text and placeholder are the field's own text and hint
                    nodes.Add(node);
                }
            }

            foreach (Transform child in item) Walk(child, branch);
        }

        Node NodeOf(RectTransform box, Rect place, Branch branch)
        {
            var seen = Meet(branch.clip, place);
            if (seen.width < 1 || seen.height < 1) return null;
            var bounds = Bounds(branch.isScrolled ? place : seen); // pitbox itself knows what a scroller hides of a row, and scrolls to it
            if (WordsOf(box) is var (words, graphic) && graphic != null)
                return words.Length == 0 || branch.isInField || graphic.color.a * branch.alpha < Faint || graphic.canvasRenderer.GetAlpha() < Faint ||
                       !branch.isInControl && IsHidden(seen.center, box)
                    ? null
                    : new Node { p = branch.parent, c = "Text", b = bounds, t = words, id = branch.isInControl || Nameless.Contains(box.name) ? "" : box.name };

            var node = ControlOf(box);
            if (node == null || node.c != "ScrollView" && !IsInReach(seen, box)) return null;
            (node.p, node.b, node.id, node.z) = (branch.parent, bounds, box.name, nodes.Count + 1);
            return node;
        }

        static (string, Graphic) WordsOf(Component box) =>
            box.TryGetComponent<Text>(out var text) && text.enabled ? (text.text.Trim(), text)
            : box.TryGetComponent<TMP_Text>(out var pro) && pro.enabled ? (pro.GetParsedText().Trim(), pro) : ("", null);

        static Node ControlOf(Component box)
        {
            if (box.TryGetComponent<ScrollRect>(out var scroll) && scroll.enabled) return new Node { c = "ScrollView", f = "s" };
            var element = new Element();
            var kind = "View";
            var flags = "c";
            string hint = null;
            if (box.TryGetComponent<Selectable>(out var control) && control.enabled)
            {
                element.IsDisabled = !control.IsInteractable();
                switch (control)
                {
                    case InputField field:
                        (kind, element.Text, hint) = ("TextField", field.text, (field.placeholder as Text)?.text);
                        flags += Typing(field.isFocused, field.inputType == InputField.InputType.Password);
                        break;
                    case TMP_InputField field:
                        (kind, element.Text, hint) = ("TextField", field.text, (field.placeholder as TMP_Text)?.text);
                        flags += Typing(field.isFocused, field.inputType == TMP_InputField.InputType.Password);
                        break;
                    case Toggle toggle:
                        (kind, element.IsOn) = ("Switch", toggle.isOn);
                        break;
                    case Slider slider:
                        (kind, element.Label) = ("Slider", slider.value.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture));
                        break;
                    case Scrollbar:
                        return null;
                    default:
                        kind = "Button";
                        break;
                }
            }
            else if (!box.TryGetComponent<IPointerClickHandler>(out _) && !box.TryGetComponent<IPointerDownHandler>(out _)) return null;

            Elements.Describe(box.gameObject, element);
            if (!element.IsPressable) return null;
            var node = NodeOf(element, kind, flags);
            node.h = hint;
            return node;
        }

        static string Typing(bool isFocused, bool isSecret) => "e" + (isFocused ? "F" : "") + (isSecret ? "p" : "");

        static Node NodeOf(Element element, string kind, string flags) => new()
        {
            c = kind, t = element.Text, d = element.Label,
            f = flags + (element.IsOn is { } on ? on ? "X" : "x" : "") + (element.IsSelected ? "S" : "") + (element.IsDisabled ? "d" : ""),
        };

        void Take(Element element)
        {
            var seen = Meet(screen, element.Place);
            if (seen.width < 1 || seen.height < 1) return;
            var node = element.Write != null ? NodeOf(element, "TextField", "c" + Typing(element.IsFocused, false))
                : NodeOf(element, element.IsPressable ? "View" : "Text", element.IsPressable ? "c" : "");
            (node.b, node.id, node.z) = (Bounds(element.Place), element.Id, element.IsPressable ? nodes.Count + 1 : 0);
            nodes.Add(node);
        }

        /// <summary>Whether a touch gets to the control somewhere: in the middle, or around it when a smaller thing lies there.</summary>
        static bool IsInReach(Rect seen, Component control)
        {
            if (EventSystem.current == null) return true;
            foreach (var (x, y) in Looks)
            {
                var hit = Elements.Hit(seen.min + Vector2.Scale(seen.size, new Vector2(x, y)));
                if (hit != null && hit.transform.IsChildOf(control.transform)) return true;
            }

            return false;
        }

        static readonly (float, float)[] Looks = { (0.5f, 0.5f), (0.25f, 0.25f), (0.75f, 0.25f), (0.25f, 0.75f), (0.75f, 0.75f) };

        /// <summary>Whether something that lets nothing be seen through it lies over the words: a page that came over another.</summary>
        static bool IsHidden(Vector2 point, Component words)
        {
            var hit = Elements.Hit(point);
            if (hit == null || words.transform.IsChildOf(hit.transform) || !hit.TryGetComponent<Graphic>(out var cover)) return false;
            return cover.canvasRenderer.materialCount > 0 && cover.color.a * cover.canvasRenderer.GetInheritedAlpha() >= Solid && IsAbove(cover, words);
        }

        static bool IsAbove(Graphic cover, Component words)
        {
            var graphic = words.GetComponent<Graphic>();
            var painting = ByPainting(cover.canvas.rootCanvas, graphic.canvas.rootCanvas);
            return painting != 0 ? painting > 0 : cover.canvasRenderer.absoluteDepth > graphic.canvasRenderer.absoluteDepth;
        }

        static Rect PlaceOf(RectTransform box, Camera camera)
        {
            box.GetWorldCorners(Corners);
            var (min, max) = (Vector2.positiveInfinity, Vector2.negativeInfinity);
            foreach (var corner in Corners)
            {
                if (camera != null && camera.WorldToScreenPoint(corner).z < 0) return Rect.zero; // behind the camera
                var point = RectTransformUtility.WorldToScreenPoint(camera, corner);
                (min, max) = (Vector2.Min(min, point), Vector2.Max(max, point));
            }

            return Rect.MinMaxRect(min.x, min.y, max.x, max.y);
        }

        static Rect Meet(Rect a, Rect b) => Rect.MinMaxRect(Mathf.Max(a.xMin, b.xMin), Mathf.Max(a.yMin, b.yMin), Mathf.Min(a.xMax, b.xMax), Mathf.Min(a.yMax, b.yMax));

        static int[] Bounds(Rect place) => new[]
        {
            Mathf.RoundToInt(place.xMin), Mathf.RoundToInt(Screen.height - place.yMax), Mathf.RoundToInt(place.xMax), Mathf.RoundToInt(Screen.height - place.yMin),
        };
    }
}
