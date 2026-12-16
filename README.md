# voice-satellite

A satellite for a voice engine, for any screen that runs JavaScript: a browser
page, or a native app's web view feeding it audio from its own microphone.

Turn-taking, knowing when you have finished speaking, deciding whether you were
being addressed, and handling interruptions all live in the engine, so every
surface behaves the same way and no application reimplements a conversation.
This library carries audio and events between the screen and that engine.

```
  your app  ──uses──▶  VoiceSatelliteClient  ──WebSocket──▶  voice engine
  (any UI)             (this library)                        (turn logic)
```

## Install

```bash
npm install github:johndelong/voice-satellite
```

No build step: plain ES modules with hand-written types.

## Use

```js
import { VoiceSatelliteClient } from 'voice-satellite';

const client = new VoiceSatelliteClient({ url: 'ws://127.0.0.1:8899/ws' });

client.on('state', (state) => {/* idle | listening | thinking | speaking */});
client.on('transcript', ({ role, text }) => {/* append to your UI */});
client.on('activity', (call) => {/* a tool starting or finishing; see below */});
client.on('error', (message) => {/* show it */});

client.connect();
await client.openMic();   // stays open, including while the assistant speaks
client.closeMic();        // releases the device and stops playback
```

### Showing what the brain reports about itself

`status` carries lines like "recalled 1 memory" or "skill updated": the brain
describing its own working rather than answering. Show them if you like, but
never speak them; read aloud, they are indistinguishable from an answer.

### Audio captured by the host

A native app, or a page served over plain HTTP where `getUserMedia` is not
available, can capture audio itself and hand it over:

```js
await client.openMic({ external: true });
client.pushAudio(pcm);   // Int16Array, 16 kHz mono
client.closeMic();
```

Echo cancellation is then the host's job: without it the engine hears its own
replies and interrupts itself.

A host with its own wake word should construct the client with
`deviceWake: true`, and call `client.startTurn()` when it fires, before pushing
the audio that follows. Otherwise the engine decides from the
transcript whether it was addressed, and a misheard name ("Kate Jarvis")
throws the request away even though the device already heard the wake word.

### A screen with its own wake word

`VoiceSession` runs one conversation at a time on top of a client: it opens the
turn on a wake, keeps the microphone deaf while a reply plays (a screen's echo
cancellation is rarely good enough for talking over it), gives ten seconds for
a follow-up, closes a wake that comes to nothing, and keeps the lines a card
shows.

```js
const client = new VoiceSatelliteClient({ url, deviceWake: true });
const session = new VoiceSession({ client, externalAudio: true });
session.on('change', render);        // { phase, lines, error }
session.on('end', stopStreaming);    // timed out, dismissed or disconnected
client.connect();
session.ready();                     // once the wake word is listening
// on the wake word:  session.wake();
// on each chunk:     session.pushAudio(pcm);
// on a close button: session.dismiss();
```

The client holds no UI. `demo/` is one rendering of it; an application with its
own design system writes another against the same events.

### Showing what the assistant did

`activity` reports a tool call starting and finishing. A `started` opens a
record and a `finished` closes the one carrying the same `id` — by id rather
than by name, since a turn runs the same tool repeatedly and parallel calls
finish out of order. They accumulate into the record of a turn rather than
replacing one another: the answer alone does not say how it was reached.

`text` is the one-line summary. `detail` is what the tool was asked to do and
`result` is what it gave back, both bounded and already stripped of anything
credential-shaped by the engine. The demo renders each as a collapsed
`<details>` inline in the transcript, which keeps a screen readable across a
room while leaving the working one click away.

Never read aloud. A tool name spoken to a room is noise, and a shell command
spoken to a room is worse.

### Why the microphone stays open

Interrupting is only possible if the microphone is live while the assistant
talks. That means echo cancellation is not optional — without it the engine
hears the assistant and interrupts itself — so `getUserMedia` is always
requested with `echoCancellation: true`.

### Why the demo is a demo

`demo/main.js` is entirely presentation: an orb, a transcript list, a state
label. It exists as a reference and a dev harness, not as a component to adopt.
Copy the event wiring, write your own markup.

## Demo

Run an engine on `127.0.0.1:8899`, then:

```bash
npm run dev     # serves this directory on :5174
```

`scripts/dev-server.py` rather than `python3 -m http.server`, for one reason:
the latter sends no `Cache-Control`, so a browser caches an ES module
heuristically and an ordinary refresh can keep running the previous copy. That
surfaced as a protocol mismatch against an engine that had already moved on,
and looked like a client change that had not taken.

Open <http://127.0.0.1:5174/demo/>. Point it elsewhere with
`?engine=ws://host:port/ws`.

Chrome is recommended. Safari has a playback stutter unrelated to this code —
audio assembled server-side is clean and the same symptom appeared in an
unrelated prototype.

## Tests

```bash
npm test
```

Node's built-in runner, no dependencies. The browser APIs are faked (`test/fakes.js`)
rather than driven through a real browser, which covers the parts that have
actually broken here: audio continuing after an interruption, and a microphone
left open once a turn ended.

## Protocol version

The engine announces its protocol version as the first frame. If it does not
match `PROTOCOL_VERSION`, or never arrives, the client emits an `error` rather
than failing quietly partway through a turn.
