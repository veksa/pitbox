using System;
using System.Collections.Generic;
using UnityEngine;
using UnityEngine.EventSystems;

namespace Pitbox.Connect
{
    /// <summary>Something on the screen that pitbox finds by its id, its text or its label, and presses.</summary>
    public sealed class Element
    {
        /// <summary>The name a flow uses (<c>id=…</c>): the same in every language and version.</summary>
        public string Id;

        /// <summary>What a person reads on it.</summary>
        public string Text;

        /// <summary>What it is or holds when it shows no words: the value of a slider, what stands on a tile.</summary>
        public string Label;

        /// <summary>Its place in pixels of the screen from the bottom left corner, as Unity counts. A press goes to its centre.</summary>
        public Rect Place;

        public bool IsPressable = true, IsDisabled, IsSelected;

        /// <summary>On or off, for what can be either; null for anything else.</summary>
        public bool? IsOn;

        /// <summary>Set for a field that is typed into (UI Toolkit has fields pitbox does not find): puts these words into it instead of its own, with its events. <see cref="Text"/> is what stands in it.</summary>
        public Action<string> Write;

        /// <summary>The keyboard goes away from the field: with true as its return key would send it, with false only closed.</summary>
        public Action<bool> Leave;

        /// <summary>How many characters the field takes; 0 for any number.</summary>
        public int Limit;

        /// <summary>The field has the keyboard.</summary>
        public bool IsFocused;
    }

    /// <summary>
    /// What the app adds to the elements pitbox finds by itself (everything on uGUI canvases): named places of a scene, the
    /// state of its own controls, and when it is busy. Call it from an assembly with the same define constraints as this one, so
    /// that nothing of it is in a build for a store.
    /// </summary>
    public static class Elements
    {
        static readonly List<Func<IEnumerable<Element>>> Sources = new();
        static readonly List<Func<bool>> Works = new();
        static readonly List<(Type kind, Action<Component, Element> describe)> Describers = new();
        static readonly List<RaycastResult> Hits = new();

        /// <summary>Asked each time pitbox looks at the screen. Give only what is in sight and can be reached now.</summary>
        public static void Add(Func<IEnumerable<Element>> source) => Sources.Add(source);

        /// <summary>The screen counts as settled only while this is false: a turn being played, a page coming in.</summary>
        public static void BusyWhile(Func<bool> isBusy) => Works.Add(isBusy);

        /// <summary>Says more about every control with this component: whether a switch of the app's own is on, what a slider stands at.</summary>
        public static void Describe<T>(Action<T, Element> describe) where T : Component =>
            Describers.Add((typeof(T), (component, element) => describe((T)component, element)));

        /// <summary>Whether a touch at the point of the screen gets to this object or to a child of it, past everything drawn over it.</summary>
        public static bool Reaches(Vector2 point, GameObject receiver)
        {
            var hit = Hit(point);
            return hit != null && hit.transform.IsChildOf(receiver.transform);
        }

        internal static GameObject Hit(Vector2 point)
        {
            if (EventSystem.current == null) return null;
            Hits.Clear();
            EventSystem.current.RaycastAll(new PointerEventData(EventSystem.current) { position = point }, Hits);
            return Hits.Count > 0 ? Hits[0].gameObject : null;
        }

        internal static bool IsBusy
        {
            get
            {
                foreach (var isBusy in Works)
                    if (isBusy()) return true;
                return false;
            }
        }

        internal static IEnumerable<Element> OfTheApp()
        {
            foreach (var source in Sources)
            foreach (var element in source())
                yield return element;
        }

        internal static void Describe(GameObject control, Element element)
        {
            foreach (var (kind, describe) in Describers)
                if (control.TryGetComponent(kind, out var component)) describe(component, element);
        }

        /// <summary>For tests, which share one Editor.</summary>
        internal static void Forget()
        {
            Sources.Clear();
            Works.Clear();
            Describers.Clear();
        }
    }
}
