using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using TMPro;
using UnityEngine;
using UnityEngine.UI;

namespace Pitbox.Connect
{
    /// <summary>
    /// Where pitbox asks: a port on the loopback of the device, a line of JSON for a question and one for its answer, with the
    /// commands of pitbox's own runners (`tree`, `quiet`, `text`), `hello` and `log`. The port comes from the app's id, and on a simulator
    /// from its udid too, as all simulators share the Mac's loopback; src/unity/elements.ts counts it in the same way.
    /// </summary>
    [DefaultExecutionOrder(-32000)]
    sealed class Channel : MonoBehaviour
    {
        const int FirstPort = 40000, Ports = 8000, Tries = 4, LinesKept = 300;

        [Serializable]
        internal sealed class Question
        {
            public int id, quiet, timeout;
            public string cmd, text;
            public bool append, submit;
            public int[] bounds;
            public int since;
        }

        [Serializable]
        internal sealed class Line
        {
            public int n;
            public string l, m, stack;
            public long at;
        }

        /// <summary>An answer to any of the questions; what does not belong to one stays at its default.</summary>
        [Serializable]
        internal sealed class Answer
        {
            public int id;
            public bool ok = true;
            public string error, app, device;
            public int[] screen;
            public Node[] nodes;

            /// <summary>The app stands still behind a system alert or in the background: this is the screen it stopped at.</summary>
            public bool paused;

            public bool idle, busy, set;
            public int limit;
            public Line[] lines;

            /// <summary>The clock of the device, ms since 1970, by which the lines are stamped.</summary>
            public long now;
        }

        /// <summary>A question that waits for the screen to stand still.</summary>
        sealed class Wait
        {
            internal Question question;
            internal Action<Answer> reply;
            internal int? seen;
            internal bool wasBusy;
            internal float began, still;
        }

        readonly ConcurrentQueue<(Question question, Action<Answer> reply)> asked = new();
        readonly List<Wait> waits = new();
        static readonly Queue<Line> Log = new();
        static int lines;

        /// <summary>Seconds a question waits for a frame to be drawn.</summary>
        const float Patience = 0.5f;

        int drawn;
        float heard;
        volatile bool isPaused;
        volatile Answer last;
        string app, device;
        TcpListener listener;

#if !UNITY_EDITOR
        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
#endif
        static void Begin()
        {
            Application.logMessageReceivedThreaded += Keep;
            var channel = new GameObject("pitbox") { hideFlags = HideFlags.HideAndDontSave }.AddComponent<Channel>();
            DontDestroyOnLoad(channel.gameObject);
        }

        internal static int PortOf(string app, string device, int attempt)
        {
            var hash = 2166136261u;
            foreach (var letter in $"{device}/{app}") hash = (hash ^ letter) * 16777619u;
            return FirstPort + ((int)(hash % Ports) + attempt) % Ports;
        }

        void Awake()
        {
            app = Application.identifier;
            device = Environment.GetEnvironmentVariable("SIMULATOR_UDID") ?? "";
            last = new Answer { app = app, device = device, screen = new[] { Screen.width, Screen.height }, nodes = Array.Empty<Node>() };
            for (var attempt = 0; attempt < Tries && listener == null; attempt++)
            {
                var one = new TcpListener(IPAddress.Loopback, PortOf(app, device, attempt));
                try
                {
                    one.Start();
                    listener = one;
                }
                catch (SocketException)
                {
                    // taken by something else on this device: the next one, where pitbox looks too
                }
            }

            if (listener == null) Debug.LogWarning("pitbox: no free port, the elements of this app stay unseen");
            else new Thread(Listen) { IsBackground = true, Name = "pitbox" }.Start();
        }

        void OnDestroy() => listener?.Stop();

        void OnApplicationPause(bool paused) => isPaused = paused;

        void Listen()
        {
            while (true)
            {
                TcpClient client;
                try
                {
                    client = listener.AcceptTcpClient();
                }
                catch (Exception)
                {
                    return; // the app is going
                }

                new Thread(() => Talk(client)) { IsBackground = true, Name = "pitbox client" }.Start();
            }
        }

        void Talk(TcpClient client)
        {
            using (client)
            {
                client.NoDelay = true;
                using var stream = client.GetStream();
                using var reader = new StreamReader(stream);
                using var writer = new StreamWriter(stream) { AutoFlush = true, NewLine = "\n" };

                void Reply(Answer answer)
                {
                    try
                    {
                        lock (writer) writer.WriteLine(JsonUtility.ToJson(answer));
                    }
                    catch (Exception)
                    {
                        // pitbox has gone: nobody to tell
                    }
                }

                try
                {
                    while (reader.ReadLine() is { } line)
                    {
                        var question = JsonUtility.FromJson<Question>(line);
                        if (question.cmd == "hello") Reply(new Answer { id = question.id, app = app, device = device });
                        else if (question.cmd == "log") Reply(LinesAfter(question));
                        else if (isPaused) Reply(Stopped(question)); // no frame will come to answer it
                        else asked.Enqueue((question, Reply));
                    }
                }
                catch (Exception)
                {
                    // a broken line or connection: pitbox connects again
                }
            }
        }

        Answer Stopped(Question question)
        {
            var seen = last;
            return new Answer { id = question.id, app = app, device = device, screen = seen.screen, nodes = seen.nodes, paused = true, idle = true };
        }

        /// <summary>
        /// Looks at the start of a frame, before the app changes anything on it, and only after a frame was drawn: uGUI lets no touch
        /// through to what has not been painted yet, and a button made anew (a card that hears its numbers later) would be missing
        /// from the screen it stands on. An app may draw only some of its frames (OnDemandRendering) or none at all (batch
        /// mode): a question waits for the next drawing no longer than <see cref="Patience"/>.
        /// </summary>
        void Update()
        {
            var now = Time.realtimeSinceStartup;
            if (Time.renderedFrameCount == drawn && now - heard < Patience) return;
            (drawn, heard) = (Time.renderedFrameCount, now);
            Hear();
        }

        void Hear()
        {
            while (asked.TryDequeue(out var one))
            {
                var (question, reply) = one;
                var begun = Time.realtimeSinceStartup;
                if (question.cmd == "quiet") waits.Add(new Wait { question = question, reply = reply, began = begun, still = begun });
                else reply(Answered(question));
            }

            if (waits.Count == 0) return;
            var now = Time.realtimeSinceStartup;
            var (looks, isBusy) = (0, true);
            try
            {
                (looks, isBusy) = (Look(), Elements.IsBusy);
            }
            catch (Exception)
            {
                // what the app adds is not ready on this frame: not a still screen
            }

            for (var i = waits.Count - 1; i >= 0; i--)
            {
                var wait = waits[i];
                wait.seen ??= looks;
                if (looks != wait.seen || isBusy) (wait.seen, wait.still, wait.wasBusy) = (looks, now, true);
                var isIdle = (now - wait.still) * 1000 >= wait.question.quiet;
                if (!isIdle && (now - wait.began) * 1000 < wait.question.timeout) continue;
                wait.reply(new Answer { id = wait.question.id, idle = isIdle, busy = wait.wasBusy });
                waits.RemoveAt(i);
            }
        }

        Answer Answered(Question question)
        {
            try
            {
                switch (question.cmd)
                {
                    case "tree":
                        last = new Answer { id = question.id, app = app, device = device, screen = new[] { Screen.width, Screen.height }, nodes = Screenful.Read() };
                        return last;
                    case "text":
                        return Write(question);
                    case "done":
                        return Done(question);
                    default:
                        return new Answer { id = question.id, ok = false, error = $"no command {question.cmd}" };
                }
            }
            catch (Exception error)
            {
                // Where it broke too: a source of the app's own names its line.
                var at = (error.StackTrace ?? "").Split('\n')[0].Trim();
                return new Answer { id = question.id, ok = false, error = $"{error.GetType().Name}: {error.Message} {at}".Trim() };
            }
        }

        /// <summary>The words go in as from a keyboard: past the rules of the field, with its events, and into the keyboard on the screen.</summary>
        internal static Answer Write(Question question)
        {
            var (was, limit) = ("", 0);
            switch (Screenful.Field(question.bounds))
            {
                case InputField field when field.IsInteractable():
                    (was, limit) = (question.append ? field.text : "", field.characterLimit);
                    field.text = was + question.text;
                    break;
                case TMP_InputField field when field.IsInteractable():
                    (was, limit) = (question.append ? field.text : "", field.characterLimit);
                    field.text = was + question.text;
                    break;
                default:
                    if ((Screenful.FieldOfTheApp(question.bounds) ?? Screenful.FieldOfTheApp(null)) is not { } own) return new Answer { id = question.id };
                    (was, limit) = (question.append ? own.Text ?? "" : "", own.Limit);
                    var words = was + question.text;
                    own.Write(limit > 0 && words.Length > limit ? words.Substring(0, limit) : words);
                    break;
            }

            var isCut = limit > 0 && was.Length + question.text.Length > limit;
            return new Answer { id = question.id, set = true, limit = isCut ? limit - was.Length : 0 };
        }

        /// <summary>
        /// The keyboard goes away as the field that has it lets go: return (`submit`) sends the field's words as the key on
        /// the keyboard does, back only closes it. The system cannot do it: it sees no field in the surface.
        /// </summary>
        internal static Answer Done(Question question)
        {
            switch (Screenful.Field(null))
            {
                case InputField field:
                    if (question.submit) field.onSubmit.Invoke(field.text);
                    field.DeactivateInputField();
                    break;
                case TMP_InputField field:
                    if (question.submit) field.onSubmit.Invoke(field.text);
                    field.DeactivateInputField();
                    break;
                default:
                    if (Screenful.FieldOfTheApp(null) is not { Leave: { } leave }) return new Answer { id = question.id };
                    leave(question.submit);
                    break;
            }

            return new Answer { id = question.id, set = true };
        }

        /// <summary>What the screen shows in one number: the same while nothing on it moves or changes.</summary>
        static int Look()
        {
            var sum = new HashCode();
            foreach (var node in Screenful.Read())
            {
                foreach (var side in node.b) sum.Add(side);
                (string, string, string, string) words = (node.id, node.t, node.d, node.f);
                sum.Add(words);
            }

            return sum.ToHashCode();
        }

        static void Keep(string words, string stack, LogType kind)
        {
            lock (Log)
            {
                Log.Enqueue(new Line
                {
                    n = ++lines, at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), m = words,
                    l = kind switch { LogType.Log => "log", LogType.Warning => "warn", LogType.Exception => "exception", _ => "error" },
                    stack = kind is LogType.Log or LogType.Warning ? "" : stack,
                });
                while (Log.Count > LinesKept) Log.Dequeue();
            }
        }

        static Answer LinesAfter(Question question)
        {
            lock (Log)
            {
                var found = new List<Line>();
                foreach (var line in Log)
                    if (line.n > question.since) found.Add(line);
                return new Answer { id = question.id, lines = found.ToArray(), now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
            }
        }
    }
}
