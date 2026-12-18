# Devpost Submission Draft — Moss: Night-Desk Keeper at The Last Lighthouse Lost & Found

> **Hackathon**: Twilio Voice AI Hackathon  
> **Track**: Track 2 — The Voice-First NPC  
> **Project Name**: **Moss — The Last Lighthouse Lost & Found**  
> **Tagline**: Dial an unseen coastal lighthouse where an AI night-desk keeper logs what you lost, plays DTMF shelf rituals, handles real barge-in, and remembers your claim code when you call back.

---

## Inspiration

Phone calls are uniquely intimate—especially late at night when there is no screen, no menu tree, and no visual safety net. Yet most modern "voice AI" demos feel like text chatbots awkwardly read aloud: verbose paragraphs, robotic turn-taking, and zero awareness of telephone ergonomics like DTMF tones, silence, or mid-sentence interruptions.

We wanted to build a **true voice-first NPC** that could *only* feel this alive over a phone line: **Moss**, the dry-humored, quietly observant night-desk keeper at *The Last Lighthouse Lost & Found*, where both physical objects (brass keys, stopped watches) and intangible losses (a week of sleep, an unsent apology, old courage) wash ashore with the tide.

---

## What It Does

When you dial into the Last Lighthouse (or trigger a call from our web booth), Moss guides you through a crisp **2–3 minute five-act telephone arc**:

1. **Act 1 — Opening (`OPENING`)**: Moss answers immediately in character (*"Last Lighthouse, night desk. Hold on, my brass ledger just chimed..."*). If you've called before, Moss skips the intro and greets you by your previous **claim code** on turn one.
2. **Act 2 — Intake (`INTAKE`)**: Moss remembers your name and whatever you misplaced—tangible or metaphorical—and inks it into tonight's brass ledger.
3. **Act 3 — The Driftwood Shelf Ritual (`SHELF_RITUAL`)**: Moss reads three miniature relics washed ashore tonight and invites you to **press `1`, `2`, or `3` on your phone keypad (DTMF) or speak your choice aloud**—supporting both channels seamlessly.
4. **Act 4 — Lighthouse Claim Code (`CLAIM_CODE`)**: Moss reacts specifically to your chosen keepsake, derives a memorable nautical claim code (e.g. `DRIFT-HARBOR-42`), and saves it using **HMAC-SHA256 phone-number hashing** (never storing raw phone numbers or audio recordings).
5. **Act 5 — Farewell (`FAREWELL`)**: Moss closes the brass ledger with a quiet coastal goodnight and gracefully ends the call with structured `handoffData`.

Along the way, three voice-native mechanics elevate Moss beyond a standard LLM wrapper:
- **Instant Barge-In Reactions**: Interrupt Moss mid-sentence and an `AbortController` kills the in-flight Gemini stream in milliseconds; Moss catches himself naturally (*"—fair enough, go ahead."*).
- **Three-Stage Sea-Fog Silence Watchdog**: Silence at `7s` prompts a gentle wire check; `14s` offers keypad `1` fallback if your mic dropped; `21s` says goodnight and sends a clean `end` frame so idle calls never burn minutes.
- **Zero-Config Browser Mock Phone + Live Judge Trigger**: Judges can dial our Twilio number directly, click **Call Me** with the judge PIN on our hosted page, or test instantly with zero phone fees in the vintage brass Browser Mock Phone featuring a live ConversationRelay JSON wire inspector.

---

## How We Built It

We designed a **strictly isomorphic three-layer TypeScript architecture** (Node.js + Express + `ws`):

- **Layer 1 — Isomorphic Transports (`twilioRelay.ts` & `mockRelay.ts`)**: Both Twilio's real `WSS /relay` and our browser's `WSS /mock-relay` speak the exact same ConversationRelay wire JSON (`setup`, `prompt`, `dtmf`, `interrupt` -> `hints`, `text`, `play`, `end`). Every outbound frame passes a runtime protocol validator (`assertValidTwilioOutboundFrame`).
- **Layer 2 — Decoupled Voice Engine (`conversationEngine.ts`, `persona.ts`, `callbackStore.ts`)**: Drives the five-act state machine, enforces spoken-word cleanliness (`sanitizeForSpeech` removes Markdown/stage directions like `*sighs*` and caps every turn at `<= 45` words), runs the silence watchdog, manages safety guardrails, and persists hashed callback records via `HMAC-SHA256`.
- **Layer 3 — Dual-Brain Streaming (`autoBrain.ts`, `geminiStreamBrain.ts`, `scriptedBrain.ts`)**: In default `BRAIN=auto` mode, Moss streams real-time SSE chunks from **Gemini 2.5 Flash** straight into Twilio TTS for low time-to-first-token. If an API key isn't configured, the LLM errors, or the first token takes longer than **3500ms**, `AutoBrain` aborts the LLM call and seamlessly falls back to a handcrafted multi-variant `ScriptedBrain` inside the exact same turn.

---

## Challenges We Ran Into

Building production-grade **Twilio ConversationRelay** voice apps taught us several sharp protocol lessons that we turned into automated regression assertions:

1. **The `interruptible` Type Trap (Error `64101`)**: TwiML `<ConversationRelay interruptible="any">` uses string enums, *but* WebSocket `text` and `play` frames strictly require **boolean** `interruptible` (`true`/`false`)—sending a string immediately terminates the live call with Error `64101`. We locked this down with both TypeScript types and a runtime frame validator tested across full session replays.
2. **The Empty `voice` Attribute Trap (Error `64106`)**: Rendering `voice=""` or a placeholder in `<ConversationRelay>` crashes call setup with Error `64106`. Our TwiML builder strictly omits `voice` whenever `TWILIO_VOICE` is unset.
3. **Preventing Double Greetings While Supporting Direct WebSocket Replays**: Live Twilio calls speak `welcomeGreeting` from TwiML before WebSocket audio starts, whereas Browser Mock Phone / WS replays expect the opening over WebSocket. Injecting `<Parameter name="greetingDeliveredByTwiml" value="true" />` cleanly unifies both worlds without duplicating speech.
4. **Securing Both HTTP Webhooks and WebSocket Handshakes**: Standard Express middleware only validates `POST /voice`. We implemented dual HMAC-SHA1 `X-Twilio-Signature` verification on HTTP routes **and** the raw Node `http.Server` `upgrade` event for `/relay`, alongside `applicationReconnect="true"` session restoration.

---

## Accomplishments That We're Proud Of

- **Zero Dead Air**: Combining streaming Gemini 2.5 Flash with an automatic 3.5-second TTFT fallback to multi-variant scripted prose guarantees lively improvisational voice dialogue that *never* stalls.
- **100% Protocol-Verified Test Suite**: Automated tests verify the five-act state machine, HMAC callback privacy, barge-in stream abort, 3-stage silence watchdog, 3500ms LLM timeout fallback, HTTP + WS `X-Twilio-Signature` rejection (`403`), and strict ConversationRelay wire schema compliance—plus a 3-scenario CLI call simulator (`npm run simulate`).
- **Tactile Browser Switchboard**: Anyone can experience Moss locally or online in seconds with Web Audio DTMF tones, Web Speech API mic input, barge-in simulation, and a real-time ConversationRelay JSON frame inspector.

---

## What We Learned

Designing for voice means writing for the ear, not the eye: keeping every response to 1–3 crisp sentences (`<= 45` words), stripping stage cues before TTS ever sees them, giving callers clear keypad anchors (`1`, `2`, `3`) when microphones or noisy rooms fail, and treating latency budgets (`3.5s` TTFT ceiling) and interruptions as first-class state machine events.

---

## What's Next for The Last Lighthouse

- **Cross-Caller Driftwood Exchange**: Allowing callers to optionally leave an anonymous, moderated single-sentence keepsake on the driftwood shelf for a future midnight caller to discover.
- **Subtle Coastal Soundscapes via ConversationRelay `play` Frames**: Layering short brass bell chimes and distant foghorn cues between acts using strict boolean-interruptible `play` frames.
- **Multilingual Night Shift**: Expanding ConversationRelay `hints` and `lang` negotiation so travelers calling in different languages receive the same atmospheric lighthouse experience.

---

## Built With

`Twilio ConversationRelay` · `Twilio Programmable Voice` · `Gemini 2.5 Flash` · `Node.js` · `TypeScript` · `Express` · `WebSockets (ws)` · `Vitest` · `Web Speech API` · `Web Audio API`

---

## Judge Testing Instructions (Fill In Live Values At Cutover)

- **Option 1 — Direct Dial-In (Live Phone)**: Call **`+1 (XXX) XXX-XXXX`** from any phone.
  1. Tell Moss your name and something you lost (physical or intangible).
  2. Try interrupting Moss mid-sentence to test live barge-in.
  3. During the shelf ritual, press **`1`**, **`2`**, or **`3`** on your keypad (or speak your choice).
  4. Remember the **claim code** Moss gives you, finish the call, and **call back immediately**—Moss will recognize your hashed caller ID and greet you by your claim code on the first turn!
- **Option 2 — Web Outbound Trigger ("Call Me")**: Visit **`https://<your-hosted-url>/`**, enter your E.164 phone number and Judge Access PIN **`LIGHTHOUSE2027`**, and click **Call Me (Live Twilio)** (rate-limited to 3 calls/IP/hour, `210s` max duration).
- **Option 3 — Instant Zero-Cost Browser Mock Phone**: On the same hosted page (or locally via `npm install && npm start` at `http://localhost:3000/`), click **Dial Moss** to run an isomorphic ConversationRelay session in the browser with live JSON wire frames.
