# Architecture — The Last Lighthouse Lost & Found (Moss)

This document details the strictly isomorphic three-layer architecture powering **Moss**, engineered for the **Twilio Voice AI Hackathon (Track 2: The Voice-First NPC)**.

---

## 1. Three-Layer Isomorphic Design

The core architectural goal is **zero divergence between local browser simulation and live PSTN phone calls**:

1. **Layer 1 — Transport Adapters (`src/transport/`)**:
   - `twilioRelay.ts`: Handles `POST /voice` (TwiML), `POST /voice/after`, `POST /api/call-me` (PIN + hourly rate-limited outbound trigger), dual HTTP/WS `X-Twilio-Signature` validation, and `WSS /relay`.
   - `mockRelay.ts`: Exposes `WSS /mock-relay` for the Browser Mock Phone UI, transmitting the **exact same Twilio ConversationRelay JSON wire frames** (`setup`, `prompt`, `dtmf`, `interrupt` -> `hints`, `text`, `play`, `end`), with a strictly isolated `mock_telemetry` envelope never emitted on `/relay`.
2. **Layer 2 — Voice NPC Engine (`src/engine/`)**:
   - `conversationEngine.ts`: Transport-agnostic five-act state machine, `AbortController` barge-in handler, three-stage silence watchdog (`7s / 14s / 21s`), max call duration guard (`210s`), and safety guardrails.
   - `persona.ts`: Spoken-word sanitizer (`sanitizeForSpeech`, `<= 45` words, zero asterisks/brackets), entity extraction, dual-channel DTMF/voice shelf matching, and thematic `claimCode` generator.
   - `callbackStore.ts`: One-way `HMAC-SHA256` phone number memory (zero raw numbers persisted).
3. **Layer 3 — Dual-Brain Streaming Layer (`src/brain/`)**:
   - `autoBrain.ts`: Runs `BRAIN=auto | llm | scripted`. Races `GeminiStreamBrain` against a `3500ms` first-token deadline; on timeout or provider error, aborts the LLM stream and seamlessly completes the turn with `ScriptedBrain`.
   - `geminiStreamBrain.ts`: Streams SSE deltas from Gemini 2.5 Flash (or OpenAI-compatible APIs) directly to TTS chunks with live stage-cue sanitization and immediate `AbortSignal` cancellation.
   - `scriptedBrain.ts`: Zero-latency deterministic fallback with `>= 3` handcrafted variants per story beat.

### High-Level Architecture (Mermaid)

```mermaid
flowchart TD
  Caller["PSTN Caller / Judge Phone"] -->|"Dial In or Call Me"| TwilioCloud["Twilio Voice + ConversationRelay\nSTT Deepgram | TTS ElevenLabs"]
  Browser["Browser Mock Phone UI\nWeb Speech + DTMF + Frame Inspector"] -->|"WSS /mock-relay\nTwilio JSON Frames"| MockAdapter["src/transport/mockRelay.ts"]

  TwilioCloud -->|"POST /voice (HMAC-SHA1)"| HttpRouter["src/transport/twilioRelay.ts\nHTTP Webhooks & /api/call-me"]
  TwilioCloud <-->|"WSS /relay (HMAC-SHA1)\nsetup / prompt / dtmf / interrupt\nhints / text / play / end"| TwilioAdapter["src/transport/twilioRelay.ts\nWS Protocol Adapter"]

  TwilioAdapter <-->|"InEvent / OutEvent"| Engine["src/engine/conversationEngine.ts\n5-Act State Machine + Watchdog"]
  MockAdapter <-->|"InEvent / OutEvent"| Engine

  Engine <--> Persona["src/engine/persona.ts\nsanitizeForSpeech + Extractors"]
  Engine <--> Store["src/engine/callbackStore.ts\nHMAC-SHA256 Memory"]
  Engine <--> AutoBrain["src/brain/autoBrain.ts\n3500ms TTFT Watchdog"]

  AutoBrain -->|"Primary SSE Stream\nAbortController"| Gemini["src/brain/geminiStreamBrain.ts\nGemini 2.5 Flash"]
  AutoBrain -->|"Timeout / Offline Fallback"| Scripted["src/brain/scriptedBrain.ts\nDeterministic Multi-Variant"]
```

### Plain-Text ASCII Architecture

```text
+------------------------------+       +--------------------------------------+
|  Live PSTN Phone / Judge     |       |  Browser Mock Phone (public/index)   |
|  - Direct Dial-In            |       |  - Dial / Hangup / Barge-In / 7s Sil |
|  - Web Trigger POST /call-me |       |  - DTMF Keypad + Web Speech API      |
+--------------+---------------+       |  - Live Wire Frame JSON Inspector    |
               |                       +-------------------+------------------+
               v                                           |
+------------------------------+                           | WSS /mock-relay
| Twilio ConversationRelay     |                           | (Identical Twilio
| POST /voice -> TwiML         |                           |  JSON Wire Schema)
| WSS /relay  (HMAC-SHA1 Sig)  |                           |
+--------------+---------------+                           v
               |                       +--------------------------------------+
               +------> [ Strict Runtime Frame Guard: boolean interruptible ]
                                               |
                                               v
                  +--------------------------------------------------------+
                  |       ConversationEngine (Transport-Agnostic Core)     |
                  |  5-Act Arc: OPENING -> INTAKE -> SHELF -> CODE -> END  |
                  |  - Silence Watchdog (7s / 14s / 21s)                   |
                  |  - Barge-In AbortController                            |
                  |  - Guardrails (AI Meta / Abuse / Self-Harm / 210s Cap) |
                  +------------+----------------------------+--------------+
                               |                            |
                               v                            v
                  +-------------------------+   +--------------------------+
                  | CallbackStore           |   | AutoBrain (BRAIN=auto)   |
                  | HMAC-SHA256(phone) ->   |   |  |- GeminiStreamBrain    |
                  | { alias, lost, code }   |   |  |  (3.5s TTFT race)     |
                  | (Zero raw phones saved) |   |  |- ScriptedBrain        |
                  +-------------------------+   |     (seamless fallback)  |
                                                +--------------------------+
```

---

## 2. Live Call + Redial Sequence Diagram

```mermaid
sequenceDiagram
  autonumber
  participant Caller as Caller Phone
  participant Twilio as Twilio ConversationRelay
  participant Relay as twilioRelay.ts
  participant Engine as ConversationEngine
  participant Brain as AutoBrain (Gemini/Scripted)
  participant Store as CallbackStore (HMAC)

  Caller->>Twilio: Dials Lighthouse Number (Call #1)
  Twilio->>Relay: POST /voice (X-Twilio-Signature)
  Relay->>Store: lookup(HMAC(From)) -> miss
  Relay-->>Twilio: TwiML <ConversationRelay applicationReconnect="true" greetingDeliveredByTwiml="true">
  Twilio-->>Caller: Speaks welcomeGreeting immediately

  Twilio->>Relay: WSS /relay Upgrade (X-Twilio-Signature)
  Twilio->>Relay: { type: "setup", sessionId, callSid, from }
  Relay->>Engine: InEvent call.start
  Engine-->>Relay: OutEvent relay.hints
  Relay-->>Twilio: { type: "hints", hints: "Moss, lighthouse, ledger, ..." }

  Caller->>Twilio: "Hi, I'm Maya and I lost my sleep."
  Twilio->>Relay: { type: "prompt", voicePrompt: "...", last: true }
  Relay->>Engine: InEvent caller.speech
  Engine->>Brain: generate(INTAKE, AbortSignal)
  Brain-->>Engine: token chunks (<500ms TTFT or 3.5s fallback)
  Engine-->>Relay: npc.token (last:false ... last:true)
  Relay-->>Twilio: { type: "text", token, last: false/true, interruptible: true }

  Caller->>Twilio: Barges in mid-sentence!
  Twilio->>Relay: { type: "interrupt", utteranceUntilInterrupt }
  Relay->>Engine: InEvent caller.interrupt
  Engine->>Brain: AbortController.abort()

  Caller->>Twilio: Presses Keypad "2" (Pocket Watch)
  Twilio->>Relay: { type: "dtmf", digit: "2" }
  Relay->>Engine: InEvent caller.dtmf("2")
  Engine->>Store: save(HMAC(From), { alias: "Maya", claimCode: "DRIFT-HARBOR-42" })
  Engine-->>Relay: npc.token ("...DRIFT-HARBOR-42...", last: true)
  Relay-->>Twilio: { type: "text", ..., last: true, interruptible: true }

  Caller->>Twilio: "Goodnight Moss"
  Twilio->>Relay: { type: "prompt", voicePrompt: "Goodnight Moss" }
  Engine-->>Relay: npc.token (farewell, last: true) + call.hangup
  Relay-->>Twilio: { type: "end", handoffData: "{\"claimCode\":\"DRIFT-HARBOR-42\"}" }

  Note over Caller,Store: Caller immediately redials (Call #2)
  Caller->>Twilio: Redials Lighthouse Number
  Twilio->>Relay: POST /voice (From = same number)
  Relay->>Store: lookup(HMAC(From)) -> HIT (DRIFT-HARBOR-42, Maya)
  Relay-->>Twilio: TwiML welcomeGreeting="Wait—ledger tag DRIFT-HARBOR-42. Maya, you called back..."
```

---

## 3. Five-Act State Machine & Watchdog Transitions

```mermaid
stateDiagram-v2
  [*] --> OPENING: setup / call.start
  OPENING --> INTAKE: caller.speech (extract alias + loss)
  OPENING --> SHELF_RITUAL: caller.dtmf (keypad recovery)
  INTAKE --> SHELF_RITUAL: caller.speech (context logged)
  SHELF_RITUAL --> SHELF_RITUAL: invalid DTMF (0, *, #) or AI meta question
  SHELF_RITUAL --> CLAIM_CODE: DTMF 1/2/3 OR spoken item pick
  CLAIM_CODE --> FAREWELL: caller confirms / says goodbye
  FAREWELL --> [*]: emit text(last:true) + end(handoffData)

  OPENING --> FAREWELL: 3x Silence (21s) OR 2x Abuse OR Self-Harm
  INTAKE --> FAREWELL: 3x Silence (21s) OR 2x Abuse OR Self-Harm
  SHELF_RITUAL --> FAREWELL: 3x Silence (21s) OR 2x Abuse OR Self-Harm
  CLAIM_CODE --> FAREWELL: 3x Silence (21s) OR Duration >= 190s
```

---

## 4. Twilio Protocol Lifelines & Error Mitigations

| Failure Mode | Twilio Error | How Our Architecture Prevents It |
| :--- | :--- | :--- |
| String `"any"` sent in WS `text`/`play` `interruptible` | `64101 Invalid Parameter` (Ends session) | TypeScript strict types + runtime `assertValidTwilioOutboundFrame()` coerce and verify `typeof interruptible === 'boolean'` on every outgoing WS frame. |
| Empty or placeholder `voice=""` in TwiML | `64106 Invalid Argument` (Ends session) | `isConfiguredVoice()` checks for empty/whitespace/placeholder values and completely omits the `voice` attribute from `<ConversationRelay>` when unset. |
| Missing `last: true` flush | TTS hangs silently waiting for end-of-turn | `ConversationEngine` unconditionally flushes every completed turn with `{ type: "text", token: ..., last: true, interruptible }`. |
| Transient WS drop mid-call | Dropped conversation / reset story | TwiML sets `applicationReconnect="true"`, and `setup` with `connectionType === "reconnect"` rebinds the live socket to the preserved in-memory session via `sessionId`/`callSid`. |
| Double opening greeting on live calls | Twilio speaks TwiML greeting AND server speaks WS greeting | `POST /voice` injects `<Parameter name="greetingDeliveredByTwiml" value="true" />` so live Twilio calls don't double-speak while direct Mock/WS connections speak immediately. |
| Forged webhook / WS traffic | Unauthorized voice / LLM cost drain | Dual `X-Twilio-Signature` HMAC-SHA1 verification (`timingSafeEqual`) on `POST /voice`, `POST /voice/after`, AND `WSS /relay` upgrade. |
| Outbound call abuse / credit exhaustion | Burned Twilio balance during judging | `POST /api/call-me` enforces optional `JUDGE_TRIGGER_PIN`, sliding-window per-IP hourly rate limit (`3/hr`), E.164 validation, and Twilio `TimeLimit=210`. |
