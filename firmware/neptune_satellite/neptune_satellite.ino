/*
 * Neptune-AI Voice Satellite Firmware v2.0 MAX (ESP32-S3 N16R8)
 *
 * Hardware:
 *   - Board:   ESP32-S3-DevKitC-1 (N16R8: 16MB Flash, 8MB OPI PSRAM)
 *   - Mic:     INMP441   (VDD=3.3V, GND=GND, L/R=GND, SCK=4, WS=5, SD=6)
 *   - Amp:     MAX98357A (VIN=5V,   GND=GND, BCLK=15, LRC=16, DIN=7)
 *   - Button:  On-board BOOT button (GPIO 0) for Push-to-Talk
 *   - LED:     On-board RGB LED (GPIO 48) for live status feedback
 *
 * Arduino IDE Settings (ESP32 Core 3.x):
 *   - Board:           ESP32S3 Dev Module
 *   - PSRAM:           OPI PSRAM
 *   - Flash Size:      16MB (128Mb)
 *   - USB CDC On Boot: Enabled (if using USB port for Serial Monitor)
 *
 * v2.0 MAX Features:
 *   1. Fast Binary Voice API (POST /api/voice/satellite): raw WAV in -> raw Piper WAV out
 *      (zero Base64 overhead, ~33% smaller payloads, faster response).
 *   2. Continuous Follow-Up Mode: after Neptune replies, mic stays open for 4.5s so you can
 *      ask follow-up questions hands-free without pressing BOOT again.
 *   3. Live Satellite Hub & Push Audio (GET /api/satellites/poll): auto-registers in the
 *      Neptune Cockpit, syncs room/volume/mute live, and plays Broadcasts & Alerts pushed
 *      from the Cockpit or Home Assistant.
 *   4. Synced Wall Display: every question you ask the satellite pops up visual cards &
 *      images on https://192.168.1.16/display.html automatically.
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ESP_I2S.h>
#include <math.h>

// ===================== USER CONFIGURATION =====================
const char* WIFI_SSID         = "MASROF";
const char* WIFI_PASSWORD     = "MASROF203040";

// Your Neptune-AI server base URL (via Caddy HTTPS on 192.168.1.16)
const char* NEPTUNE_HOST      = "https://192.168.1.16";
const char* NEPTUNE_API_KEY   = ""; // Leave empty if not set in /opt/neptune/.env

// Room name shown in the Neptune Cockpit Satellite Hub
const char* SATELLITE_ROOM    = "Office";

// Trigger & Conversation Settings (Mechanical Red Switch wired to GPIO 0 + GND)
const bool  CLAP_TO_WAKE      = false; // false = Mechanical Red Switch / BOOT button only (zero false triggers!)
const int   CLAP_PEAK_THRESH  = 4200;  // Only used if CLAP_TO_WAKE = true
const bool  HANDS_FREE_VAD    = false; // true = loud voice triggers mic + BOOT button
const bool  FOLLOWUP_ENABLED  = true;  // true = listen 4.5s after reply for follow-up
const int   FOLLOWUP_WAIT_MS  = 4500;  // How long to wait for follow-up speech
const int   VAD_START_THRESH  = 900;   // Mic level to trigger hands-free / follow-up speech
const int   VAD_SILENCE_THRESH = 220;  // Mic level considered silence (low enough for normal room voice)
const int   SILENCE_STOP_MS   = 1000;  // Stop recording 1.0s after you finish speaking
const int   MAX_RECORD_SEC    = 7;     // Max utterance length in seconds
const int   POLL_INTERVAL_MS  = 1200;  // Check for intercom / broadcasts every 1.2s
// ==============================================================

// Pin Definitions (ESP32-S3 N16R8 Safe GPIOs)
#define MIC_SCK   4
#define MIC_WS    5
#define MIC_SD    6

#define SPK_BCLK  15
#define SPK_LRC   16
#define SPK_DIN   7

#define BOOT_BTN  0
#define RGB_PIN   48

static const char*    FIRMWARE_VER    = "2.3-office";
static const uint32_t MIC_SAMPLE_RATE = 16000;
static const size_t   MAX_PCM_SAMPLES = MIC_SAMPLE_RATE * MAX_RECORD_SEC;
static const size_t   MAX_WAV_BYTES   = 44 + (MAX_PCM_SAMPLES * sizeof(int16_t));
static const size_t   MAX_RESP_BYTES  = 1536 * 1024; // 1.5 MB PSRAM for Piper WAV

I2SClass i2sMic;
I2SClass i2sSpk;
uint32_t currentSpkRate = 22050;

uint8_t* wavBuffer  = nullptr;
uint8_t* respBuffer = nullptr;

String satelliteId  = "neptune-sat";
float  speakerVolume = 0.75f;
bool   isMuted       = false;
unsigned long lastPollMs  = 0;
unsigned long firstClapMs = 0;
unsigned long lastClapMs  = 0;

// --------------------- Status RGB LED ---------------------
void setStatusLed(uint8_t r, uint8_t g, uint8_t b) {
#ifdef RGB_BUILTIN
  rgbLedWrite(RGB_PIN, r, g, b);
#else
  (void)r; (void)g; (void)b;
#endif
}

// --------------------- Audio Chimes ---------------------
void setSpeakerRate(uint32_t rate) {
  if (rate == currentSpkRate) return;
  i2sSpk.end();
  i2sSpk.setPins(SPK_BCLK, SPK_LRC, SPK_DIN);
  i2sSpk.begin(I2S_MODE_STD, rate, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO);
  currentSpkRate = rate;
}

void flushSpeakerSilence() {
  int16_t zeros[256] = {0};
  for (int i = 0; i < 4; i++) {
    i2sSpk.write((uint8_t*)zeros, sizeof(zeros));
  }
}

void playTone(float freqHz, int durationMs, float vol = 0.25f) {
  if (isMuted) return;
  setSpeakerRate(16000);
  const int totalSamples = (16000 * durationMs) / 1000;
  int16_t buf[256];
  int written = 0;
  float effVol = vol * speakerVolume;

  while (written < totalSamples) {
    int count = min(256, totalSamples - written);
    for (int i = 0; i < count; i++) {
      float t = (float)(written + i) / 16000.0f;
      float env = 1.0f;
      if (written + i < 120) env = (float)(written + i) / 120.0f;
      else if (totalSamples - (written + i) < 120) env = (float)(totalSamples - (written + i)) / 120.0f;
      buf[i] = (int16_t)(sinf(2.0f * PI * freqHz * t) * 32767.0f * effVol * env);
    }
    i2sSpk.write((uint8_t*)buf, count * sizeof(int16_t));
    written += count;
  }
  flushSpeakerSilence();
}

void playBootChime()     { playTone(523.25f, 100); delay(15); playTone(659.25f, 100); delay(15); playTone(783.99f, 160); }
void playWakeChime()     { playTone(587.33f, 80);  delay(15); playTone(880.00f, 120); }
void playFollowupChime() { playTone(783.99f, 70, 0.16f); }
void playDoneChime()     { playTone(659.25f, 70, 0.16f); }
void playAnnounceChime() { playTone(523.25f, 90);  delay(20); playTone(783.99f, 130); }
void playErrorChime()    { playTone(220.00f, 160, 0.25f); delay(30); playTone(185.00f, 200, 0.25f); }

// --------------------- WAV Helpers ---------------------
void writeWavHeader(uint8_t* dst, uint32_t pcmBytes, uint32_t sampleRate) {
  uint32_t fileSize = pcmBytes + 36;
  uint32_t byteRate = sampleRate * 2;
  memcpy(dst + 0, "RIFF", 4);
  memcpy(dst + 4, &fileSize, 4);
  memcpy(dst + 8, "WAVE", 4);
  memcpy(dst + 12, "fmt ", 4);
  uint32_t fmtSize = 16;   memcpy(dst + 16, &fmtSize, 4);
  uint16_t audioFmt = 1;   memcpy(dst + 20, &audioFmt, 2);
  uint16_t channels = 1;   memcpy(dst + 22, &channels, 2);
  memcpy(dst + 24, &sampleRate, 4);
  memcpy(dst + 28, &byteRate, 4);
  uint16_t blockAlign = 2; memcpy(dst + 32, &blockAlign, 2);
  uint16_t bits = 16;      memcpy(dst + 34, &bits, 2);
  memcpy(dst + 36, "data", 4);
  memcpy(dst + 40, &pcmBytes, 4);
}

void playWavFromMemory(const uint8_t* wav, size_t len) {
  if (len <= 44 || memcmp(wav, "RIFF", 4) != 0) {
    Serial.println("[SPK] Invalid WAV response.");
    return;
  }

  uint32_t sampleRate = 22050;
  memcpy(&sampleRate, wav + 24, 4);
  if (sampleRate < 8000 || sampleRate > 48000) sampleRate = 22050;

  size_t offset = 12;
  size_t dataOffset = 44;
  size_t dataSize = len - 44;
  while (offset + 8 < len) {
    uint32_t chunkSize = 0;
    memcpy(&chunkSize, wav + offset + 4, 4);
    if (memcmp(wav + offset, "data", 4) == 0) {
      dataOffset = offset + 8;
      dataSize = min((size_t)chunkSize, len - dataOffset);
      break;
    }
    offset += 8 + chunkSize;
  }

  Serial.printf("[SPK] Playing WAV (%u Hz, %u bytes, vol=%.0f%%)...\n",
                sampleRate, (unsigned)dataSize, speakerVolume * 100.0f);
  setStatusLed(0, 28, 32); // Cyan = Speaking
  setSpeakerRate(sampleRate);

  const size_t chunkSamples = 512;
  int16_t outBuf[chunkSamples];
  const int16_t* pcm = (const int16_t*)(wav + dataOffset);
  size_t totalSamples = dataSize / sizeof(int16_t);

  size_t idx = 0;
  while (idx < totalSamples) {
    size_t n = min(chunkSamples, totalSamples - idx);
    for (size_t i = 0; i < n; i++) {
      outBuf[i] = (int16_t)(pcm[idx + i] * speakerVolume);
    }
    i2sSpk.write((uint8_t*)outBuf, n * sizeof(int16_t));
    idx += n;
  }
  flushSpeakerSilence();
}

// --------------------- Stream HTTP Body into PSRAM ---------------------
size_t readHttpToPsram(HTTPClient& http, uint8_t* dst, size_t maxBytes) {
  WiFiClient* stream = http.getStreamPtr();
  int contentLen = http.getSize();
  size_t totalRead = 0;
  unsigned long lastDataMs = millis();

  while (http.connected() && (contentLen > 0 || contentLen == -1)) {
    size_t avail = stream->available();
    if (avail > 0) {
      size_t toRead = min(avail, maxBytes - totalRead);
      if (toRead == 0) break;
      int n = stream->readBytes(dst + totalRead, toRead);
      if (n > 0) {
        totalRead += n;
        if (contentLen > 0) contentLen -= n;
        lastDataMs = millis();
      }
    } else {
      if (millis() - lastDataMs > 4000) break;
      delay(2);
    }
  }
  return totalRead;
}

// --------------------- Record Utterance ---------------------
size_t recordUtterance(bool waitForVoiceFirst = false, int maxWaitMs = 0) {
  int16_t* pcmOut = (int16_t*)(wavBuffer + 44);
  int32_t rxBuf[512];
  size_t samplesCaptured = 0;
  unsigned long startMs = millis();

  if (waitForVoiceFirst) {
    setStatusLed(0, 18, 36); // Teal-Blue = Waiting for follow-up
    Serial.println("[MIC] Listening for follow-up...");
    bool heardSpeech = false;
    while (millis() - startMs < (unsigned long)maxWaitMs) {
      if (digitalRead(BOOT_BTN) == LOW) {
        heardSpeech = true;
        break;
      }
      size_t bytesRead = i2sMic.readBytes((char*)rxBuf, sizeof(rxBuf));
      size_t n = bytesRead / sizeof(int32_t);
      if (n == 0) continue;
      int64_t sumAbs = 0;
      for (size_t i = 0; i < n; i++) {
        int32_t s = constrain(rxBuf[i] >> 14, -32768, 32767);
        sumAbs += abs(s);
      }
      if ((int)(sumAbs / n) > VAD_START_THRESH) {
        heardSpeech = true;
        // Keep this first speech chunk!
        for (size_t i = 0; i < n && samplesCaptured < MAX_PCM_SAMPLES; i++) {
          pcmOut[samplesCaptured++] = (int16_t)constrain(rxBuf[i] >> 14, -32768, 32767);
        }
        break;
      }
    }
    if (!heardSpeech) {
      return 0; // No follow-up spoken
    }
  }

  unsigned long lastVoiceMs = millis();
  startMs = millis();
  setStatusLed(0, 0, 40); // Blue = Recording
  Serial.println("[MIC] Recording...");

  while (samplesCaptured < MAX_PCM_SAMPLES) {
    size_t bytesRead = i2sMic.readBytes((char*)rxBuf, sizeof(rxBuf));
    size_t n = bytesRead / sizeof(int32_t);
    if (n == 0) continue;

    int64_t sum = 0;
    for (size_t i = 0; i < n; i++) sum += (rxBuf[i] >> 13);
    int32_t mean = (int32_t)(sum / (int64_t)n);

    int64_t sumAbs = 0;
    for (size_t i = 0; i < n && samplesCaptured < MAX_PCM_SAMPLES; i++) {
      int32_t s = constrain((rxBuf[i] >> 13) - mean, -32768, 32767);
      pcmOut[samplesCaptured++] = (int16_t)s;
      sumAbs += abs(s);
    }

    int avgLevel = (int)(sumAbs / n);
    if (avgLevel > VAD_SILENCE_THRESH) {
      lastVoiceMs = millis();
    }

    // Wait at least 2.2s before allowing silence-stop so you have time to start speaking
    if (millis() - startMs > 2200 && (millis() - lastVoiceMs) > (unsigned long)SILENCE_STOP_MS) {
      break;
    }
  }

  uint32_t pcmBytes = samplesCaptured * sizeof(int16_t);
  writeWavHeader(wavBuffer, pcmBytes, MIC_SAMPLE_RATE);
  Serial.printf("[MIC] Captured %.2f sec (%u bytes).\n",
                (float)samplesCaptured / MIC_SAMPLE_RATE, (unsigned)(44 + pcmBytes));
  return 44 + pcmBytes;
}

// --------------------- Fast Binary Voice Upload ---------------------
// Returns true if Neptune wants to listen for a follow-up question.
bool sendToNeptuneBinary(size_t wavLen) {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[NET] Wi-Fi disconnected!");
    setStatusLed(40, 0, 0);
    playErrorChime();
    return false;
  }

  setStatusLed(28, 0, 36); // Purple = Thinking
  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  http.setTimeout(30000);

  String url = String(NEPTUNE_HOST) + "/api/voice/satellite";
  if (!http.begin(client, url)) {
    Serial.println("[NET] Failed to begin HTTPS connection.");
    setStatusLed(40, 0, 0);
    playErrorChime();
    return false;
  }

  const char* headerKeys[] = {
    "X-Neptune-Transcript",
    "X-Neptune-Reply",
    "X-Neptune-Followup",
    "X-Neptune-Latency"
  };
  http.collectHeaders(headerKeys, 4);

  http.addHeader("Content-Type", "audio/wav");
  http.addHeader("X-Satellite-Id", satelliteId);
  http.addHeader("X-Satellite-Room", SATELLITE_ROOM);
  if (strlen(NEPTUNE_API_KEY) > 0) {
    http.addHeader("X-API-Key", NEPTUNE_API_KEY);
  }

  Serial.printf("[NET] Uploading %u bytes raw WAV...\n", (unsigned)wavLen);
  unsigned long t0 = millis();
  int httpCode = http.POST(wavBuffer, wavLen);
  Serial.printf("[NET] HTTP %d in %lu ms\n", httpCode, millis() - t0);

  bool allowFollowup = false;

  if (httpCode == 200) {
    String transcript = http.header("X-Neptune-Transcript");
    String reply      = http.header("X-Neptune-Reply");
    String followup   = http.header("X-Neptune-Followup");
    allowFollowup     = (followup == "1");

    if (transcript.length() > 0) Serial.printf("[YOU]     %s\n", transcript.c_str());
    if (reply.length() > 0)      Serial.printf("[NEPTUNE] %s\n", reply.c_str());

    size_t wavBytes = readHttpToPsram(http, respBuffer, MAX_RESP_BYTES);
    http.end();

    if (wavBytes > 44 && !isMuted) {
      playWavFromMemory(respBuffer, wavBytes);
    } else if (wavBytes <= 44) {
      playDoneChime();
    }
  } else if (httpCode == 204) {
    Serial.println("[NEPTUNE] No speech detected.");
    http.end();
  } else {
    Serial.printf("[NET] Error: %s\n", http.errorToString(httpCode).c_str());
    http.end();
    setStatusLed(40, 0, 0);
    playErrorChime();
  }

  return allowFollowup;
}

// --------------------- Simple 5s Room Intercom Reply ---------------------
void recordAndUploadRoomAudio(int seconds) {
  if (WiFi.status() != WL_CONNECTED) return;
  playAnnounceChime();
  setStatusLed(0, 40, 20); // Emerald = Recording Room Intercom

  size_t targetSamples = min((size_t)(MIC_SAMPLE_RATE * seconds), MAX_PCM_SAMPLES);
  int16_t* pcmOut = (int16_t*)(wavBuffer + 44);
  int32_t rawBuf[256];
  size_t captured = 0;

  while (captured < targetSamples) {
    size_t n = i2sMic.readBytes((char*)rawBuf, sizeof(rawBuf)) / sizeof(int32_t);
    for (size_t i = 0; i < n && captured < targetSamples; i++) {
      int32_t s = rawBuf[i] >> 13;
      if (s > 32767) s = 32767;
      if (s < -32768) s = -32768;
      pcmOut[captured++] = (int16_t)s;
    }
  }

  uint32_t pcmBytes = captured * sizeof(int16_t);
  writeWavHeader(wavBuffer, pcmBytes, MIC_SAMPLE_RATE);

  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;
  http.setTimeout(15000);
  if (http.begin(client, String(NEPTUNE_HOST) + "/api/satellites/intercom/reply")) {
    http.addHeader("Content-Type", "audio/wav");
    http.addHeader("X-Satellite-Id", satelliteId);
    http.addHeader("X-Satellite-Room", SATELLITE_ROOM);
    if (strlen(NEPTUNE_API_KEY) > 0) http.addHeader("X-API-Key", NEPTUNE_API_KEY);
    int code = http.POST(wavBuffer, 44 + pcmBytes);
    Serial.printf("[INTERCOM] Room audio sent (HTTP %d, %u bytes)\n", code, (unsigned)(44 + pcmBytes));
    http.end();
  }
  playDoneChime();
  setStatusLed(0, 28, 0);
}

// Forward declaration for remote wake
void runVoiceInteraction();

// --------------------- Heartbeat & Push Audio Poll ---------------------
void pollNeptuneHub() {
  if (WiFi.status() != WL_CONNECTED) return;

  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  http.setTimeout(6000);

  String roomEnc = String(SATELLITE_ROOM);
  roomEnc.replace(" ", "%20");
  String url = String(NEPTUNE_HOST) + "/api/satellites/poll?id=" + satelliteId
             + "&room=" + roomEnc
             + "&rssi=" + String(WiFi.RSSI())
             + "&fw=" + String(FIRMWARE_VER)
             + "&uptime=" + String(millis() / 1000);

  if (!http.begin(client, url)) return;

  const char* headerKeys[] = {
    "X-Satellite-Volume",
    "X-Satellite-Muted",
    "X-Job-Kind",
    "X-Job-Text",
    "X-Job-Action"
  };
  http.collectHeaders(headerKeys, 5);

  if (strlen(NEPTUNE_API_KEY) > 0) {
    http.addHeader("X-API-Key", NEPTUNE_API_KEY);
  }

  int httpCode = http.GET();
  String action = "";
  if (httpCode == 200 || httpCode == 204) {
    String volStr = http.header("X-Satellite-Volume");
    String muteStr = http.header("X-Satellite-Muted");
    action = http.header("X-Job-Action");
    if (volStr.length() > 0) {
      float v = volStr.toFloat();
      if (v >= 0.05f && v <= 1.0f) speakerVolume = v;
    }
    if (muteStr.length() > 0) {
      isMuted = (muteStr == "1");
    }
  }

  if (httpCode == 200) {
    String kind = http.header("X-Job-Kind");
    String text = http.header("X-Job-Text");
    Serial.printf("[PUSH:%s] %s\n", kind.c_str(), text.c_str());

    size_t wavBytes = readHttpToPsram(http, respBuffer, MAX_RESP_BYTES);
    http.end();

    if (wavBytes > 44) {
      playAnnounceChime();
      playWavFromMemory(respBuffer, wavBytes);
      setStatusLed(0, 28, 0);
    }
  } else {
    http.end();
  }

  if (action == "listen") {
    recordAndUploadRoomAudio(5);
  } else if (action == "wake_ai") {
    runVoiceInteraction();
  }
}

// --------------------- Conversation Cycle ---------------------
void runVoiceInteraction() {
  playWakeChime();
  size_t wavLen = recordUtterance(false, 0);
  playDoneChime();

  bool wantsFollowup = sendToNeptuneBinary(wavLen);

  // Continuous follow-up loop (up to 3 chained follow-ups)
  int followups = 0;
  while (FOLLOWUP_ENABLED && wantsFollowup && followups < 3) {
    playFollowupChime();
    size_t nextWav = recordUtterance(true, FOLLOWUP_WAIT_MS);
    if (nextWav == 0) {
      Serial.println("[MIC] Follow-up window closed.");
      break;
    }
    playDoneChime();
    wantsFollowup = sendToNeptuneBinary(nextWav);
    followups++;
  }

  setStatusLed(0, 28, 0); // Back to Ready
  lastPollMs = millis();
}

// --------------------- Setup & Loop ---------------------
void setup() {
  Serial.begin(115200);
  delay(800);
  Serial.println("\n=== Neptune-AI Voice Satellite v2.0 MAX (ESP32-S3) ===");

  pinMode(BOOT_BTN, INPUT_PULLUP);
  setStatusLed(32, 24, 0); // Yellow = Booting

  wavBuffer  = (uint8_t*)ps_malloc(MAX_WAV_BYTES);
  respBuffer = (uint8_t*)ps_malloc(MAX_RESP_BYTES);
  if (!wavBuffer || !respBuffer) {
    Serial.println("[FATAL] PSRAM not found! Enable Tools -> PSRAM -> OPI PSRAM.");
    setStatusLed(40, 0, 0);
    while (true) delay(1000);
  }
  Serial.printf("[MEM] Free PSRAM: %u bytes\n", (unsigned)ESP.getFreePsram());

  // Init INMP441 Microphone
  i2sMic.setPins(MIC_SCK, MIC_WS, -1, MIC_SD);
  if (!i2sMic.begin(I2S_MODE_STD, MIC_SAMPLE_RATE, I2S_DATA_BIT_WIDTH_32BIT, I2S_SLOT_MODE_MONO, I2S_STD_SLOT_LEFT)) {
    Serial.println("[FATAL] INMP441 I2S init failed!");
    setStatusLed(40, 0, 0);
    while (true) delay(1000);
  }

  // Init MAX98357A Speaker
  i2sSpk.setPins(SPK_BCLK, SPK_LRC, SPK_DIN);
  if (!i2sSpk.begin(I2S_MODE_STD, currentSpkRate, I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO)) {
    Serial.println("[FATAL] MAX98357A I2S init failed!");
    setStatusLed(40, 0, 0);
    while (true) delay(1000);
  }

  // Connect Wi-Fi (disable modem sleep for lower HTTPS latency)
  Serial.printf("[WIFI] Connecting to %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  while (WiFi.status() != WL_CONNECTED) {
    delay(400);
    Serial.print(".");
  }

  // Unique Satellite ID from MAC tail (e.g. neptune-sat-a1b2)
  String mac = WiFi.macAddress();
  mac.replace(":", "");
  mac.toLowerCase();
  satelliteId = "neptune-sat-" + mac.substring(mac.length() - 4);

  Serial.printf("\n[WIFI] Connected! IP: %s | ID: %s | Room: %s\n",
                WiFi.localIP().toString().c_str(), satelliteId.c_str(), SATELLITE_ROOM);

  playBootChime();
  pollNeptuneHub(); // Register immediately in Cockpit!
  setStatusLed(0, 28, 0); // Green = Ready
  Serial.println("[READY] Double-clap or press BOOT to talk!");
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    setStatusLed(32, 24, 0);
    WiFi.reconnect();
    delay(1500);
    return;
  }

  bool triggered = false;

  // 1. BOOT Button Trigger
  if (digitalRead(BOOT_BTN) == LOW) {
    delay(40);
    if (digitalRead(BOOT_BTN) == LOW) {
      triggered = true;
      while (digitalRead(BOOT_BTN) == LOW) delay(10);
    }
  }

  // 2. Double-Clap or Hands-Free VAD Trigger
  if (!triggered && (CLAP_TO_WAKE || HANDS_FREE_VAD)) {
    int32_t rxBuf[256];
    size_t bytesRead = i2sMic.readBytes((char*)rxBuf, sizeof(rxBuf));
    size_t n = bytesRead / sizeof(int32_t);
    if (n > 0) {
      int64_t sum = 0;
      for (size_t i = 0; i < n; i++) sum += (rxBuf[i] >> 14);
      int32_t mean = (int32_t)(sum / (int64_t)n);

      int64_t sumAbs = 0;
      int32_t peak = 0;
      for (size_t i = 0; i < n; i++) {
        int32_t s = constrain((rxBuf[i] >> 14) - mean, -32768, 32767);
        int32_t a = abs(s);
        sumAbs += a;
        if (a > peak) peak = a;
      }
      int avg = (int)(sumAbs / (int64_t)n);

      if (CLAP_TO_WAKE) {
        unsigned long now = millis();
        // Reset first clap if window expired (> 750ms)
        if (firstClapMs > 0 && (now - firstClapMs) > 750) {
          firstClapMs = 0;
        }
        // Sharp clap: high peak + crest factor (peak > 3x avg) + 140ms debounce
        if (peak > CLAP_PEAK_THRESH && peak > (avg * 3) && (now - lastClapMs) > 140) {
          lastClapMs = now;
          if (firstClapMs == 0) {
            firstClapMs = now;
            Serial.printf("[CLAP] #1 detected (peak=%d)\n", (int)peak);
          } else if ((now - firstClapMs) >= 160 && (now - firstClapMs) <= 750) {
            firstClapMs = 0;
            Serial.printf("[WAKE] Double-clap detected (peak=%d)!\n", (int)peak);
            triggered = true;
          }
        }
      }

      if (!triggered && HANDS_FREE_VAD && avg > VAD_START_THRESH) {
        triggered = true;
      }
    }
  }

  if (triggered) {
    firstClapMs = 0;
    runVoiceInteraction();
    return;
  }

  // 3. Periodic Heartbeat + Push Audio Poll
  if (millis() - lastPollMs >= (unsigned long)POLL_INTERVAL_MS) {
    lastPollMs = millis();
    pollNeptuneHub();
  }

  delay(CLAP_TO_WAKE ? 5 : 20);
}
