# Demo Video Storyboard — Moss (The Last Lighthouse Lost & Found)

- **Target Runtime**: **2:40** (strictly under the 3:00 Devpost limit)
- **Golden First 12 Seconds Rule**: NO title cards, NO slide deck, NO "Hi my name is..." intro at `0:00`. Open immediately on a live speakerphone dialing Moss alongside the real-time WebSocket ConversationRelay frame inspector so judges hear Moss in character by second **0:05**.

---

## Shot-by-Shot Script

| Time | Visual / Screen Framing | Audio / Dialogue / Voiceover | Feature Demonstrated |
| :--- | :--- | :--- | :--- |
| **0:00 – 0:12** | **Split screen**: Left = hand holding real smartphone on speakerphone dialing the Twilio number; Right = live terminal/browser showing `POST /voice` TwiML & incoming `WSS /relay` JSON frames (`setup` -> `hints`). | *(Phone rings once, clicks open)* **Moss (live ElevenLabs TTS)**: *"Last Lighthouse, night desk. Hold on, my brass ledger just chimed. Says you misplaced something recently. Who's calling, or what did you lose?"* | **Golden 12s Hook**: Instant live Twilio ConversationRelay voice immersion + real wire frames. |
| **0:12 – 0:38** | Keep split screen active; highlight streaming `{ type: "text", token, last: false, interruptible: true }` frames flying across the right pane as Moss speaks. | **Caller**: *"Hi Moss, I'm Maya—honestly I lost my sleep this week."*<br>**Moss**: *(streams in <500ms)* *"Got it, Maya—inked your sleep into the brass ledger. Happens more than folks admit. When did you last feel sure you had it?"*<br>**Caller (interrupts mid-sentence!)**: *"Wait—sorry, actually three nights ago by the pier."* | **Gemini 2.5 Flash streaming** + **Live Barge-In** (`interrupt` frame -> `AbortController.abort()`). |
| **0:38 – 1:08** | Close-up on phone keypad + right pane showing `{ type: "dtmf", digit: "2" }` arriving immediately. | **Moss**: *"—fair enough, go ahead. Three things washed onto the shelf tonight: press 1 for a brass compass, 2 for a salt-frosted pocket watch, or 3 for a sea-glass key."*<br>**Caller**: *(presses physical keypad `2` — audible DTMF tone!)*<br>**Moss**: *"Pocket Watch, solid pick. Ticked once when you pressed two. Your lighthouse claim code is DRIFT-HARBOR-42. Want me to ink that shut for tonight?"* | **Barge-in reaction**, **DTMF keypad ritual**, and **dynamic claim code issuance**. |
| **1:08 – 1:25** | Highlight `{ type: "end", handoffData: "{\"claimCode\":\"DRIFT-HARBOR-42\"}" }` on right pane as call hangs up cleanly. | **Caller**: *"Ink it shut, thanks Moss. Goodnight."*<br>**Moss**: *"Ledger's inked, Maya. Next time the fog rolls in, call back with DRIFT-HARBOR-42. Take care of what you still have. Goodnight."* *(Call disconnects cleanly)* | **Clean Act 5 Farewell** + structured ConversationRelay `end` handoff. |
| **1:25 – 1:48** | **Immediate Redial!** Finger taps Redial on smartphone; right pane shows `HMAC-SHA256` lookup hit (zero raw phone number logged). | **VO (crisp, brief)**: *"Watch what happens when I call back five seconds later."*<br>**Moss (Turn 1!)**: *"Wait—ledger tag DRIFT-HARBOR-42. Maya, you called back. Did it stay found this time?"*<br>**Caller**: *"Quick question—are you an AI?"*<br>**Moss**: *"Voice wired into a brass switchboard—more ghost in the copper than flesh and bone."* | **HMAC Callback Memory** + **in-character AI honesty**. |
| **1:48 – 2:15** | Switch to full-screen **Browser Mock Phone** (`http://localhost:3000/`) showing the vintage brass UI, 5-act ribbon, **Sim 7s Silence** button triggering sea-fog check-in, and the **Live Judge Outbound Trigger (PIN + Rate Limit)** card. | **VO**: *"Under the hood, Moss uses a strictly isomorphic three-layer architecture. Our Browser Mock Phone speaks the exact same Twilio ConversationRelay JSON frames as live phone calls—including boolean `interruptible` enforcement to prevent Error 64101, omitted empty `voice` attributes to prevent Error 64106, `applicationReconnect=\"true\"`, and dual HTTP plus WebSocket `X-Twilio-Signature` validation."* | **Isomorphic Browser Booth**, **Silence Watchdog**, **Outbound Trigger**, & **Protocol Craftsmanship**. |
| **2:15 – 2:38** | Quick 10s flash of `docs/ARCHITECTURE.md` Mermaid diagram + terminal running `npm test` (all green) and `npm run simulate` (3 scenarios green). | **VO**: *"In `BRAIN=auto` mode, Gemini 2.5 Flash streams sub-second replies—and if an LLM ever stalls past 3.5 seconds, `AutoBrain` aborts and seamlessly falls back to a multi-variant scripted brain with zero dead air. Everything is MIT-licensed and verified end-to-end by automated protocol replay tests."* | **Dual-Brain Resilience** + **Automated Test Verification**. |
| **2:38 – 2:45** | Clean closing card showing the live Twilio phone number, hosted Web Mock Phone & Outbound Trigger URL, Judge PIN (`LIGHTHOUSE2027`), and GitHub repo URL. | **VO**: *"Dial the Last Lighthouse tonight—Moss will leave the lantern on."* | **Clear Judge CTA** (< 2:45 total!). |

---

## Recording Checklist

- [ ] Test smartphone speakerphone audio level so Moss's TTS and DTMF tone `2` are crisp and clear without echo.
- [ ] Put browser/terminal font size at 140% so JSON wire frames (`"interruptible": true`, `"last": true`, `"type": "hints"`, `"type": "end"`) are legible even at 720p.
- [ ] Mask/redact any real personal phone number on screen (only display the dedicated Twilio project number).
- [ ] Export at 1080p 60fps, upload as Public/Unlisted YouTube video, and verify total length is `<= 2:45`.
