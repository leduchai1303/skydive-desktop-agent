# Changelog

Changes below are local, based on upstream `d00ddebe6ddcd2d517926f6029aa16148a0feecc`. They are not a Windows release or a claim of official Skydive parity.

## 2026-12-20 (Vietnam time) — Unreleased

### Local control panel
- Keep the HTTP listener on IPv4 loopback and reject untrusted authorities and cross-site browser requests before serving the panel or its control token.
- Limit live status streams and release their slots on disconnect. Drop backpressured streams rather than queueing status snapshots.
- Validate settings before changing live state, and use a same-directory temporary file with rename to avoid exposing a partially written file. A failed save leaves effective settings unchanged.
- Evidence: isolated Node HTTP tests for listening, request checks, status streams and persistence. Native Windows/antivirus behavior is not verified.

### Panel rendering
- Reuse the existing history DOM while its visible fields are unchanged; update counters and form values only when they differ.
- Evidence: 100 synthetic events with 10 unchanged rows reduced list replacements from 100 to 1 and new DOM node calls from 4,000 to 40 versus upstream. This counts operations in a mock DOM, not elapsed browser or Windows time.
- Regression cases cover changed replies with the same timestamp, cleared history and preserving unsaved settings.

### Web microphone cleanup
- Prevent overlapping permission requests, release tracks if initialization fails or the page closes, and abort an in-flight browser request on page exit. Ignore results that return for an abandoned session.
- Evidence: mocked permission/recorder/fetch tests, including explicit submit and late result. A real microphone, provider request, native tray and desktop actions were not tested.

### Panel HTML delivery
- Lazily build the fixed HTML for each server process once; reuse its bytes for both panel routes. Browser caching remains disabled and each process generates a different token. Changing the HTML on disk takes effect after restarting the local server.
- Evidence: two independent interleaved loopback A/B runs, each with 3,000 requests per variant after warmup. Median changed from 0.293 to 0.128 ms and from 0.312 to 0.151 ms. P95 changed from 0.836 to 0.459 ms and from 0.727 to 0.481 ms. Comparison isolates the HTML optimization against the previous patch, not Windows startup, browser rendering or agent action speed.
- Regression test verifies identical route responses, byte length, `no-store` and distinct tokens across processes.

### Rolling history
- Reuse rendered row nodes even when a new item enters the history window. Match all visible fields, handle duplicate visible rows without merging them, and preserve order.
- Evidence: 100 synthetic history changes at a maximum of 12 rows. Versus the previous patch, new DOM node calls fell from 4,536 to 400; order and displayed text were checked on every update. This does not measure elapsed browser time.

### Status reconnection
- When a status stream is permanently closed, try reconnecting with bounded backoff. Leave transient retrying to the browser, cancel pending retries on page exit, and reopen when a page is restored from its back/forward cache.
- Evidence: mocked EventSource and timers cover both error classes, delay reset, stale messages, cutoff and cleanup. Actual browser disconnect/reconnect was not tested.

### Settings and unexpected microphone stop
- Keep newer edits typed during a settings save. Reject duplicate submissions while saving and do not report success for malformed or unconfirmed HTTP responses.
- If the browser loses the microphone unexpectedly, release the tracks, reset the UI and do not submit the partial capture. Explicit Stop still waits for the recorder stop event and final audio data.
- Evidence: tested the delayed settings response, malformed/uncertain 200 responses, and mocked sudden microphone disconnect with no upload. Browser device removal behavior still needs a real-device check.

### Empty or late web microphone data
- Skip the transcription request when manual Stop yields an empty recording. Keep the last chunk if it arrives before the recorder stop event; if the page closes first, discard the late chunk and do not upload.
- Evidence: mocked tests for all three paths. The in-flight abort fixture now includes nonempty audio so it still exercises an actual pending request. No real microphone or provider used.

### Shared settings status snapshot
- A successful settings edit or session clear now builds and encodes its status once, reusing the result for the HTTP response and any open event streams. With at least one subscriber this removes one of two status builds and JSON serializations per edit or clear, without changing either protocol.
- Evidence: both routes send identical JSON bytes to the HTTP caller and an open status subscriber. In a separate ChatGPT QA loopback benchmark on Linux with Node 24.24.0 (2,800 measured requests per version), median time to receive both HTTP and SSE fell from 0.2043 to 0.1798 ms for session clear; p95 moved from 0.7334 to 0.6148 ms. Medians improved in all four paired runs; p95 improved in three of four. This is not Windows or desktop-action timing.

### Connection state indicator
- Show an accessible connection indicator for connecting, live, retrying, and unavailable states. A successful socket open alone does not mark the display live: a valid snapshot must arrive, and old values remain visible with a stale-data label on connection loss.
- ChatGPT Work wrote the patch and reported 19 checks on the published base. An independent ChatGPT QA run applied the exact patch to the newer local base and verified 24/24 checks with both comparison fixtures, plus the syntax check. Browser screen-reader announcements, Windows, and real devices were not tested.

### Verification
- `npm run check` and `git diff --check` passed.
- `PANEL_BENCH_BASELINE_HTML=<upstream index.html> node --test`: 23 checks passed with this option. With both that option and `PANEL_BENCH_CHURN_BASELINE_HTML=<prior patch index.html>`, 24 checks passed. Normal `node --test` does not run the optional upstream comparison.

### Clear history during web voice requests
- A successful history clear now prevents already accepted transcription requests from restoring the cleared local history when they finish. Their replies and lifetime counters still work as before, and later requests appear in history normally.
- Evidence: an isolated Node regression proved the old behavior by clearing history while a synthetic web voice reply was held by a loopback fixture. It checks the response contract, lifetime counters, empty cleared history and normal post-clear history. No real microphone or external provider was used.

### Oversized web microphone recordings
- After Stop and the final recording chunk, reject web recordings above the existing 25 MiB server cap before combining or sending the chunks. Microphone tracks are released, and the panel asks for a shorter recording. This does not change how long the browser records or prevent allocations inside its recorder.
- Evidence: a mocked recording one byte over the cap attempted an upload on the old version. With the fix it creates no combined Blob and calls no fetch; a second recording exactly at the cap still submits after track release. No real microphone or provider was used.

### Repeated clicks on Clear history
- Disable the panel's Clear button while its request is pending. Repeat clicks cannot send a second request that could clear newer entries; a deliberate later click still works. The button is restored on success or failure.
- Evidence: delayed mocked requests sent twice before this change and once afterward. Both success and rejection restore the control and allow a later Clear. No backend behavior changed.

### Retry when the status stream opens without refreshing data
- Restore the web panel's retry budget only once a valid status snapshot has been rendered, not merely when the transport opens. Repeated terminal reconnects that do not refresh settings or counters now exhaust the existing retry budget instead of starting over indefinitely.
- Evidence: mocked EventSource connections that open, send unusable data and close used to repeat the first delay. The panel now keeps the last valid settings and counters, reports unavailable after the retry budget, and resets the budget when a valid snapshot does arrive. No live browser or backend was used.

### Settings wait for the first complete snapshot
- Keep settings fields and the Save button disabled until the panel has received the existing preferences. Default selections and empty fields cannot overwrite saved settings while the panel is still loading. After initialization, a temporary disconnect does not disable editing, and a partial status can update counters without replacing the last known preferences.
- Evidence: the old panel submitted default provider/language and a quick hotkey change before loading. The mocked regression covers blocked initial submissions, an incomplete snapshot, normal editing after a complete snapshot, partial status after initialization, and a later stale status. No browser, backend or actual credentials were used.

### Rapid edits to quick preferences
- A reply for an earlier change to the same quick preference no longer replaces the newer choice or notice. Each current reply updates only its own quick control (and the dependent Auto Enter guard for voice mode); a current error is still shown, including for a different control, and an earlier success does not hide newer feedback.
- Evidence: mocked reverse-order successes and late errors reproduced the old behavior, and an unrelated reply no longer redraws other settings. The server still decides write order; the panel does not cancel requests or guess whether a failed request was saved.

### Manually reconnect the status panel
- When automatic status retries run out, use the new retry button to start another finite sequence without reloading or losing unsaved settings. Recovery still requires a valid status snapshot; clicking again while a connection or retry is pending does not open another stream.
- Evidence: mocked retry exhaustion, repeated activation, invalid and valid status frames, another exhaustion and a later successful retry. The button uses native markup and stays focusable after it appears; real keyboard and assistive-technology behavior was not tested.
