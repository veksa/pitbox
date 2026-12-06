# Security

pitbox runs on a developer's machine with broad local power: it drives devices through adb and simctl, starts
services, and its connect libraries sit inside debug builds of apps. A hole in it is a hole on that machine.

## Reporting a vulnerability

Report it privately through the repository's **Security › Report a vulnerability** page, not in a public issue.
Say what an attacker needs (a web page in the developer's browser, an app on the phone, a machine on the same
network) and what they get.

## What pitbox guards

- The daemon listens on 127.0.0.1 behind a random token in a file readable by its user only.
- The device runners serve only their host: the Android runner adb's own connections, the Apple runner requests
  that carry the token the host gave it at its start.
- The dev server proxy refuses a Host that is not this machine and a WebSocket from a web page's origin; the LLM
  mock and the push gateway listen on 127.0.0.1 unless the config opens them, and refuse requests from a browser.
- The connect libraries are debug-only. A connect link from outside asks before it connects (Android) or saves
  only hosts on this machine or its network (iOS).
- Releases are built and published from a signed tag by CI, with npm provenance, and staged on npm until a
  maintainer approves them with two-factor authentication.

Only the latest release gets fixes.
