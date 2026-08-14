# voice-satellite-web

A browser satellite for a voice engine: a microphone and a speaker, and nothing
else.

Turn-taking, knowing when you have finished speaking, deciding whether you were
being addressed, and handling interruptions all live in the engine, so every
surface behaves the same way and no application reimplements a conversation.
This library carries audio and events between the browser and that engine.

```
  your app  ──uses──▶  VoiceSatelliteClient  ──WebSocket──▶  voice engine
  (any UI)             (this library)                        (turn logic)
```

## Install

```bash
npm install github:johndelong/voice-satellite-web
```

No build step: plain ES modules with hand-written types.

## Use

```js
import { VoiceSatelliteClient } from 'voice-satellite-web';

const client = new VoiceSatelliteClient({ url: 'ws://127.0.0.1:8899/ws' });

client.on('state', (state) => {/* idle | listening | thinking | speaking */});
client.on('transcript', ({ role, text }) => {/* append to your UI */});
client.on('error', (message) => {/* show it */});

client.connect();
await client.openMic();   // stays open, including while the assistant speaks
client.closeMic();        // releases the device and stops playback
```

The client holds no UI. `demo/` is one rendering of it; an application with its
own design system writes another against the same events.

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
