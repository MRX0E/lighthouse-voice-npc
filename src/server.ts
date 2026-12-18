import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { AutoBrain } from './brain/autoBrain.js';
import { GeminiStreamBrain } from './brain/geminiStreamBrain.js';
import { ScriptedBrain } from './brain/scriptedBrain.js';
import { CallbackStore } from './engine/callbackStore.js';
import { ConversationEngine } from './engine/conversationEngine.js';
import { LIGHTHOUSE_TITLE, MOSS_NAME } from './engine/persona.js';
import { attachMockRelaySocket } from './transport/mockRelay.js';
import {
  HourlyRateLimiter,
  attachTwilioRelaySocket,
  createTwilioHttpRouter,
  validateTwilioWsUpgradeRequest,
  type TwilioRelayConfig,
} from './transport/twilioRelay.js';
import type { BrainMode, VoiceBrain } from './types/events.js';

export interface AppConfig {
  port: number;
  publicBaseUrl: string;
  transportMode: 'mock' | 'twilio';
  brainMode: BrainMode;
  geminiApiKey?: string;
  geminiModel: string;
  llmApiKey?: string;
  llmBaseUrl: string;
  llmModel: string;
  llmFirstTokenTimeoutMs: number;
  silenceTimeoutMs: number;
  enableSilenceTimers: boolean;
  callbackHmacSecret?: string;
  callbackStorePath?: string;
  twilio: TwilioRelayConfig;
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value.trim() === '') return defaultValue;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function parsePositiveInt(value: string | undefined, defaultValue: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = parsePositiveInt(env.PORT, 3000);
  const publicBaseUrl = (env.PUBLIC_BASE_URL || `http://localhost:${port}`)
    .trim()
    .replace(/\/+$/, '');

  const rawBrain = (env.BRAIN || 'auto').trim().toLowerCase();
  const brainMode: BrainMode =
    rawBrain === 'llm' || rawBrain === 'scripted' ? rawBrain : 'auto';

  const rawTransport = (env.TRANSPORT || 'mock').trim().toLowerCase();
  const transportMode: 'mock' | 'twilio' =
    rawTransport === 'twilio' ? 'twilio' : 'mock';

  return {
    port,
    publicBaseUrl,
    transportMode,
    brainMode,
    geminiApiKey: env.GEMINI_API_KEY?.trim() || undefined,
    geminiModel: (env.GEMINI_MODEL || 'gemini-2.5-flash').trim(),
    llmApiKey: env.LLM_API_KEY?.trim() || undefined,
    llmBaseUrl: (env.LLM_BASE_URL || 'https://api.openai.com/v1').trim(),
    llmModel: (env.LLM_MODEL || 'gpt-4o-mini').trim(),
    llmFirstTokenTimeoutMs: parsePositiveInt(env.LLM_FIRST_TOKEN_TIMEOUT_MS, 3500),
    silenceTimeoutMs: parsePositiveInt(env.SILENCE_TIMEOUT_MS, 7000),
    enableSilenceTimers: true,
    callbackHmacSecret: env.CALLBACK_HMAC_SECRET?.trim() || undefined,
    callbackStorePath: env.CALLBACK_STORE_PATH?.trim() || undefined,
    twilio: {
      publicBaseUrl,
      twilioAccountSid: env.TWILIO_ACCOUNT_SID?.trim() || undefined,
      twilioAuthToken: env.TWILIO_AUTH_TOKEN?.trim() || undefined,
      twilioPhoneNumber: env.TWILIO_PHONE_NUMBER?.trim() || undefined,
      validateSignature: parseBool(env.TWILIO_VALIDATE_SIGNATURE, false),
      ttsProvider: (env.TWILIO_TTS_PROVIDER || 'ElevenLabs').trim(),
      voice: env.TWILIO_VOICE?.trim() || undefined,
      transcriptionProvider: (env.TWILIO_TRANSCRIPTION_PROVIDER || 'Deepgram').trim(),
      enableOutboundTrigger: parseBool(env.ENABLE_OUTBOUND_TRIGGER, false),
      judgeTriggerPin: env.JUDGE_TRIGGER_PIN?.trim() || undefined,
      outboundRateLimitPerHour: parsePositiveInt(env.OUTBOUND_RATE_LIMIT_PER_HOUR, 3),
      maxCallDurationSeconds: parsePositiveInt(env.MAX_CALL_DURATION_SECONDS, 210),
    },
  };
}

export interface LighthouseAppInstance {
  app: express.Express;
  server: http.Server;
  engine: ConversationEngine;
  callbackStore: CallbackStore;
  brain: AutoBrain;
  config: AppConfig;
  close: () => Promise<void>;
}

export function createLighthouseServer(
  overrides: Partial<AppConfig> & {
    customBrain?: VoiceBrain;
    callbackStore?: CallbackStore;
    rateLimiter?: HourlyRateLimiter;
    hangupDelayMs?: number;
  } = {},
): LighthouseAppInstance {
  const baseConfig = loadConfigFromEnv();
  const config: AppConfig = {
    ...baseConfig,
    ...overrides,
    twilio: {
      ...baseConfig.twilio,
      ...(overrides.twilio ?? {}),
    },
  };

  const callbackStore =
    overrides.callbackStore ??
    new CallbackStore({
      hmacSecret: config.callbackHmacSecret,
      filePath: config.callbackStorePath,
    });

  const scriptedBrain = new ScriptedBrain();
  let llmBrain: VoiceBrain | undefined = overrides.customBrain;
  if (!llmBrain && (config.geminiApiKey || config.llmApiKey)) {
    llmBrain = new GeminiStreamBrain({
      geminiApiKey: config.geminiApiKey,
      geminiModel: config.geminiModel,
      llmApiKey: config.llmApiKey,
      llmBaseUrl: config.llmBaseUrl,
      llmModel: config.llmModel,
    });
  }

  const brain = new AutoBrain({
    mode: config.brainMode,
    llmBrain,
    scriptedBrain,
    firstTokenTimeoutMs: config.llmFirstTokenTimeoutMs,
  });

  const engine = new ConversationEngine({
    brain,
    callbackStore,
    silenceTimeoutMs: config.silenceTimeoutMs,
    maxCallDurationSeconds: config.twilio.maxCallDurationSeconds,
    enableSilenceTimers: config.enableSilenceTimers,
  });

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());

  // Health & non-sensitive runtime status endpoint
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      npc: MOSS_NAME,
      setting: LIGHTHOUSE_TITLE,
      transportMode: config.transportMode,
      brainMode: config.brainMode,
      brainActive: brain.name,
      llmConfigured: brain.isLlmEnabled(),
      signatureValidation: config.twilio.validateSignature,
      outboundTriggerEnabled: config.twilio.enableOutboundTrigger,
      storedHashedCallbacks: callbackStore.size(),
    });
  });

  // Public UI configuration (strictly non-sensitive display metadata)
  app.get('/api/config', (_req, res) => {
    res.json({
      npc: MOSS_NAME,
      setting: LIGHTHOUSE_TITLE,
      transportMode: config.transportMode,
      brainMode: config.brainMode,
      brainActive: brain.name,
      llmConfigured: brain.isLlmEnabled(),
      livePhoneNumber: config.twilio.twilioPhoneNumber || null,
      outboundTriggerEnabled: config.twilio.enableOutboundTrigger,
      pinRequired: Boolean(config.twilio.judgeTriggerPin),
      maxCallDurationSeconds: config.twilio.maxCallDurationSeconds,
      silenceTimeoutMs: config.silenceTimeoutMs,
    });
  });

  // Twilio Voice webhooks & Judge Outbound Call trigger
  app.use(
    createTwilioHttpRouter({
      config: config.twilio,
      callbackStore,
      rateLimiter: overrides.rateLimiter,
    }),
  );

  // Serve Browser Mock Phone static frontend (works in both src/ and dist/ builds)
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidatePublic = path.resolve(currentDir, '..', 'public');
  const publicDir = fs.existsSync(candidatePublic)
    ? candidatePublic
    : path.resolve(process.cwd(), 'public');
  app.use(express.static(publicDir));

  const server = http.createServer(app);
  const twilioWss = new WebSocketServer({ noServer: true });
  const mockWss = new WebSocketServer({ noServer: true });

  twilioWss.on('connection', (ws) => {
    attachTwilioRelaySocket(ws, engine, {
      hangupDelayMs: overrides.hangupDelayMs ?? config.twilio.hangupDelayMs,
    });
  });

  mockWss.on('connection', (ws) => {
    attachMockRelaySocket(ws, engine, {
      hangupDelayMs: overrides.hangupDelayMs ?? config.twilio.hangupDelayMs,
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '/').split('?')[0];

    if (pathname === '/relay') {
      if (!validateTwilioWsUpgradeRequest(req, config.twilio)) {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nInvalid X-Twilio-Signature',
        );
        socket.destroy();
        return;
      }
      twilioWss.handleUpgrade(req, socket, head, (ws) => {
        twilioWss.emit('connection', ws, req);
      });
      return;
    }

    if (pathname === '/mock-relay') {
      mockWss.handleUpgrade(req, socket, head, (ws) => {
        mockWss.emit('connection', ws, req);
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  const close = async (): Promise<void> => {
    engine.shutdown();
    for (const client of twilioWss.clients) {
      client.terminate();
    }
    for (const client of mockWss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => twilioWss.close(() => resolve()));
    await new Promise<void>((resolve) => mockWss.close(() => resolve()));
    await new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => (err ? reject(err) : resolve()));
    });
  };

  return { app, server, engine, callbackStore, brain, config, close };
}

// Start standalone HTTP/WS server when executed directly
const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const instance = createLighthouseServer();
  instance.server.listen(instance.config.port, () => {
    const { port, transportMode, brainMode } = instance.config;
    console.log(
      `[Lighthouse] ${MOSS_NAME} is on duty at http://localhost:${port}`,
    );
    console.log(
      `[Lighthouse] Transport=${transportMode} | Brain=${brainMode} (${instance.brain.name}) | SignatureValidation=${instance.config.twilio.validateSignature}`,
    );
    console.log(
      `[Lighthouse] Browser Mock Phone: http://localhost:${port}/ | Twilio Webhook: POST /voice | WS: /relay & /mock-relay`,
    );
  });

  const gracefulExit = async (signal: string) => {
    console.log(`\n[Lighthouse] Received ${signal}. Closing brass ledger...`);
    await instance.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void gracefulExit('SIGINT'));
  process.on('SIGTERM', () => void gracefulExit('SIGTERM'));
}
