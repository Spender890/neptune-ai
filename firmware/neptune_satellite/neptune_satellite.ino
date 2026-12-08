/*
 * Neptune-AI Voice Satellite Firmware v3.0 (ESP32-S3 N16R8)
 * WakeNet ("Hi ESP") + Two-Way Room Intercom + Fast Binary Voice API
 *
 * Hardware:
 *   - Board:   ESP32-S3-DevKitC-1 (N16R8: 16MB Flash, 8MB OPI PSRAM)
 *   - Mic:     INMP441   (VDD=3.3V, GND=GND, L/R=GND, SCK=4, WS=5, SD=6)
 *   - Amp:     MAX98357A (VIN=5V,   GND=GND, BCLK=15, LRC=16, DIN=7)
 *   - Button:  On-board BOOT button (GPIO 0)
 *                - Short press: Ask Neptune-AI
 *                - Long press (1.2s): Send voice intercom message to Phone/Cockpit
 *   - LED:     On-board RGB LED (GPIO 48)
 *
 * Arduino IDE Settings (ESP32 Core 3.x):
 *   - Board:            ESP32S3 Dev Module
 *   - PSRAM:            OPI PSRAM
 *   - Flash Size:       16MB (128Mb)
 *   - Partition Scheme: 16M Flash (3MB APP/9.9MB FATFS)
 *   - USB CDC On Boot:  Enabled
 *
 * v3.0 Features:
 *   1. On-Device WakeNet (ESP_SR): Say "Hi ESP" hands-free to wake Neptune-AI!
 *   2. Two-Way Room Intercom:
 *        - Phone/Cockpit -> Satellite: plays your real voice through the satellite speaker.
 *        - Satellite -> Phone/Cockpit: click "Listen to Room Mic" in Cockpit (or hold BOOT 1.2s)
 *          to record the room and auto-play it on your phone!
 *   3. Fast Binary Voice API (HTTP/1.0 raw WAV in -> raw Piper WAV out) + Follow-Up Mode.
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ESP_I2S.h>
#include <math.h>

// Set to true ONLY if you have srmodels.bin in your sketch folder + an ESP-SR partition scheme
#define ENABLE_WAKENET false

#if ENABLE_WAKENET
#include <ESP_SR.h>
#include <esp_partition.h>
#endif

// ===================== USER CONFIGURATION =====================
const char* WIFI_SSID         = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD     = "YOUR_WIFI_PASSWORD";

// Your Neptune-AI server base URL (via Caddy HTTPS on 192.168.1.16)
const char* NEPTUNE_HOST      = "https://192.168.1.16";
const char* NEPTUNE_API_KEY   = ""; // Leave empty if not set in /opt/neptune/.env

// Room name shown in the Neptune Cockpit Satellite Hub & Intercom
const char* SATELLITE_ROOM    = "Living Room";

// Conversation & Timing Settings
const bool  FOLLOWUP_ENABLED  = true;  // Keep mic open 4.5s after Neptune replies
const int   FOLLOWUP_WAIT_MS  = 4500;
const int   VAD_START_THRESH  = 1800;
const int   VAD_SILENCE_THRESH = 650;
const int   SILENCE_STOP_MS   = 1100;
const int   MAX_RECORD_SEC    = 7;
const int   POLL_INTERVAL_MS  = 3000;  // Check for broadcasts & intercom listen requests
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

static const char*    FIRMWARE_VER    = "3.0-wakenet-intercom";
static const uint32_t MIC_SAMPLE_RATE = 16000;
static const size_t   MAX_PCM_SAMPLES = MIC_SAMPLE_RATE * MAX_RECORD_SEC;
static const size_t   MAX_WAV_BYTES   = 44 + (MAX_PCM_SAMPLES * sizeof(int16_t));
static const size_t   MAX_RESP_BYTES  = 1536 * 1024; // 1.5 MB PSRAM

I2SClass i2sMic;
I2SClass i2sSpk;
uint32_t currentSpkRate = 22050;

uint8_t* wavBuffer  = nullptr;
uint8_t* respBuffer = nullptr;

String satelliteId   = "neptune-sat";
float  speakerVolume = 0.75f;
bool   isMuted       = false;
unsigned long lastPollMs = 0;

volatile bool bootBtnPressed   = false;
volatile bool wakeWordDetected = false;

void IRAM_ATTR onBootBtnISR() {
  bootBtnPressed = true;
}

#if ENABLE_WAKENET
void onSrEvent(sr_event_t event, int command_id, int phrase_id) {
  (void)command_id;
  (void)phrase_id;
  if (event == SR_EVENT_WAKEWORD || event == SR_EVENT_WAKEWORD_CHANNEL) {
    wakeWordDetected = true;
  }
}
#endif

// --------------------- Status RGB LED (GPIO 48 WS2812 on ESP32-S3 N16R8) ---------------------
void setStatusLed(uint8_t r, uint8_t g, uint8_t b) {
  neopixelWrite(RGB_PIN, r, g, b);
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
void playIntercomChime() { playTone(659.25f, 80);  delay(20); playTone(987.77f, 130); }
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

  while ((http.connected() || stream->available() > 0) && (contentLen > 0 || contentLen == -1)) {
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

bool wakeNetActive = false;

// --------------------- Pause / Resume WakeNet Around Mic Capture ---------------------
void pauseWakeNet() {
#if ENABLE_WAKENET
  if (wakeNetActive) ESP_SR.pause();
#endif
}

void resumeWakeNet() {
#if ENABLE_WAKENET
  wakeWordDetected = false;
  if (wakeNetActive) ESP_SR.resume();
#endif
}

// --------------------- Record Utterance ---------------------
size_t recordUtterance(bool waitForVoiceFirst = false, int maxWaitMs = 0) {
  int16_t* pcmOut = (int16_t*)(wavBuffer + 44);
  int32_t rxBuf[512];
  size_t samplesCaptured = 0;
  unsigned long startMs = millis();

  if (waitForVoiceFirst) {
    setStatusLed(0, 18, 36); // Teal-Blue = Waiting for follow-up
    bool heardSpeech = false;
    while (millis() - startMs < (unsigned long)maxWaitMs) {
      if (bootBtnPressed || digitalRead(BOOT_BTN) == LOW) {
        bootBtnPressed = false;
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
        for (size_t i = 0; i < n && samplesCaptured < MAX_PCM_SAMPLES; i++) {
          pcmOut[samplesCaptured++] = (int16_t)constrain(rxBuf[i] >> 14, -32768, 32767);
        }
        break;
      }
    }
    if (!heardSpeech) return 0;
  }

  unsigned long lastVoiceMs = millis();
  startMs = millis();
  setStatusLed(0, 0, 40); // Blue = Recording
  Serial.println("[MIC] Recording...");

  while (samplesCaptured < MAX_PCM_SAMPLES) {
    size_t bytesRead = i2sMic.readBytes((char*)rxBuf, sizeof(rxBuf));
    size_t n = bytesRead / sizeof(int32_t);
    if (n == 0) continue;

    int64_t sumAbs = 0;
    for (size_t i = 0; i < n && samplesCaptured < MAX_PCM_SAMPLES; i++) {
      int32_t s = constrain(rxBuf[i] >> 14, -32768, 32767);
      pcmOut[samplesCaptured++] = (int16_t)s;
      sumAbs += abs(s);
    }

    int avgLevel = (int)(sumAbs / n);
    if (avgLevel > VAD_SILENCE_THRESH) {
      lastVoiceMs = millis();
    }

    if (millis() - startMs > 800 && (millis() - lastVoiceMs) > (unsigned long)SILENCE_STOP_MS) {
      break;
    }
  }

  uint32_t pcmBytes = samplesCaptured * sizeof(int16_t);
  writeWavHeader(wavBuffer, pcmBytes, MIC_SAMPLE_RATE);
  Serial.printf("[MIC] Captured %.2f sec (%u bytes).\n",
                (float)samplesCaptured / MIC_SAMPLE_RATE, (unsigned)(44 + pcmBytes));
  return 44 + pcmBytes;
}

// --------------------- Fast Binary Voice Upload (AI Assistant) ---------------------
bool sendToNeptuneBinary(size_t wavLen) {
  if (WiFi.status() != WL_CONNECTED) {
    setStatusLed(40, 0, 0);
    playErrorChime();
    return false;
  }

  setStatusLed(28, 0, 36); // Purple = Thinking
  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  http.useHTTP10(true);
  http.setTimeout(30000);

  String url = String(NEPTUNE_HOST) + "/api/voice/satellite";
  if (!http.begin(client, url)) {
    setStatusLed(40, 0, 0);
    playErrorChime();
    return false;
  }

  const char* headerKeys[] = { "X-Neptune-Transcript", "X-Neptune-Reply", "X-Neptune-Followup", "X-Neptune-Played-On" };
  http.collectHeaders(headerKeys, 4);
  http.addHeader("Content-Type", "audio/wav");
  http.addHeader("X-Satellite-Id", satelliteId);
  http.addHeader("X-Satellite-Room", SATELLITE_ROOM);
  if (strlen(NEPTUNE_API_KEY) > 0) http.addHeader("X-API-Key", NEPTUNE_API_KEY);

  int httpCode = http.POST(wavBuffer, wavLen);
  bool allowFollowup = false;

  if (httpCode == 200 || httpCode == 204) {
    String transcript = http.header("X-Neptune-Transcript");
    String reply      = http.header("X-Neptune-Reply");
    String playedOn   = http.header("X-Neptune-Played-On");
    allowFollowup     = (http.header("X-Neptune-Followup") == "1");
    if (transcript.length() > 0) Serial.printf("[YOU]     %s\n", transcript.c_str());
    if (reply.length() > 0)      Serial.printf("[NEPTUNE] (%s) %s\n", playedOn.c_str(), reply.c_str());

    if (httpCode == 200) {
      size_t wavBytes = readHttpToPsram(http, respBuffer, MAX_RESP_BYTES);
      http.end();
      if (wavBytes > 44 && !isMuted) playWavFromMemory(respBuffer, wavBytes);
      else if (wavBytes <= 44) playDoneChime();
    } else {
      http.end();
      // Played on House Speakers (Ethernet/VLC) — keep buzzing 3.3V speaker silent!
      if (playedOn == "house_speakers") {
        setStatusLed(0, 28, 32); // Cyan while house speakers reply
        delay(2200);
      }
    }
  } else {
    http.end();
    setStatusLed(40, 0, 0);
    playErrorChime();
  }

  return allowFollowup;
}

// --------------------- Live Real-Time Room Call (Continuous 1.2s Chunks) ---------------------
void runLiveRoomCall() {
  pauseWakeNet();
  playIntercomChime();
  setStatusLed(0, 40, 20); // Bright Emerald = Live Call Active
  Serial.println("[LIVE CALL] Streaming room mic in real time...");

  const size_t chunkSamples = (MIC_SAMPLE_RATE * 12) / 10; // 1.2 seconds per chunk (~38 KB)
  int16_t* pcmOut = (int16_t*)(wavBuffer + 44);
  int32_t rxBuf[512];

  bool keepStreaming = true;
  while (keepStreaming && WiFi.status() == WL_CONNECTED) {
    if (bootBtnPressed || digitalRead(BOOT_BTN) == LOW) {
      bootBtnPressed = false;
      Serial.println("[LIVE CALL] Ended locally via BOOT button.");
      break;
    }

    size_t captured = 0;
    while (captured < chunkSamples) {
      size_t bytesRead = i2sMic.readBytes((char*)rxBuf, sizeof(rxBuf));
      size_t n = bytesRead / sizeof(int32_t);
      for (size_t i = 0; i < n && captured < chunkSamples; i++) {
        pcmOut[captured++] = (int16_t)constrain(rxBuf[i] >> 14, -32768, 32767);
      }
    }

    uint32_t pcmBytes = captured * sizeof(int16_t);
    writeWavHeader(wavBuffer, pcmBytes, MIC_SAMPLE_RATE);

    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;
    http.useHTTP10(true);
    http.setTimeout(6000);
    String url = String(NEPTUNE_HOST) + "/api/satellites/intercom/live-chunk";
    if (http.begin(client, url)) {
      const char* hdrs[] = { "X-Live-Call" };
      http.collectHeaders(hdrs, 1);
      http.addHeader("Content-Type", "audio/wav");
      http.addHeader("X-Satellite-Id", satelliteId);
      http.addHeader("X-Satellite-Room", SATELLITE_ROOM);
      if (strlen(NEPTUNE_API_KEY) > 0) http.addHeader("X-API-Key", NEPTUNE_API_KEY);
      int code = http.POST(wavBuffer, 44 + pcmBytes);
      keepStreaming = (code == 204 && http.header("X-Live-Call") == "1");
      http.end();
    } else {
      keepStreaming = false;
    }
  }

  playDoneChime();
  setStatusLed(0, 28, 0);
  Serial.println("[LIVE CALL] Ended.");
  resumeWakeNet();
}

// --------------------- Two-Way Room Intercom Upload (Room -> Phone/Cockpit) ---------------------
void sendRoomIntercomReply() {
  pauseWakeNet();
  playIntercomChime();
  setStatusLed(0, 40, 20); // Bright Emerald = Intercom Mic Live
  Serial.println("[INTERCOM] Recording room reply for Phone/Cockpit...");

  size_t wavLen = recordUtterance(false, 0);
  playDoneChime();

  if (wavLen > 44 && WiFi.status() == WL_CONNECTED) {
    WiFiClientSecure client;
    client.setInsecure();
    HTTPClient http;
    http.useHTTP10(true);
    http.setTimeout(15000);
    String url = String(NEPTUNE_HOST) + "/api/satellites/intercom/reply";
    if (http.begin(client, url)) {
      http.addHeader("Content-Type", "audio/wav");
      http.addHeader("X-Satellite-Id", satelliteId);
      http.addHeader("X-Satellite-Room", SATELLITE_ROOM);
      if (strlen(NEPTUNE_API_KEY) > 0) http.addHeader("X-API-Key", NEPTUNE_API_KEY);
      int code = http.POST(wavBuffer, wavLen);
      Serial.printf("[INTERCOM] Sent room voice to Cockpit (HTTP %d)\n", code);
      http.end();
    }
  }

  setStatusLed(0, 28, 0);
  resumeWakeNet();
}

// --------------------- Heartbeat, Push Audio & Intercom Listen Poll ---------------------
void pollNeptuneHub() {
  if (WiFi.status() != WL_CONNECTED) return;

  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient http;
  http.useHTTP10(true);
  http.setTimeout(8000);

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
    "X-Satellite-Action",
    "X-Job-Kind",
    "X-Job-Text"
  };
  http.collectHeaders(headerKeys, 5);
  if (strlen(NEPTUNE_API_KEY) > 0) http.addHeader("X-API-Key", NEPTUNE_API_KEY);

  int httpCode = http.GET();
  String action = "";
  if (httpCode == 200 || httpCode == 204) {
    String volStr  = http.header("X-Satellite-Volume");
    String muteStr = http.header("X-Satellite-Muted");
    action         = http.header("X-Satellite-Action");
    if (volStr.length() > 0) {
      float v = volStr.toFloat();
      if (v >= 0.05f && v <= 1.0f) speakerVolume = v;
    }
    if (muteStr.length() > 0) isMuted = (muteStr == "1");
  }

  if (httpCode == 200) {
    String kind = http.header("X-Job-Kind");
    String text = http.header("X-Job-Text");
    Serial.printf("[PUSH:%s] %s\n", kind.c_str(), text.c_str());

    size_t wavBytes = readHttpToPsram(http, respBuffer, MAX_RESP_BYTES);
    http.end();

    if (wavBytes > 44) {
      pauseWakeNet();
      playIntercomChime();
      playWavFromMemory(respBuffer, wavBytes);
      setStatusLed(0, 28, 0);
      resumeWakeNet();
    }
  } else {
    http.end();
  }

  if (action == "live_call") {
    runLiveRoomCall();
  } else if (action == "listen") {
    sendRoomIntercomReply();
  }
}

// --------------------- AI Conversation Cycle ---------------------
void runVoiceInteraction() {
  pauseWakeNet();
  playWakeChime();
  size_t wavLen = recordUtterance(false, 0);
  playDoneChime();

  bool wantsFollowup = sendToNeptuneBinary(wavLen);

  int followups = 0;
  while (FOLLOWUP_ENABLED && wantsFollowup && followups < 3) {
    playFollowupChime();
    size_t nextWav = recordUtterance(true, FOLLOWUP_WAIT_MS);
    if (nextWav == 0) break;
    playDoneChime();
    wantsFollowup = sendToNeptuneBinary(nextWav);
    followups++;
  }

  setStatusLed(0, 28, 0);
  resumeWakeNet();
  lastPollMs = millis();
}

// --------------------- Setup & Loop ---------------------
void setup() {
  Serial.begin(115200);
  delay(800);
  Serial.println("\n=== Neptune-AI Voice Satellite v3.0 (WakeNet + Intercom) ===");

  pinMode(BOOT_BTN, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(BOOT_BTN), onBootBtnISR, FALLING);
  setStatusLed(32, 24, 0); // Yellow = Booting

  wavBuffer  = (uint8_t*)ps_malloc(MAX_WAV_BYTES);
  respBuffer = (uint8_t*)ps_malloc(MAX_RESP_BYTES);
  if (!wavBuffer || !respBuffer) {
    Serial.println("[FATAL] PSRAM not found! Enable Tools -> PSRAM -> OPI PSRAM.");
    setStatusLed(40, 0, 0);
    while (true) delay(1000);
  }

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

  // Connect Wi-Fi
  Serial.printf("[WIFI] Connecting to %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  while (WiFi.status() != WL_CONNECTED) {
    delay(400);
    Serial.print(".");
  }

  String mac = WiFi.macAddress();
  mac.replace(":", "");
  mac.toLowerCase();
  satelliteId = "neptune-sat-" + mac.substring(mac.length() - 4);
  Serial.printf("\n[WIFI] Connected! IP: %s | ID: %s | Room: %s\n",
                WiFi.localIP().toString().c_str(), satelliteId.c_str(), SATELLITE_ROOM);

  playBootChime();
  pollNeptuneHub();

#if ENABLE_WAKENET
  const esp_partition_t* modelPart = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_ANY, "model");
  if (modelPart != nullptr) {
    ESP_SR.onEvent(onSrEvent);
    if (ESP_SR.begin(i2sMic, nullptr, 0, SR_CHANNELS_MONO, SR_MODE_WAKEWORD)) {
      wakeNetActive = true;
      Serial.println("[WAKENET] Active! Say \"Hi ESP\" to wake Neptune-AI.");
    } else {
      Serial.println("[WAKENET] Init failed — BOOT button & Intercom still active.");
    }
  } else {
    Serial.println("[WAKENET] No 'model' partition found! Select Tools -> Partition Scheme -> '16M Flash (3MB APP/9.9MB FATFS)' is missing model; pick a scheme with ESP-SR/model or set ENABLE_WAKENET false. Running with BOOT button + Intercom.");
  }
#endif

  setStatusLed(0, 28, 0); // Green = Ready
  Serial.println("[READY] Say \"Hi ESP\", tap BOOT for AI, or hold BOOT 1.2s for Room Intercom.");
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    setStatusLed(32, 24, 0);
    WiFi.reconnect();
    delay(1500);
    return;
  }

  // 1. WakeNet Trigger ("Hi ESP")
  if (wakeWordDetected) {
    wakeWordDetected = false;
    Serial.println("[WAKENET] Wake word detected!");
    runVoiceInteraction();
    return;
  }

  // 2. BOOT Button Trigger (Short press = AI, Long press 1.2s = Room Intercom -> Phone)
  if (bootBtnPressed || digitalRead(BOOT_BTN) == LOW) {
    bootBtnPressed = false;
    unsigned long pressStart = millis();
    while (digitalRead(BOOT_BTN) == LOW && (millis() - pressStart) < 1300) {
      delay(15);
    }
    if (millis() - pressStart >= 1200) {
      sendRoomIntercomReply();
    } else {
      runVoiceInteraction();
    }
    return;
  }

  // 3. Periodic Heartbeat + Push Audio + Intercom Listen Poll
  if (millis() - lastPollMs >= (unsigned long)POLL_INTERVAL_MS) {
    lastPollMs = millis();
    pollNeptuneHub();
  }

  delay(20);
}
