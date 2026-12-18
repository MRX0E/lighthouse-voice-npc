# Moss — Night-Desk Keeper at The Last Lighthouse Lost & Found

> **Twilio Voice AI Hackathon — Track 2: The Voice-First NPC**  
> An atmospheric, voice-first telephone NPC powered by **Twilio ConversationRelay**, **Gemini 2.5 Flash streaming (`BRAIN=auto`) with 3.5s deterministic fallback**, **HMAC-SHA256 privacy-preserving callback memory**, and a strictly isomorphic **Browser Mock Phone** for zero-cost local & web testing.

---

## Why Moss Exists

Most voice bots feel like IVR menus or wall-of-text chatbots awkwardly piped into text-to-speech. **Moss** is designed exclusively for the intimacy of a late-night phone call.

You dial into *The Last Lighthouse Lost & Found*—an unseen coastal tower where the tide washes up both tangible objects (brass keys, stopped pocket watches) and intangible things people misplace (a week of sleep, an unsent apology, last summer's nerve). Over a crisp **2–3 minute five-act telephone arc**, Moss remembers your name and what you lost, invites you to choose a keepsake from tonight's driftwood shelf using **DTMF keypad tones (`1`, `2`, `3`) or natural speech**, reacts naturally when you **interrupt (barge in)** mid-sentence, checks in gently if sea fog drops you into **silence**, and stamps a unique **lighthouse claim code** (e.g. `DRIFT-HARBOR-42`). Hang up and call back immediately, and Moss recognizes your hashed caller ID on the very first line—calling out your previous claim code.

---

## Key Features

- **Strictly Isomorphic 3-Layer Architecture**: `Browser Mock Phone (WSS /mock-relay)` and `Twilio ConversationRelay (POST /voice + WSS /relay)` share the exact same wire JSON protocol (`setup`, `prompt`, `dtmf`, `interrupt` -> `hints`, `text`, `play`, `end`) and drive the exact same `ConversationEngine`. Zero code changes needed when switching from local mock testing to live Twilio phone numbers.
- **Dual-Brain Streaming (`BRAIN=auto`)**: Streams low-latency spoken chunks from **Gemini 2.5 Flash** (or any OpenAI-compatible SSE endpoint) directly into Twilio ConversationRelay TTS. If no API key is configured, the provider errors, or time-to-first-token exceeds **3500ms**, `AutoBrain` aborts the LLM request and seamlessly falls back to a multi-variant handcrafted `ScriptedBrain` within the same turn—preventing dead air.
- **Real Barge-In (`AbortController`)**: Receiving Twilio's `interrupt` frame aborts in-flight LLM streaming in milliseconds so zero stale tokens leak, and Moss opens the next response with a non-repeating in-character acknowledgement (*"—fair enough, go ahead."*).
- **DTMF + Voice Dual-Channel Shelf Ritual**: In Act 3 (`SHELF_RITUAL`), callers can either press **`1`**, **`2`**, or **`3`** on their phone keypad or speak their pick aloud.
- **Three-Stage Sea-Fog Silence Watchdog**: After `7s` of silence, Moss checks the copper wire; after `14s`, offers keypad `1` fallback if the caller's mic failed; after `21s`, says goodnight and sends a clean `{ type: "end" }` hangup frame so calls never burn idle minutes.
- **Privacy-First HMAC Callback Memory**: Caller phone numbers are immediately hashed with **HMAC-SHA256** (`CallbackStore`). Raw phone numbers and call recordings are never stored.
- **Judge Dual Entry Point + Anti-Abuse Guardrails**: Supports both direct dial-in to a live Twilio phone number and an optional web-triggered outbound call (`POST /api/call-me`) guarded by an access PIN (`JUDGE_TRIGGER_PIN`), per-IP hourly rate limiting (`3/hr`), E.164 validation, and a Twilio-enforced `210s` hard `TimeLimit`.

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph L1["Layer 1: Isomorphic Transports"]
    Twilio["Twilio Voice / ConversationRelay\nPOST /voice | WSS /relay"]
    MockUI["Browser Mock Phone UI\nWeb Speech + DTMF + Frame Inspector\nWSS /mock-relay"]
    Outbound["Judge Outbound Trigger\nPOST /api/call-me (PIN + Rate Limit)"]
  end

  subgraph L2["Layer 2: Voice NPC Engine"]
    Engine["ConversationEngine\n5-Act State Machine\nSilence Watchdog | Barge-In | Guardrails"]
    Sanitizer["sanitizeForSpeech\nPlain Spoken <= 45 Words"]
    Store["CallbackStore\nHMAC-SHA256 Phone Hash"]
  end

  subgraph L3["Layer 3: Dual-Brain AI (BRAIN=auto)"]
    Auto["AutoBrain Orchestrator\n3500ms TTFT Deadline + AbortController"]
    Gemini["GeminiStreamBrain\nGemini 2.5 Flash / OpenAI SSE"]
    Scripted["ScriptedBrain\nZero-Latency Multi-Variant Fallback"]
  end

  Twilio <-->|"Strict Twilio JSON Frames"| Engine
  MockUI <-->|"Identical Twilio JSON Frames"| Engine
  Outbound -->|"Twilio REST Calls API\nTimeLimit=210s"| Twilio
  Engine <--> Sanitizer
  Engine <--> Store
  Engine <--> Auto
  Auto -->|"Primary Streaming"| Gemini
  Auto -->|"3.5s Timeout / Error Fallback"| Scripted
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for full sequence diagrams, five-act state transitions, and ASCII architecture diagrams.

---

## Zero-Config Local Quickstart (No API Keys Required)

Requirements: **Node.js >= 20**

```bash
# 1. Install dependencies
npm install

# 2. Start the server immediately (zero .env secrets needed!)
npm start
```

Open **`http://localhost:3000/`** in your browser to use the **Vintage Brass Lighthouse Mock Phone**:
1. Click **Dial Moss** to connect via `ws://localhost:3000/mock-relay`.
2. Speak via Web Speech API mic, type in the prompt box, click quick chips, or press **`1` / `2` / `3`** on the tactile DTMF keypad (complete with Web Audio dual-tone telephone synthesis).
3. Test **Barge-In (Interrupt)** and **Sim 7s Silence** right from the switchboard, while inspecting every live Twilio ConversationRelay JSON frame in the right-hand wire monitor.
4. Finish a call to receive a claim code, hang up, and click **Dial Moss** again with the same caller number to watch Moss instantly recognize your HMAC callback tag.

### Run Automated Tests & 3-Scenario CLI Simulation

```bash
# TypeScript strict check
npm run typecheck

# Full test suite (5-act engine, protocol lifelines, HTTP+WS signature check, 3.5s LLM fallback)
npm test

# Replay 3 complete end-to-end call scenarios with wire frame validation & latency stats
npm run simulate
```

---

## Live Twilio Cutover Guide (30 Minutes, Zero Code Changes)

Once you have an upgraded Twilio account with ConversationRelay enabled and a Voice-capable phone number:

1. **Enable ConversationRelay**: In Twilio Console, go to `Voice > ConversationRelay`, complete onboarding, and accept the Predictive and Generative AI/ML Features Addendum.
2. **Deploy Behind HTTPS / WSS**: Deploy this Node server (e.g. behind **Caddy** or **Nginx** with WebSocket `Upgrade` / `Connection "upgrade"` headers on `/relay`) at `https://your-domain.example.com`.
3. **Create `.env`** (copy from `.env.example`, never commit `.env`):
   ```ini
   PORT=3000
   PUBLIC_BASE_URL=https://your-domain.example.com
   TRANSPORT=twilio
   TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
   TWILIO_AUTH_TOKEN=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
   TWILIO_PHONE_NUMBER=+1xxxxxxxxxx
   TWILIO_VALIDATE_SIGNATURE=true
   TWILIO_TTS_PROVIDER=ElevenLabs
   # Leave blank to omit voice attribute (prevents Twilio Error 64106)
   TWILIO_VOICE=
   TWILIO_TRANSCRIPTION_PROVIDER=Deepgram
   BRAIN=auto
   GEMINI_API_KEY=your_gemini_api_key
   GEMINI_MODEL=gemini-2.5-flash
   ENABLE_OUTBOUND_TRIGGER=true
   JUDGE_TRIGGER_PIN=LIGHTHOUSE2027
   OUTBOUND_RATE_LIMIT_PER_HOUR=3
   MAX_CALL_DURATION_SECONDS=210
   ```
4. **Configure Phone Number Webhook**: Under `Phone Numbers > Manage > Active numbers`, set **A call comes in** to Webhook `https://your-domain.example.com/voice` (`HTTP POST`).
5. **Verify Live**: Dial your Twilio number (or trigger an outbound call from the web UI using your PIN), test barge-in, press `2` during the shelf ritual, note your claim code, hang up, and call back to hear Moss greet you by claim code on turn one.

---

## Protocol Compliance & Security Hardening

Enforced at runtime (`assertValidTwilioOutboundFrame`) and verified in `tests/relayProtocol.test.ts`:

| Lifeline | Implementation |
| :--- | :--- |
| **Prevent Twilio Error `64101`** | Every outbound WebSocket `text` and `play` frame strictly uses **boolean** `interruptible` (`true`/`false`), never TwiML string enums (`"any"`/`"none"`). |
| **Prevent Twilio Error `64106`** | When `TWILIO_VOICE` is empty, unset, or a placeholder (`<...>`), `POST /voice` completely omits the `voice` attribute from `<ConversationRelay>`. |
| **Turn Flush Guarantee** | Every Moss conversational turn terminates with a `text` frame carrying `last: true`. |
| **Reconnect Resilience** | `<ConversationRelay applicationReconnect="true">` is always enabled, and `setup` with `connectionType === "reconnect"` restores the in-memory session seamlessly without re-greeting. |
| **Domain STT Hints** | Immediately after `setup`, the server emits `{ type: "hints", hints: "Moss, lighthouse, ledger, claim code, ember, harbor, brass, memory" }`. |
| **Dual HTTP + WS Signature Verification** | When `TWILIO_VALIDATE_SIGNATURE=true`, `X-Twilio-Signature` (HMAC-SHA1 + `timingSafeEqual`) is enforced on `POST /voice`, `POST /voice/after`, **and** the WebSocket upgrade handshake on `/relay` (forged signatures rejected with `403`). |
| **Invalid Frame Isolation** | Malformed JSON, incomplete `setup`, or unknown inbound WS frames emit **zero** outbound frames. |

---

## Privacy & Safety

- **Zero Raw PII Storage**: Caller phone numbers are normalized and one-way hashed via `HMAC-SHA256` before lookup or storage. No call audio is recorded or stored by this server.
- **Spoken Hygiene**: `sanitizeForSpeech` removes Markdown symbols, `*sighs*` stage directions, and parentheticals so TTS never reads markup aloud, capping turns to `<= 45` words.
- **Voice Safety Guardrails**: Honest in-character response when asked *"Are you an AI?"*, calm two-strike de-escalation for abusive callers, and immediate out-of-character 988 crisis resource guidance if self-harm language is detected.

---

## Repository Structure

```text
lighthouse-voice-npc/
├── src/
│   ├── types/events.ts               # Wire frames, runtime schema guard, engine events
│   ├── engine/
│   │   ├── persona.ts                # Moss persona, sanitizeForSpeech, claim code & extractors
│   │   ├── callbackStore.ts          # HMAC-SHA256 privacy-preserving callback memory
│   │   └── conversationEngine.ts     # 5-act state machine, silence watchdog, barge-in, guardrails
│   ├── brain/
│   │   ├── scriptedBrain.ts          # Zero-latency multi-variant deterministic brain
│   │   ├── geminiStreamBrain.ts      # Gemini 2.5 Flash & OpenAI-compatible SSE streaming
│   │   └── autoBrain.ts              # BRAIN=auto 3.5s TTFT timeout fallback orchestrator
│   ├── transport/
│   │   ├── twilioRelay.ts            # TwiML, dual HTTP/WS signature validation, /relay, /api/call-me
│   │   └── mockRelay.ts              # Isomorphic /mock-relay adapter for Browser Mock Phone
│   └── server.ts                     # Express + WebSocket upgrade server & graceful shutdown
├── public/                           # Vintage brass Browser Mock Phone UI & live frame monitor
├── scripts/simulate.ts               # 3-scenario CLI call replay & protocol verifier
├── tests/                            # Vitest unit, protocol lifeline, and fallback suites
└── docs/                             # Architecture diagrams, Devpost draft, video storyboard
```

---

## License

Released under the [MIT License](LICENSE).
