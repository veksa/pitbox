using System.Linq;
using NUnit.Framework;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.UI;

namespace Pitbox.Connect.Tests
{
    public sealed class ScreenfulTests
    {
        GameObject root;

        [SetUp]
        public void Open()
        {
            root = new GameObject("Screen", typeof(Canvas), typeof(GraphicRaycaster));
            root.GetComponent<Canvas>().renderMode = RenderMode.ScreenSpaceOverlay;
        }

        [TearDown]
        public void Close()
        {
            Elements.Forget();
            Object.DestroyImmediate(root);
        }

        [Test]
        public void AButtonIsFoundByItsNameWithTheWordsInIt()
        {
            var button = Put<Button>("Start", root.transform, new Rect(10, 20, 100, 40));
            Words("Play now", button);

            var nodes = Screenful.Read();
            var found = nodes.Single(node => node.id == "Start");
            Assert.That((found.c, found.f, found.p), Is.EqualTo(("Button", "c", -1)));
            Assert.That(found.b, Is.EqualTo(new[] { 10, 20, 110, 60 }), "left, top, right, bottom from the top left");
            var words = nodes.Single(node => node.t == "Play now");
            Assert.That(nodes[words.p], Is.SameAs(found));
            Assert.That(words.id, Is.Empty, "the words of a control belong to it");
        }

        [Test]
        public void WhatIsSwitchedOffFadedOrOutsideTheScreenIsNotThere()
        {
            Put<Button>("Away", root.transform, new Rect(-500, 0, 100, 40));
            Put<Button>("Hidden", root.transform, new Rect(0, 0, 100, 40)).gameObject.SetActive(false);
            Put<Button>("Faded", root.transform, new Rect(0, 0, 100, 40)).gameObject.AddComponent<CanvasGroup>().alpha = 0;
            Assert.That(Screenful.Read(), Is.Empty);
        }

        [Test]
        public void TheStateOfControlsIsTold()
        {
            Put<Button>("Buy", root.transform, new Rect(0, 0, 100, 40)).GetComponent<Button>().interactable = false;
            Put<Toggle>("Sound", root.transform, new Rect(0, 50, 100, 40)).GetComponent<Toggle>().isOn = true;
            var field = Put<InputField>("Code", root.transform, new Rect(0, 100, 100, 40)).GetComponent<InputField>();
            field.text = "12";
            Words("Code from the letter", field.transform); // its placeholder

            var all = Screenful.Read();
            Assert.That(all.Where(node => node.c == "Text"), Is.Empty, "the words of a field are its text and hint");
            var nodes = all.ToDictionary(node => node.id);
            Assert.That(nodes["Buy"].f, Is.EqualTo("cd"));
            Assert.That(nodes["Sound"].f, Is.EqualTo("cX"));
            Assert.That((nodes["Code"].f, nodes["Code"].t), Is.EqualTo(("ce", "12")));
        }

        [Test]
        public void ARowOfAListKeepsItsWholePlaceAndOneOutOfSightIsNotThere()
        {
            var list = Put<ScrollRect>("Rows", root.transform, new Rect(0, 0, 200, 100));
            list.gameObject.AddComponent<RectMask2D>();
            Put<Button>("Half", list, new Rect(0, 80, 200, 40));
            Put<Button>("Below", list, new Rect(0, 140, 200, 40));

            var nodes = Screenful.Read().ToDictionary(node => node.id);
            Assert.That(nodes["Rows"].f, Is.EqualTo("s"));
            Assert.That(nodes["Half"].b, Is.EqualTo(new[] { 0, 80, 200, 120 }));
            Assert.That(nodes, Does.Not.ContainKey("Below"));
        }

        [Test]
        public void TheAppAddsNamedPlacesAndSaysMoreOfItsControls()
        {
            Elements.Add(() => new[] { new Element { Id = "door", Text = "Door", Place = new Rect(10, 10, 20, 20), IsSelected = true } });
            Elements.Describe<Mask>((_, element) => element.IsOn = false);
            Put<Button>("Switch", root.transform, new Rect(0, 100, 100, 40)).gameObject.AddComponent<Mask>();

            var nodes = Screenful.Read().ToDictionary(node => node.id);
            Assert.That((nodes["door"].f, nodes["door"].t), Is.EqualTo(("cS", "Door")));
            Assert.That(nodes["door"].b, Is.EqualTo(new[] { 10, Screen.height - 30, 30, Screen.height - 10 }));
            Assert.That(nodes["Switch"].f, Is.EqualTo("cx"));
        }

        [Test]
        public void AFieldOfTheAppIsTypedInto()
        {
            var (words, sent) = ("12", (bool?)null);
            var place = new Rect(10, 10, 100, 20);
            Elements.Add(() => new[]
            {
                new Element { Id = "name", Text = "", Place = new Rect(10, 100, 100, 20), Write = _ => Assert.Fail("another field") },
                new Element { Id = "code", Text = words, Place = place, Limit = 4, IsFocused = true, Write = text => words = text, Leave = isSent => sent = isSent },
            });

            var field = Screenful.Read().Single(node => node.id == "code");
            Assert.That((field.c, field.f, field.t), Is.EqualTo(("TextField", "ceF", "12")));

            var filled = Channel.Write(new Channel.Question { text = "345", bounds = field.b });
            Assert.That((filled.set, filled.limit, words), Is.EqualTo((true, 0, "345")), "fill puts other words in");
            var typed = Channel.Write(new Channel.Question { text = "678", append = true });
            Assert.That((typed.set, typed.limit, words), Is.EqualTo((true, 1, "3456")), "type goes on in the field that has the keyboard, and one of three went in");

            Assert.That((Channel.Done(new Channel.Question { submit = true }).set, sent), Is.EqualTo((true, (bool?)true)));
        }

        [Test]
        public void ThePortIsTheOnePitboxCounts()
        {
            // the same numbers are in src/unity.test.ts
            Assert.That(Channel.PortOf("com.example.app", "", 0), Is.EqualTo(PortOfAPhone));
            Assert.That(Channel.PortOf("com.example.app", "AAAA1111-0000-0000-0000-000000000000", 0), Is.EqualTo(PortOfASimulator));
        }

        const int PortOfAPhone = 47938, PortOfASimulator = 43422;

        static RectTransform Put<T>(string name, Transform parent, Rect place) where T : Component
        {
            var item = new GameObject(name, typeof(RectTransform), typeof(Image), typeof(T)).GetComponent<RectTransform>();
            item.SetParent(parent, false);
            (item.anchorMin, item.anchorMax, item.pivot) = (Vector2.up, Vector2.up, Vector2.up);
            (item.sizeDelta, item.anchoredPosition) = (place.size, new Vector2(place.x, -place.y));
            return item;
        }

        static void Words(string words, Transform parent)
        {
            var text = new GameObject("Text", typeof(RectTransform)).AddComponent<Text>();
            text.transform.SetParent(parent, false);
            text.text = words;
        }
    }
}
