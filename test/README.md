# Control-panel tests

From the repository root, run `npm run check` and `node --test` with Node.js 20 or later. No API key or account login is needed.

The tests use loopback HTTP, temporary settings, and mocked DOM, microphone, and status streams. They do not run the Windows tray, control a desktop, or transmit real audio.
