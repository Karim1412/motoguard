// ======================================================
// MOTORGUARD RIG FIRMWARE — connected version
// ESP32 + BTS7960 + ACS712 + DHT22 + DS18B20 + ADXL345
//
// Same protection logic as code_final.ino, plus:
//  - one JSON telemetry line per second on USB serial
//  - JSON event lines the moment something happens
//  - serial commands from the laptop gateway:
//      PING          -> {"type":"ack",...}
//      STOP          -> operator stop (latched, like any fault)
//      RESET         -> operator restart, refused if unsafe
//      VERBOSE 0|1   -> human-readable status block off/on
// Every machine line starts with '{'; anything else is debug text.
// ======================================================

#include <Arduino.h>
#include <Wire.h>
#include <DHT.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <math.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <Preferences.h>

#define FIRMWARE_VERSION "motorguard-rig-1.5"
#define DEVICE_ID "MG-RIG"
#define TOPIC_BASE "motorguard/" DEVICE_ID "/"

// ==================== WI-FI / MQTT (runs on core 0, never blocks protection) ====================
//
// Configured once over USB serial, stored in flash (NVS):
//   WIFI <ssid>|<password>     WIFI OFF
//   BROKER <host>[:port]
//   MQTTAUTH <user>|<password> MQTTAUTH OFF
//   NET                        -> link status
// The ESP32 then publishes the same JSON to motorguard/MG-RIG/<type> and takes
// commands from motorguard/MG-RIG/cmd. USB serial output continues as a fallback.

struct OutMsg {
  char leaf[12];
  bool retain;
  char data[1400];
};

QueueHandle_t outQueue = nullptr;
QueueHandle_t cmdQueue = nullptr;
Preferences prefs;
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);

volatile bool netReload = true;
volatile bool netWifi = false;
volatile bool netMqtt = false;
volatile int netRssi = 0;
char netIp[16] = "";
char netSsid[33] = "";
char netHost[64] = "";
uint16_t netPort = 1883;

// ==================== PINS ====================

const int DHT_PIN = 13;
const int DS18B20_PIN = 4;
const int ACS712_PIN = 34;

const int I2C_SDA_PIN = 21;
const int I2C_SCL_PIN = 22;

const int GREEN_LED_PIN = 25;
const int YELLOW_LED_PIN = 26;
const int RED_LED_PIN = 27;

const int RPWM_PIN = 18;
const int LPWM_PIN = 19;

// ==================== SENSORS ====================

DHT dht(DHT_PIN, DHT22);

OneWire oneWire(DS18B20_PIN);
DallasTemperature ds18b20(&oneWire);

uint8_t adxlAddress = 0x53;

// ==================== ACS712 ====================

// ACS712 20A
const float SENSITIVITY = 100.0;
const float DIVIDER_RATIO = 0.5;

float offset = 0.0;
float adcVoltage = 0.0;

float currentA = 0.0;
float filteredCurrent = 0.0;

// ==================== CURRENT THRESHOLDS ====================

// Safety limits: defaults below, overridden by approved values stored in NVS (SET command).
// Every value is clamped to the HARD_* range compiled into the firmware.
float CURRENT_WARNING = 1.00;
float CURRENT_BLOCKAGE = 1.30;
float CURRENT_CRITICAL = 2.00;
const float CURRENT_MIN = 0.10;

// ==================== TEMPERATURE THRESHOLDS ====================

float MOTOR_TEMP_WARNING = 45.0;
float MOTOR_TEMP_DANGER = 60.0;

const float AMBIENT_TEMP_WARNING = 35.0;
const float HUMIDITY_WARNING = 80.0;

// ==================== VIBRATION THRESHOLDS ====================

float VIBRATION_WARNING = 0.30;
float VIBRATION_DANGER = 0.80;

struct Limit { const char* key; float* value; float hardMin; float hardMax; };
Limit LIMITS[] = {
  { "TEMP_WARN",   &MOTOR_TEMP_WARNING, 30.0, 70.0 },
  { "TEMP_DANGER", &MOTOR_TEMP_DANGER,  40.0, 80.0 },
  { "I_WARN",      &CURRENT_WARNING,    0.20, 2.50 },
  { "I_BLOCK",     &CURRENT_BLOCKAGE,   0.30, 3.00 },
  { "I_CRIT",      &CURRENT_CRITICAL,   0.50, 4.00 },
  { "VIB_WARN",    &VIBRATION_WARNING,  0.10, 1.50 },
  { "VIB_DANGER",  &VIBRATION_DANGER,   0.20, 2.00 },
};
const int LIMIT_COUNT = sizeof(LIMITS) / sizeof(LIMITS[0]);

// ==================== OPTIONAL PLUG-IN SENSORS (auto-detected at boot) ====================
// MLX90614 IR thermometer (I2C 0x5A)  -> non-contact frame temperature, backup for the DS18B20
// INA219 / INA226 (I2C 0x40)          -> 12 V bus voltage and an independent current reading
// Hall / IR tachometer on GPIO 33      -> shaft speed (enable with TACH <pulses per rev>, USB)
const uint8_t MLX_ADDR = 0x5A;
const uint8_t INA_ADDR = 0x40;
const int TACH_PIN = 33;
bool mlxPresent = false, mlxOK = false;
float irTemp = NAN, irAmbient = NAN;
uint8_t inaType = 0;            // 0 none, 1 INA219, 2 INA226
bool inaOK = false;
float busVoltage = NAN, inaCurrent = NAN;
uint8_t tachPPR = 0;            // 0 = no tachometer
volatile uint32_t tachPulses = 0;
float shaftRpm = NAN;
unsigned long lastMlx = 0, lastIna = 0, lastTach = 0;
bool usingIrFallback = false;

// ==================== MOTOR CONFIGURATION ====================

const unsigned long STARTUP_GRACE_MS = 2000;
const unsigned long BLOCKAGE_CONFIRM_MS = 150;
const unsigned long REVERSE_PAUSE_MS = 500;
const unsigned long REVERSE_DURATION_MS = 200;

const float REVERSE_CURRENT_LIMIT = 1.30;
const float CURRENT_BEFORE_REVERSE = 0.25;

// Enable only if reverse movement is mechanically safe
const bool ALLOW_JAM_REVERSE = true;

// ==================== SENSOR VALUES ====================

float ambientTemp = NAN;
float humidity = NAN;
float motorTemp = NAN;

float ax = 0.0;
float ay = 0.0;
float az = 0.0;

float vibrationRMS = 0.0;

// ==================== SENSOR STATUS ====================

bool dhtOK = false;
bool dsOK = false;
bool tempOK() { return dsOK || (mlxPresent && mlxOK); }
// Temperature the protection acts on: contact sensor, or the IR sensor if the contact sensor failed.
float protectTemp() { return dsOK ? motorTemp : (mlxPresent && mlxOK ? irTemp : NAN); }
bool adxlOK = false;
bool acsOK = false;

bool adxlInitialized = false;
bool vibrationReady = false;
bool currentReady = false;

// ==================== MOTOR STATE ====================

enum MotorState {
  INITIALIZING,
  FORWARD,
  RECOVERY_PAUSE,
  REVERSING,
  STOPPED
};

MotorState motorState = INITIALIZING;

// ==================== HEALTH STATE ====================

enum HealthState {
  HEALTHY,
  WARNING,
  DANGER
};

HealthState healthState = WARNING;
HealthState reportedHealth = WARNING;

bool emergencyLatched = false;

const char* faultReason = "None";
const char* warningReason = "Initializing";

// ==================== MOTOR TIMERS ====================

unsigned long motorStartTime = 0;
unsigned long recoveryStartTime = 0;
unsigned long reverseStartTime = 0;
unsigned long blockageStartTime = 0;

bool blockageDetected = false;

// ==================== SENSOR TIMERS ====================

unsigned long lastCurrent = 0;
unsigned long lastVibration = 0;
unsigned long lastDHT = 0;
unsigned long lastDS = 0;
unsigned long lastSerial = 0;
unsigned long lastTelemetry = 0;

const unsigned long CURRENT_INTERVAL = 25;
const unsigned long VIBRATION_INTERVAL = 20;
const unsigned long DHT_INTERVAL = 2500;
const unsigned long DS_INTERVAL = 1000;
const unsigned long SERIAL_INTERVAL = 1000;
const unsigned long TELEMETRY_INTERVAL = 1000;

// ==================== LINK STATE ====================

bool verbose = false;           // human status block, off by default
unsigned long telemetrySeq = 0;
unsigned long eventSeq = 0;
char rxBuffer[200];
uint8_t rxLength = 0;

// ==================== VIBRATION WINDOW ====================

float sumX = 0.0;
float sumY = 0.0;
float sumZ = 0.0;
float sumSquared = 0.0;

int vibrationSamples = 0;

// Vibration spectrum: 256 samples at 400 Hz (0.64 s), Hann window, radix-2 FFT per axis,
// power summed over X/Y/Z. Resolution 1.5625 Hz, range 0-200 Hz.
const int FFT_N = 256;
const float FS_HZ = 400.0f;
float vx[FFT_N], vy[FFT_N], vz[FFT_N];
float fre[FFT_N], fim[FFT_N];
float specAmp[FFT_N / 2];         // amplitude in g per bin
int vibCount = 0;
bool specReady = false;
float specPeakHz = 0, specPeakG = 0, bandLow = 0, bandMid = 0, bandHigh = 0;
float topHz[3] = {0, 0, 0}, topG[3] = {0, 0, 0};
uint16_t specBins[32];            // 32 bins of 6.25 Hz, max amplitude in mg

// ======================================================
// JSON OUTPUT HELPERS
// ======================================================

// Writes a float, or null when the value is not finite.
void jsonNumber(char* out, size_t size, float value, int decimals) {
  if (isnan(value) || isinf(value)) {
    snprintf(out, size, "null");
  } else {
    snprintf(out, size, "%.*f", decimals, value);
  }
}

const char* motorStateText() {
  switch (motorState) {
    case INITIALIZING:   return "INITIALIZING";
    case FORWARD:        return "FORWARD";
    case RECOVERY_PAUSE: return "RECOVERY_PAUSE";
    case REVERSING:      return "REVERSING";
    case STOPPED:        return "STOPPED";
    default:             return "UNKNOWN";
  }
}

const char* healthText(HealthState h) {
  switch (h) {
    case HEALTHY: return "HEALTHY";
    case WARNING: return "WARNING";
    case DANGER:  return "DANGER";
    default:      return "UNKNOWN";
  }
}

// Every machine message goes to USB serial and, when connected, to MQTT.
void emit(const char* leaf, const char* json, bool retain) {
  Serial.println(json);
  if (!netMqtt || outQueue == nullptr) {
    return;
  }
  static OutMsg m;   // only the protection loop calls emit()
  strncpy(m.leaf, leaf, sizeof(m.leaf) - 1);
  m.leaf[sizeof(m.leaf) - 1] = 0;
  m.retain = retain;
  strncpy(m.data, json, sizeof(m.data) - 1);
  m.data[sizeof(m.data) - 1] = 0;
  xQueueSend(outQueue, &m, 0);   // drop rather than block if the network is slow
}

// severity: info | warning | danger
void sendEvent(const char* kind, const char* severity, const char* message) {
  eventSeq++;
  char buf[320];
  snprintf(buf, sizeof(buf),
    "{\"type\":\"event\",\"device\":\"" DEVICE_ID "\",\"seq\":%lu,\"uptime_ms\":%lu,"
    "\"kind\":\"%s\",\"severity\":\"%s\",\"message\":\"%s\",\"motor_state\":\"%s\"}",
    eventSeq, millis(), kind, severity, message, motorStateText());
  emit("event", buf, false);
}

void sendAck(const char* command, bool ok, const char* message) {
  char buf[320];
  snprintf(buf, sizeof(buf),
    "{\"type\":\"ack\",\"device\":\"" DEVICE_ID "\",\"command\":\"%s\",\"ok\":%s,\"message\":\"%s\"}",
    command, ok ? "true" : "false", message);
  emit("ack", buf, false);
}

// Copy text that will be placed inside a JSON string, dropping quotes and backslashes.
void safeText(char* out, size_t size, const char* in) {
  size_t j = 0;
  for (size_t i = 0; in[i] && j < size - 1; i++) {
    char c = in[i];
    if (c == '"' || c == '\\' || (uint8_t)c < 32) c = '_';
    out[j++] = c;
  }
  out[j] = 0;
}

// ======================================================
// NETWORK TASK (core 0)
// ======================================================

void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  char cmd[48];
  unsigned int n = length < sizeof(cmd) - 1 ? length : sizeof(cmd) - 1;
  memcpy(cmd, payload, n);
  cmd[n] = 0;
  xQueueSend(cmdQueue, cmd, 0);
}

void publishLink(bool online) {
  char ip[16], ssid[40], buf[240];
  safeText(ip, sizeof(ip), netIp);
  safeText(ssid, sizeof(ssid), netSsid);
  snprintf(buf, sizeof(buf),
    "{\"online\":%s,\"via\":\"wifi\",\"ip\":\"%s\",\"ssid\":\"%s\",\"rssi\":%d,\"firmware\":\"" FIRMWARE_VERSION "\"}",
    online ? "true" : "false", ip, ssid, netRssi);
  mqtt.publish(TOPIC_BASE "link", buf, true);
}

void netTask(void* arg) {
  char ssid[33] = "", pass[65] = "", user[33] = "", mpass[65] = "";
  bool configured = false;
  unsigned long lastWifiTry = 0, lastMqttTry = 0, lastLink = 0;
  static OutMsg m;

  for (;;) {

    if (netReload) {
      netReload = false;
      if (mqtt.connected()) {
        publishLink(false);
        mqtt.disconnect();
      }
      netMqtt = false;
      prefs.begin("motorguard", true);
      prefs.getString("ssid", ssid, sizeof(ssid));
      prefs.getString("pass", pass, sizeof(pass));
      prefs.getString("host", netHost, sizeof(netHost));
      netPort = prefs.getUShort("port", 1883);
      prefs.getString("muser", user, sizeof(user));
      prefs.getString("mpass", mpass, sizeof(mpass));
      prefs.end();
      strncpy(netSsid, ssid, sizeof(netSsid) - 1);
      configured = strlen(ssid) > 0;
      WiFi.disconnect(true);
      netWifi = false;
      lastWifiTry = 0;
      if (configured) {
        WiFi.mode(WIFI_STA);
        WiFi.setAutoReconnect(true);
      } else {
        WiFi.mode(WIFI_OFF);
      }
    }

    if (!configured) {
      vTaskDelay(pdMS_TO_TICKS(300));
      continue;
    }

    if (WiFi.status() != WL_CONNECTED) {
      netWifi = false;
      netMqtt = false;
      if (lastWifiTry == 0 || millis() - lastWifiTry > 15000) {
        lastWifiTry = millis();
        WiFi.begin(ssid, pass);
      }
      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    netWifi = true;
    netRssi = WiFi.RSSI();
    strncpy(netIp, WiFi.localIP().toString().c_str(), sizeof(netIp) - 1);

    if (strlen(netHost) == 0) {
      vTaskDelay(pdMS_TO_TICKS(300));
      continue;
    }

    if (!mqtt.connected()) {
      netMqtt = false;
      if (millis() - lastMqttTry > 3000) {
        lastMqttTry = millis();
        mqtt.setServer(netHost, netPort);
        char clientId[40];
        snprintf(clientId, sizeof(clientId), "mg-rig-%06lx", (unsigned long)(ESP.getEfuseMac() & 0xFFFFFF));
        const char* willMsg = "{\"online\":false,\"via\":\"wifi\"}";
        bool ok = strlen(user) > 0
          ? mqtt.connect(clientId, user, mpass, TOPIC_BASE "link", 1, true, willMsg)
          : mqtt.connect(clientId, TOPIC_BASE "link", 1, true, willMsg);
        if (ok) {
          mqtt.subscribe(TOPIC_BASE "cmd", 1);
          publishLink(true);
          lastLink = millis();
          xQueueReset(outQueue);
          netMqtt = true;
        }
      }
      vTaskDelay(pdMS_TO_TICKS(100));
      continue;
    }

    netMqtt = true;
    mqtt.loop();

    while (xQueueReceive(outQueue, &m, 0) == pdTRUE) {
      char topic[48];
      snprintf(topic, sizeof(topic), TOPIC_BASE "%s", m.leaf);
      mqtt.publish(topic, m.data, m.retain);
    }

    if (millis() - lastLink > 10000) {   // refresh RSSI for the dashboard
      lastLink = millis();
      publishLink(true);
    }

    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

// ======================================================
// MOTOR CONTROL
// ======================================================

void motorOff() {
  digitalWrite(RPWM_PIN, LOW);
  digitalWrite(LPWM_PIN, LOW);
}

void motorForward() {

  if (emergencyLatched) {
    return;
  }

  digitalWrite(LPWM_PIN, LOW);
  digitalWrite(RPWM_PIN, HIGH);

  motorState = FORWARD;
  motorStartTime = millis();
  blockageDetected = false;

  sendEvent("motor_start", "info", "Motor running forward; 2 s startup grace");
}

void motorReverse() {

  if (motorState != RECOVERY_PAUSE) {
    return;
  }

  digitalWrite(RPWM_PIN, LOW);
  digitalWrite(LPWM_PIN, HIGH);

  motorState = REVERSING;
  reverseStartTime = millis();

  sendEvent("reverse", "warning", "Short reverse to clear the blockage");
}

// ======================================================
// STARTUP GRACE PERIOD
// ======================================================

bool inStartupGrace() {
  return motorState == FORWARD &&
         millis() - motorStartTime < STARTUP_GRACE_MS;
}

// ======================================================
// LED CONTROL
// ======================================================

void updateLEDs() {
  digitalWrite(GREEN_LED_PIN, healthState == HEALTHY);
  digitalWrite(YELLOW_LED_PIN, healthState == WARNING);
  digitalWrite(RED_LED_PIN, healthState == DANGER);
}

// ======================================================
// EMERGENCY STOP
// ======================================================

void emergencyStop(const char* reason) {

  motorOff();

  if (motorState == STOPPED) {
    return;
  }

  motorState = STOPPED;
  emergencyLatched = true;
  healthState = DANGER;
  faultReason = reason;
  blockageDetected = false;

  updateLEDs();

  sendEvent("emergency_stop", "danger", reason);
}

// ======================================================
// BLOCKAGE RECOVERY
// ======================================================

void startBlockageRecovery() {

  if (motorState != FORWARD) {
    return;
  }

  if (!ALLOW_JAM_REVERSE) {
    emergencyStop("Motor blockage");
    return;
  }

  motorOff();

  emergencyLatched = true;
  healthState = DANGER;
  faultReason = "Motor blockage detected";
  motorState = RECOVERY_PAUSE;
  recoveryStartTime = millis();
  blockageDetected = false;

  updateLEDs();

  char msg[96];
  snprintf(msg, sizeof(msg), "Motor blockage detected at %.2f A", currentA);
  sendEvent("blockage", "danger", msg);
}

void handleBlockageRecovery() {

  unsigned long now = millis();

  if (motorState == RECOVERY_PAUSE) {

    if (now - recoveryStartTime >= REVERSE_PAUSE_MS) {

      if (!acsOK || !tempOK() || !adxlOK ||
          currentA > CURRENT_BEFORE_REVERSE) {
        emergencyStop("Unsafe conditions before reverse");
        return;
      }

      motorReverse();
    }
  }

  else if (motorState == REVERSING) {

    if (currentA >= REVERSE_CURRENT_LIMIT) {
      emergencyStop("Excessive reverse current");
      return;
    }

    if (now - reverseStartTime >= REVERSE_DURATION_MS) {
      emergencyStop("Blockage recovery completed");
    }
  }
}

// ======================================================
// ACS712
// ======================================================

float readCurrentVoltage() {

  float sum = 0.0;

  for (int i = 0; i < 32; i++) {
    sum += analogReadMilliVolts(ACS712_PIN);
    delayMicroseconds(200);
  }

  return sum / 32.0;
}

void calibrateACS712() {

  motorOff();

  Serial.println("Calibrating ACS712 (motor OFF)...");

  delay(1000);

  offset = 0.0;

  for (int i = 0; i < 500; i++) {
    offset += analogReadMilliVolts(ACS712_PIN);
    delay(2);
  }

  offset /= 500.0;

  acsOK = offset > 200.0 && offset < 2700.0;

  if (!acsOK) {
    emergencyStop("Invalid ACS712 offset");
    return;
  }

  if (offset < 1000.0 || offset > 1500.0) {
    sendEvent("calibration", "warning", "ACS712 offset outside 1000-1500 mV; verify divider and scaling");
  } else {
    sendEvent("calibration", "info", "ACS712 zero-current offset calibrated");
  }
}

void readCurrent() {

  adcVoltage = readCurrentVoltage();

  if (adcVoltage < 100.0 || adcVoltage > 3000.0) {
    acsOK = false;
    emergencyStop("Invalid ACS712 voltage");
    return;
  }

  acsOK = true;

  float signedCurrent = (adcVoltage - offset) / (SENSITIVITY * DIVIDER_RATIO);

  currentA = fabsf(signedCurrent);
  filteredCurrent = 0.75f * filteredCurrent + 0.25f * currentA;
  currentReady = true;

  if (inStartupGrace()) {
    blockageDetected = false;
    return;
  }

  if (currentA >= CURRENT_CRITICAL) {
    emergencyStop("Critical motor overcurrent");
    return;
  }

  if (motorState == REVERSING) {
    if (currentA >= REVERSE_CURRENT_LIMIT) {
      emergencyStop("Motor blocked during reverse");
    }
    return;
  }

  if (motorState != FORWARD) {
    blockageDetected = false;
    return;
  }

  if (currentA >= CURRENT_BLOCKAGE) {

    if (!blockageDetected) {
      blockageDetected = true;
      blockageStartTime = millis();
    }

    if (millis() - blockageStartTime >= BLOCKAGE_CONFIRM_MS) {
      startBlockageRecovery();
    }

  } else {
    blockageDetected = false;
  }
}

// ======================================================
// DHT22
// ======================================================

void readDHT22() {

  ambientTemp = dht.readTemperature();
  humidity = dht.readHumidity();

  dhtOK = !isnan(ambientTemp) && !isnan(humidity) &&
          humidity >= 0.0 && humidity <= 100.0;
}

// ======================================================
// DS18B20
// ======================================================

void readDS18B20() {

  motorTemp = ds18b20.getTempCByIndex(0);

  dsOK = !isnan(motorTemp) &&
         motorTemp != DEVICE_DISCONNECTED_C &&
         motorTemp >= -55.0 &&
         motorTemp <= 125.0;

  if (!dsOK && mlxPresent && mlxOK) {
    if (!usingIrFallback) {
      usingIrFallback = true;
      sendEvent("sensor_fallback", "warning", "DS18B20 lost - protection continues on the MLX90614 IR temperature");
    }
  } else if (!dsOK) {
    emergencyStop("DS18B20 disconnected");
  } else if (usingIrFallback) {
    usingIrFallback = false;
    sendEvent("sensor_fallback", "info", "DS18B20 back - protection uses the contact temperature again");
  }

  float tp = protectTemp();
  if (!isnan(tp) && tp >= MOTOR_TEMP_DANGER) {
    emergencyStop("Critical motor temperature");
  }

  ds18b20.requestTemperatures();
  lastDS = millis();
}

// ======================================================
// ADXL345
// ======================================================

bool writeADXL(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(adxlAddress);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

bool readADXL(uint8_t reg, uint8_t* buffer, uint8_t count) {

  Wire.beginTransmission(adxlAddress);
  Wire.write(reg);

  if (Wire.endTransmission(false) != 0) {
    return false;
  }

  if (Wire.requestFrom(adxlAddress, count) != count) {
    return false;
  }

  for (int i = 0; i < count; i++) {
    buffer[i] = Wire.read();
  }

  return true;
}

bool initADXL345() {

  uint8_t deviceID = 0;

  adxlAddress = 0x53;

  if (!readADXL(0x00, &deviceID, 1) || deviceID != 0xE5) {

    adxlAddress = 0x1D;

    if (!readADXL(0x00, &deviceID, 1) || deviceID != 0xE5) {
      return false;
    }
  }

  if (!writeADXL(0x2D, 0x00)) return false;   // standby
  if (!writeADXL(0x31, 0x0A)) return false;   // full resolution, +/-8 g
  if (!writeADXL(0x2C, 0x0C)) return false;   // 400 Hz output data rate (200 Hz bandwidth)
  if (!writeADXL(0x38, 0x80)) return false;   // FIFO stream mode (32 samples deep)
  if (!writeADXL(0x2D, 0x08)) return false;   // measure

  return true;
}

void fftInPlace(float* re, float* im, int n) {
  for (int i = 1, j = 0; i < n; i++) {             // bit reversal
    int bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { float t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (int len = 2; len <= n; len <<= 1) {
    float ang = -2.0f * PI / len, wr = cosf(ang), wi = sinf(ang);
    for (int i = 0; i < n; i += len) {
      float cr = 1, ci = 0;
      for (int k = 0; k < len / 2; k++) {
        float ur = re[i + k], ui = im[i + k];
        float xr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        float xi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + xr; im[i + k] = ui + xi;
        re[i + k + len / 2] = ur - xr; im[i + k + len / 2] = ui - xi;
        float nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

void addAxisSpectrum(const float* v, float* power) {
  float mean = 0;
  for (int i = 0; i < FFT_N; i++) mean += v[i];
  mean /= FFT_N;
  for (int i = 0; i < FFT_N; i++) {
    float w = 0.5f - 0.5f * cosf(2 * PI * i / (FFT_N - 1));   // Hann
    fre[i] = (v[i] - mean) * w;
    fim[i] = 0;
  }
  fftInPlace(fre, fim, FFT_N);
  for (int k = 0; k < FFT_N / 2; k++) power[k] += fre[k] * fre[k] + fim[k] * fim[k];
}

void computeSpectrum() {
  static float power[FFT_N / 2];
  for (int k = 0; k < FFT_N / 2; k++) power[k] = 0;
  addAxisSpectrum(vx, power);
  addAxisSpectrum(vy, power);
  addAxisSpectrum(vz, power);
  const float scale = 2.0f / (FFT_N * 0.5f);   // Hann coherent gain 0.5 -> amplitude in g
  float df = FS_HZ / FFT_N;
  bandLow = bandMid = bandHigh = 0;
  specPeakG = 0; specPeakHz = 0;
  for (int i = 0; i < 3; i++) { topHz[i] = 0; topG[i] = 0; }
  for (int k = 1; k < FFT_N / 2; k++) {        // skip DC
    float a = sqrtf(power[k]) * scale;
    specAmp[k] = a;
    float f = k * df;
    if (f < 10) bandLow += a * a; else if (f < 50) bandMid += a * a; else bandHigh += a * a;
  }
  for (int k = 2; k < FFT_N / 2 - 1; k++) {    // local maxima above 2 Hz
    float a = specAmp[k];
    if (a <= specAmp[k - 1] || a < specAmp[k + 1]) continue;
    for (int i = 0; i < 3; i++) {
      if (a > topG[i]) {
        for (int j = 2; j > i; j--) { topG[j] = topG[j - 1]; topHz[j] = topHz[j - 1]; }
        topG[i] = a; topHz[i] = k * df;
        break;
      }
    }
  }
  specPeakHz = topHz[0]; specPeakG = topG[0];
  bandLow = sqrtf(bandLow); bandMid = sqrtf(bandMid); bandHigh = sqrtf(bandHigh);
  for (int b = 0; b < 32; b++) {
    float m = 0;
    for (int k = b * 4; k < b * 4 + 4 && k < FFT_N / 2; k++) if (k > 0 && specAmp[k] > m) m = specAmp[k];
    specBins[b] = (uint16_t)fminf(65535.0f, m * 1000.0f);
  }
  specReady = true;
}

// Drains the ADXL345 FIFO (400 Hz). Shock check per sample, RMS + spectrum per 256-sample window.
void readVibration() {

  if (!adxlInitialized) {
    return;
  }

  uint8_t status;
  if (!readADXL(0x39, &status, 1)) {
    adxlOK = false;
    emergencyStop("ADXL345 communication failure");
    return;
  }

  int entries = status & 0x3F;
  uint8_t data[6];

  for (int e = 0; e < entries; e++) {

    if (!readADXL(0x32, data, 6)) {
      adxlOK = false;
      emergencyStop("ADXL345 communication failure");
      return;
    }

    adxlOK = true;

    int16_t rawX = (int16_t)(data[0] | (data[1] << 8));
    int16_t rawY = (int16_t)(data[2] | (data[3] << 8));
    int16_t rawZ = (int16_t)(data[4] | (data[5] << 8));

    ax = rawX * 0.0039f;
    ay = rawY * 0.0039f;
    az = rawZ * 0.0039f;

    if (fabsf(ax) >= 7.5f || fabsf(ay) >= 7.5f || fabsf(az) >= 7.5f) {
      emergencyStop("Extreme mechanical shock");
    }

    vx[vibCount] = ax;
    vy[vibCount] = ay;
    vz[vibCount] = az;
    vibCount++;

    if (vibCount >= FFT_N) {

      float sx = 0, sy = 0, sz = 0, sq = 0;
      for (int i = 0; i < FFT_N; i++) {
        sx += vx[i]; sy += vy[i]; sz += vz[i];
        sq += vx[i] * vx[i] + vy[i] * vy[i] + vz[i] * vz[i];
      }
      float mx = sx / FFT_N, my = sy / FFT_N, mz = sz / FFT_N;
      vibrationRMS = sqrtf(fmaxf(0.0f, sq / FFT_N - mx * mx - my * my - mz * mz));   // gravity removed
      vibrationReady = true;

      computeSpectrum();
      vibCount = 0;

      if (vibrationRMS >= VIBRATION_DANGER) {
        emergencyStop("Critical motor vibration");
      }
    }
  }
}

// ======================================================
// OPTIONAL I2C SENSORS
// ======================================================

bool i2cProbe(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

bool readWord(uint8_t addr, uint8_t reg, uint16_t& out, bool lsbFirst) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  uint8_t n = lsbFirst ? 3 : 2;               // MLX90614 adds a PEC byte
  if (Wire.requestFrom(addr, n) != n) return false;
  uint8_t a = Wire.read(), b = Wire.read();
  if (lsbFirst) Wire.read();
  out = lsbFirst ? (uint16_t)(a | (b << 8)) : (uint16_t)((a << 8) | b);
  return true;
}

bool writeWord(uint8_t addr, uint8_t reg, uint16_t value) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  Wire.write(value >> 8);
  Wire.write(value & 0xFF);
  return Wire.endTransmission() == 0;
}

void readMlx() {
  uint16_t obj, amb;
  if (readWord(MLX_ADDR, 0x07, obj, true) && readWord(MLX_ADDR, 0x06, amb, true) && !(obj & 0x8000)) {
    irTemp = obj * 0.02f - 273.15f;
    irAmbient = amb * 0.02f - 273.15f;
    mlxOK = irTemp > -40 && irTemp < 200;
  } else {
    mlxOK = false;
  }
}

// Shunt 0.1 ohm, current LSB 0.1 mA (both INA219 and INA226 breakout defaults).
bool initIna() {
  if (!i2cProbe(INA_ADDR)) return false;
  uint16_t id = 0;
  if (readWord(INA_ADDR, 0xFE, id, false) && id == 0x5449) {
    inaType = 2;                                   // INA226
    writeWord(INA_ADDR, 0x00, 0x4527);             // 16 averages, 1.1 ms conversions, continuous
    writeWord(INA_ADDR, 0x05, 512);                // CAL = 0.00512 / (0.0001 A * 0.1 ohm)
  } else {
    inaType = 1;                                   // INA219
    writeWord(INA_ADDR, 0x00, 0x399F);             // 32 V range, +/-320 mV shunt, 12-bit, continuous
    writeWord(INA_ADDR, 0x05, 4096);               // CAL = 0.04096 / (0.0001 A * 0.1 ohm)
  }
  return true;
}

void readIna() {
  uint16_t bus, cur;
  if (!readWord(INA_ADDR, 0x02, bus, false) || !readWord(INA_ADDR, 0x04, cur, false)) {
    inaOK = false;
    return;
  }
  busVoltage = inaType == 2 ? bus * 0.00125f : (bus >> 3) * 0.004f;
  inaCurrent = (int16_t)cur * 0.0001f;
  inaOK = busVoltage >= 0 && busVoltage < 36;
}

void IRAM_ATTR onTachPulse() { tachPulses++; }

void startTach() {
  if (tachPPR == 0) return;
  pinMode(TACH_PIN, INPUT_PULLUP);
  attachInterrupt(digitalPinToInterrupt(TACH_PIN), onTachPulse, FALLING);
  lastTach = millis();
}

void readTach() {
  unsigned long dt = millis() - lastTach;
  if (tachPPR == 0 || dt < 1000) return;
  noInterrupts();
  uint32_t pulses = tachPulses;
  tachPulses = 0;
  interrupts();
  lastTach = millis();
  shaftRpm = pulses * 60000.0f / dt / tachPPR;
}

void detectSensors() {
  mlxPresent = i2cProbe(MLX_ADDR);
  if (mlxPresent) readMlx();
  initIna();
  prefs.begin("motorguard", true);
  tachPPR = prefs.getUChar("tach", 0);
  prefs.end();
  startTach();
  char msg[160];
  snprintf(msg, sizeof(msg), "Detected: MLX90614 %s, %s, tachometer %s",
           mlxPresent ? "yes" : "no", inaType == 2 ? "INA226" : inaType == 1 ? "INA219" : "no INA",
           tachPPR ? "on" : "off");
  sendEvent("sensors", "info", msg);
}

// ======================================================
// SAFETY LIMITS (desired values come from approved thresholds)
// ======================================================

bool limitsOrdered() {
  return MOTOR_TEMP_WARNING < MOTOR_TEMP_DANGER &&
         CURRENT_WARNING < CURRENT_BLOCKAGE && CURRENT_BLOCKAGE < CURRENT_CRITICAL &&
         VIBRATION_WARNING < VIBRATION_DANGER;
}

void reportLimits() {
  char buf[360];
  snprintf(buf, sizeof(buf),
    "{\"type\":\"limits\",\"device\":\"" DEVICE_ID "\",\"TEMP_WARN\":%.2f,\"TEMP_DANGER\":%.2f,\"I_WARN\":%.2f,"
    "\"I_BLOCK\":%.2f,\"I_CRIT\":%.2f,\"VIB_WARN\":%.2f,\"VIB_DANGER\":%.2f}",
    MOTOR_TEMP_WARNING, MOTOR_TEMP_DANGER, CURRENT_WARNING, CURRENT_BLOCKAGE, CURRENT_CRITICAL,
    VIBRATION_WARNING, VIBRATION_DANGER);
  emit("limits", buf, true);
}

void loadLimits() {
  prefs.begin("motorguard", true);
  for (int i = 0; i < LIMIT_COUNT; i++) {
    float v = prefs.getFloat(LIMITS[i].key, *LIMITS[i].value);
    *LIMITS[i].value = constrain(v, LIMITS[i].hardMin, LIMITS[i].hardMax);
  }
  prefs.end();
  if (!limitsOrdered()) {   // corrupted storage: fall back to safe defaults
    MOTOR_TEMP_WARNING = 45; MOTOR_TEMP_DANGER = 60; CURRENT_WARNING = 1.0; CURRENT_BLOCKAGE = 1.3;
    CURRENT_CRITICAL = 2.0; VIBRATION_WARNING = 0.3; VIBRATION_DANGER = 0.8;
  }
}

void setLimit(const char* key, float value) {
  for (int i = 0; i < LIMIT_COUNT; i++) {
    if (strcasecmp(LIMITS[i].key, key) != 0) continue;
    float old = *LIMITS[i].value;
    float v = constrain(value, LIMITS[i].hardMin, LIMITS[i].hardMax);
    *LIMITS[i].value = v;
    char msg[120];
    if (!limitsOrdered()) {
      *LIMITS[i].value = old;
      snprintf(msg, sizeof(msg), "Refused %s=%.2f: warning must stay below trip", LIMITS[i].key, v);
      sendAck("SET", false, msg);
      return;
    }
    prefs.begin("motorguard", false);
    prefs.putFloat(LIMITS[i].key, v);
    prefs.end();
    snprintf(msg, sizeof(msg), "%s=%.2f%s", LIMITS[i].key, v, v != value ? " (clamped to hard limit)" : "");
    sendAck("SET", true, msg);
    return;
  }
  sendAck("SET", false, "Unknown limit");
}

// ======================================================
// HEALTH DECISION MAKING
// ======================================================

void reportHealthChange() {
  if (healthState == reportedHealth) {
    return;
  }
  reportedHealth = healthState;
  if (healthState == HEALTHY) {
    sendEvent("health", "info", "Back to healthy");
  } else if (healthState == WARNING) {
    sendEvent("health", "warning", warningReason);
  } else {
    sendEvent("health", "danger", faultReason);
  }
}

void evaluateHealth() {

  if (emergencyLatched) {
    healthState = DANGER;
    updateLEDs();
    reportHealthChange();
    return;
  }

  if (motorState == INITIALIZING) {

    healthState = WARNING;
    warningReason = "Waiting for sensors";

    if (tempOK() && adxlOK && acsOK && vibrationReady && currentReady) {

      if (currentA > CURRENT_BEFORE_REVERSE) {
        emergencyStop("Unexpected current before startup");
        return;
      }

      motorForward();

    } else {
      updateLEDs();
      return;
    }
  }

  if (inStartupGrace()) {
    healthState = WARNING;
    warningReason = "Motor starting - stabilizing";
    updateLEDs();
    return;
  }

  bool warning = false;
  warningReason = "None";

  if (usingIrFallback) {
    warning = true;
    warningReason = "DS18B20 failed - using IR temperature";
  }

  if (protectTemp() >= MOTOR_TEMP_WARNING) {
    warning = true;
    warningReason = "High motor temperature";
  }

  if (dhtOK && ambientTemp >= AMBIENT_TEMP_WARNING) {
    warning = true;
    warningReason = "High ambient temperature";
  }

  if (dhtOK && humidity >= HUMIDITY_WARNING) {
    warning = true;
    warningReason = "High humidity";
  }

  if (vibrationReady && vibrationRMS >= VIBRATION_WARNING) {
    warning = true;
    warningReason = "Abnormal motor vibration";
  }

  if (filteredCurrent >= CURRENT_WARNING || blockageDetected) {
    warning = true;
    warningReason = "High motor current";
  }

  if (motorState == FORWARD && filteredCurrent < CURRENT_MIN) {
    warning = true;
    warningReason = "Motor current too low";
  }

  if (!dhtOK) {
    warning = true;
    warningReason = "DHT22 unavailable";
  }

  healthState = warning ? WARNING : HEALTHY;

  updateLEDs();
  reportHealthChange();
}

// ======================================================
// OPERATOR COMMANDS (from the dashboard, via MQTT + USB)
// ======================================================

void operatorStop() {
  if (motorState == STOPPED) {
    sendAck("STOP", true, "Motor already stopped");
    return;
  }
  emergencyStop("Operator stop from dashboard");
  sendAck("STOP", true, "Motor stopped by operator");
}

// A restart is always an explicit operator decision, and only when it is safe.
void operatorReset() {

  if (!emergencyLatched && motorState != STOPPED) {
    sendAck("RESET", false, "Nothing to reset: no latched fault");
    return;
  }

  if (motorState == RECOVERY_PAUSE || motorState == REVERSING) {
    sendAck("RESET", false, "Blockage recovery in progress; wait for it to finish");
    return;
  }

  if (!tempOK() || !adxlOK || !acsOK) {
    sendAck("RESET", false, "Refused: a required sensor is not valid");
    return;
  }

  if (protectTemp() >= MOTOR_TEMP_WARNING) {
    char m[80];
    snprintf(m, sizeof(m), "Refused: motor still above %.1f C; let it cool", MOTOR_TEMP_WARNING);
    sendAck("RESET", false, m);
    return;
  }

  if (currentA > CURRENT_BEFORE_REVERSE) {
    sendAck("RESET", false, "Refused: current present while the motor is off");
    return;
  }

  emergencyLatched = false;
  faultReason = "None";
  warningReason = "Operator restart";
  motorState = INITIALIZING;
  healthState = WARNING;
  updateLEDs();

  sendAck("RESET", true, "Fault cleared by operator; motor restarts after sensor check");
  sendEvent("operator_reset", "info", "Operator cleared the latched fault");
}

void netStatus() {
  char msg[200], host[64], ssid[40];
  safeText(host, sizeof(host), netHost);
  safeText(ssid, sizeof(ssid), netSsid);
  if (strlen(netSsid) == 0) {
    snprintf(msg, sizeof(msg), "Wi-Fi not configured (USB only)");
  } else if (!netWifi) {
    snprintf(msg, sizeof(msg), "Wi-Fi %s: connecting... broker %s:%u", ssid, host, netPort);
  } else {
    snprintf(msg, sizeof(msg), "Wi-Fi %s ip %s rssi %d dBm | MQTT %s:%u %s",
             ssid, netIp, netRssi, host, netPort, netMqtt ? "connected" : "connecting...");
  }
  sendAck("NET", netMqtt, msg);
}

// Network configuration: USB serial only, never accepted from MQTT.
bool handleConfigCommand(char* line) {

  if (strncasecmp(line, "WIFI ", 5) == 0) {
    char* arg = line + 5;
    prefs.begin("motorguard", false);
    if (strcasecmp(arg, "OFF") == 0) {
      prefs.remove("ssid");
      prefs.remove("pass");
      prefs.end();
      netReload = true;
      sendAck("WIFI", true, "Wi-Fi disabled; USB only");
      return true;
    }
    char* sep = strchr(arg, '|');
    if (sep == nullptr || sep == arg || strlen(arg) > 100) {
      prefs.end();
      sendAck("WIFI", false, "Use: WIFI ssid|password");
      return true;
    }
    *sep = 0;
    prefs.putString("ssid", arg);
    prefs.putString("pass", sep + 1);
    prefs.end();
    netReload = true;
    char msg[96], ssid[40];
    safeText(ssid, sizeof(ssid), arg);
    snprintf(msg, sizeof(msg), "Wi-Fi saved for %s", ssid);
    sendAck("WIFI", true, msg);
    return true;
  }

  if (strncasecmp(line, "BROKER ", 7) == 0) {
    char* host = line + 7;
    char* colon = strrchr(host, ':');
    uint16_t port = 1883;
    if (colon != nullptr) {
      *colon = 0;
      port = (uint16_t)atoi(colon + 1);
    }
    if (strlen(host) == 0 || strlen(host) > 60 || port == 0) {
      sendAck("BROKER", false, "Use: BROKER host[:port]");
      return true;
    }
    prefs.begin("motorguard", false);
    prefs.putString("host", host);
    prefs.putUShort("port", port);
    prefs.end();
    netReload = true;
    char msg[96], h[64];
    safeText(h, sizeof(h), host);
    snprintf(msg, sizeof(msg), "Broker saved: %s:%u", h, port);
    sendAck("BROKER", true, msg);
    return true;
  }

  if (strncasecmp(line, "MQTTAUTH ", 9) == 0) {
    char* arg = line + 9;
    prefs.begin("motorguard", false);
    if (strcasecmp(arg, "OFF") == 0) {
      prefs.remove("muser");
      prefs.remove("mpass");
      prefs.end();
      netReload = true;
      sendAck("MQTTAUTH", true, "MQTT login removed");
      return true;
    }
    char* sep = strchr(arg, '|');
    if (sep == nullptr || sep == arg) {
      prefs.end();
      sendAck("MQTTAUTH", false, "Use: MQTTAUTH user|password");
      return true;
    }
    *sep = 0;
    prefs.putString("muser", arg);
    prefs.putString("mpass", sep + 1);
    prefs.end();
    netReload = true;
    sendAck("MQTTAUTH", true, "MQTT login saved");
    return true;
  }

  if (strncasecmp(line, "TACH ", 5) == 0) {
    int ppr = atoi(line + 5);
    if (ppr < 0 || ppr > 64) {
      sendAck("TACH", false, "Use: TACH <pulses per revolution 1-64>, TACH 0 = off");
      return true;
    }
    prefs.begin("motorguard", false);
    prefs.putUChar("tach", (uint8_t)ppr);
    prefs.end();
    tachPPR = (uint8_t)ppr;
    if (ppr) startTach(); else detachInterrupt(digitalPinToInterrupt(TACH_PIN));
    sendAck("TACH", true, ppr ? "Tachometer on GPIO 33 enabled" : "Tachometer disabled");
    return true;
  }

  if (strcasecmp(line, "NET") == 0) {
    netStatus();
    return true;
  }

  return false;
}

void handleCommand(char* line, bool fromNetwork) {

  // trim trailing spaces / CR
  int n = strlen(line);
  while (n > 0 && (line[n - 1] == ' ' || line[n - 1] == '\r' || line[n - 1] == '\n')) {
    line[--n] = 0;
  }

  if (n == 0) {
    return;
  }

  if (!fromNetwork && handleConfigCommand(line)) {
    return;
  }

  if (strncasecmp(line, "SET ", 4) == 0) {
    char key[16];
    float value;
    if (sscanf(line + 4, "%15s %f", key, &value) == 2) {
      setLimit(key, value);
      reportLimits();
    } else {
      sendAck("SET", false, "Use: SET <TEMP_WARN|TEMP_DANGER|I_WARN|I_BLOCK|I_CRIT|VIB_WARN|VIB_DANGER> <value>");
    }
    return;
  }

  if (strcasecmp(line, "LIMITS") == 0) {
    reportLimits();
    sendAck("LIMITS", true, "Limits reported");
    return;
  }

  if (strcasecmp(line, "PING") == 0) {
    sendAck("PING", true, FIRMWARE_VERSION);
  } else if (strcasecmp(line, "STOP") == 0) {
    operatorStop();
  } else if (strcasecmp(line, "RESET") == 0) {
    operatorReset();
  } else if (strcasecmp(line, "VERBOSE 1") == 0) {
    verbose = true;
    sendAck("VERBOSE", true, "Human-readable status on");
  } else if (strcasecmp(line, "VERBOSE 0") == 0) {
    verbose = false;
    sendAck("VERBOSE", true, "Human-readable status off");
  } else {
    sendAck("UNKNOWN", false, fromNetwork
      ? "Commands: PING, STOP, RESET, VERBOSE 0|1"
      : "Commands: PING, STOP, RESET, VERBOSE 0|1, NET, WIFI ssid|pass, BROKER host[:port], MQTTAUTH user|pass");
  }
}

void readSerialCommands() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      rxBuffer[rxLength] = 0;
      handleCommand(rxBuffer, false);
      rxLength = 0;
    } else if (rxLength < sizeof(rxBuffer) - 1) {
      rxBuffer[rxLength++] = c;
    }
  }
  char cmd[48];
  while (cmdQueue != nullptr && xQueueReceive(cmdQueue, cmd, 0) == pdTRUE) {
    handleCommand(cmd, true);
  }
}

// ======================================================
// TELEMETRY
// ======================================================

void sendTelemetry() {

  telemetrySeq++;

  char t[16], amb[16], hum[16], cur[16], curf[16], vib[16], x[16], y[16], z[16], off[16];

  jsonNumber(t,   sizeof(t),   dsOK ? motorTemp : NAN, 2);
  jsonNumber(amb, sizeof(amb), dhtOK ? ambientTemp : NAN, 1);
  jsonNumber(hum, sizeof(hum), dhtOK ? humidity : NAN, 1);
  jsonNumber(cur, sizeof(cur), currentReady ? currentA : NAN, 3);
  jsonNumber(curf,sizeof(curf),currentReady ? filteredCurrent : NAN, 3);
  jsonNumber(vib, sizeof(vib), vibrationReady ? vibrationRMS : NAN, 3);
  jsonNumber(x,   sizeof(x),   adxlOK ? ax : NAN, 3);
  jsonNumber(y,   sizeof(y),   adxlOK ? ay : NAN, 3);
  jsonNumber(z,   sizeof(z),   adxlOK ? az : NAN, 3);
  jsonNumber(off, sizeof(off), offset, 1);
  char irt[16], ira[16], bv[16], ic[16], rpm[16];
  jsonNumber(irt, sizeof(irt), mlxPresent && mlxOK ? irTemp : NAN, 2);
  jsonNumber(ira, sizeof(ira), mlxPresent && mlxOK ? irAmbient : NAN, 2);
  jsonNumber(bv,  sizeof(bv),  inaType && inaOK ? busVoltage : NAN, 3);
  jsonNumber(ic,  sizeof(ic),  inaType && inaOK ? inaCurrent : NAN, 4);
  jsonNumber(rpm, sizeof(rpm), tachPPR ? shaftRpm : NAN, 0);
  char spec[420] = "null";
  if (specReady && adxlOK) {
    int p = snprintf(spec, sizeof(spec), "{\"fs\":400,\"n\":256,\"peak_hz\":%.2f,\"peak_g\":%.4f,\"bands\":[%.4f,%.4f,%.4f],\"top\":[[%.2f,%.4f],[%.2f,%.4f],[%.2f,%.4f]],\"bins\":[",
      specPeakHz, specPeakG, bandLow, bandMid, bandHigh, topHz[0], topG[0], topHz[1], topG[1], topHz[2], topG[2]);
    for (int b = 0; b < 32 && p < (int)sizeof(spec) - 8; b++) p += snprintf(spec + p, sizeof(spec) - p, b ? ",%u" : "%u", specBins[b]);
    snprintf(spec + p, sizeof(spec) - p, "]}");
  }

  char ipText[16];
  safeText(ipText, sizeof(ipText), netIp);

  char buf[1400];
  snprintf(buf, sizeof(buf),
    "{\"type\":\"telemetry\",\"device\":\"" DEVICE_ID "\",\"firmware\":\"" FIRMWARE_VERSION "\","
    "\"seq\":%lu,\"uptime_ms\":%lu,"
    "\"temperature\":%s,\"ambient\":%s,\"humidity\":%s,"
    "\"current\":%s,\"current_filtered\":%s,\"vibration\":%s,\"ax\":%s,\"ay\":%s,\"az\":%s,"
    "\"ir_temp\":%s,\"ir_ambient\":%s,\"bus_voltage\":%s,\"ina_current\":%s,\"rpm\":%s,\"spec\":%s,"
    "\"motor_state\":\"%s\",\"health\":\"%s\",\"warning\":\"%s\",\"fault\":\"%s\","
    "\"latched\":%s,\"startup_grace\":%s,\"rpwm\":%d,\"lpwm\":%d,\"acs_offset_mv\":%s,"
    "\"sensors\":{\"dht22\":%s,\"ds18b20\":%s,\"adxl345\":%s,\"acs712\":%s%s%s%s},"
    "\"net\":{\"wifi\":%s,\"mqtt\":%s,\"rssi\":%d,\"ip\":\"%s\"}}",
    telemetrySeq, millis(),
    t, amb, hum, cur, curf, vib, x, y, z,
    irt, ira, bv, ic, rpm, spec,
    motorStateText(), healthText(healthState),
    healthState == WARNING ? warningReason : "None",
    healthState == DANGER ? faultReason : "None",
    emergencyLatched ? "true" : "false",
    inStartupGrace() ? "true" : "false",
    digitalRead(RPWM_PIN), digitalRead(LPWM_PIN), off,
    dhtOK ? "true" : "false", dsOK ? "true" : "false",
    adxlOK ? "true" : "false", acsOK ? "true" : "false",
    mlxPresent ? (mlxOK ? ",\"mlx90614\":true" : ",\"mlx90614\":false") : "",
    inaType ? (inaOK ? ",\"ina\":true" : ",\"ina\":false") : "",
    tachPPR ? ",\"tach\":true" : "",
    netWifi ? "true" : "false", netMqtt ? "true" : "false", netWifi ? netRssi : 0, ipText);

  emit("telemetry", buf, true);
}

// Human-readable block for the Arduino serial monitor (VERBOSE 1)
void printStatus() {
  Serial.println();
  Serial.println("==================== SMART MOTOR MONITORING ====================");
  Serial.printf("Ambient %.2f C | Humidity %.2f %% | DHT22 %s\n", ambientTemp, humidity, dhtOK ? "OK" : "ERROR");
  Serial.printf("Motor temperature %.2f C | DS18B20 %s\n", motorTemp, dsOK ? "OK" : "ERROR");
  Serial.printf("Current %.3f A (filtered %.3f A) | ADC %.1f mV | offset %.1f mV | ACS712 %s\n",
                currentA, filteredCurrent, adcVoltage, offset, acsOK ? "OK" : "ERROR");
  Serial.printf("Vibration RMS %.3f g (x %.3f y %.3f z %.3f) | ADXL345 %s\n",
                vibrationRMS, ax, ay, az, adxlOK ? "OK" : "ERROR");
  Serial.printf("Motor %s | Health %s | %s\n", motorStateText(), healthText(healthState),
                healthState == DANGER ? faultReason : warningReason);
}

// ======================================================
// SETUP
// ======================================================

void setup() {

  Serial.begin(115200);

  pinMode(RPWM_PIN, OUTPUT);
  pinMode(LPWM_PIN, OUTPUT);
  motorOff();

  pinMode(GREEN_LED_PIN, OUTPUT);
  pinMode(YELLOW_LED_PIN, OUTPUT);
  pinMode(RED_LED_PIN, OUTPUT);

  healthState = WARNING;
  updateLEDs();

  pinMode(ACS712_PIN, INPUT);
  analogReadResolution(12);
  analogSetPinAttenuation(ACS712_PIN, ADC_11db);

  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.setClock(100000);
  Wire.setTimeOut(20);

  dht.begin();
  lastDHT = millis();

  ds18b20.begin();
  ds18b20.setResolution(12);
  ds18b20.setWaitForConversion(false);

  Serial.println("{\"type\":\"hello\",\"device\":\"" DEVICE_ID "\",\"firmware\":\"" FIRMWARE_VERSION "\"}");

  // Network runs in its own task on core 0 so a slow Wi-Fi/MQTT link never delays protection.
  outQueue = xQueueCreate(6, sizeof(OutMsg));
  cmdQueue = xQueueCreate(4, 48);
  mqtt.setBufferSize(1600);
  mqtt.setKeepAlive(15);
  mqtt.setSocketTimeout(3);
  mqtt.setCallback(onMqttMessage);
  xTaskCreatePinnedToCore(netTask, "net", 8192, nullptr, 1, nullptr, 0);

  adxlInitialized = initADXL345();
  adxlOK = adxlInitialized;

  if (!adxlOK) {
    emergencyStop("ADXL345 not detected");
  }

  loadLimits();
  detectSensors();
  reportLimits();

  if (ds18b20.getDeviceCount() == 0 && !mlxPresent) {
    emergencyStop("DS18B20 not detected");
  }

  calibrateACS712();

  ds18b20.requestTemperatures();
  lastDS = millis();

  sendEvent("boot", "info", "MotorGuard rig ready; checking sensors");
}

// ======================================================
// MAIN LOOP
// ======================================================

void loop() {

  if (motorState == REVERSING) {
    handleBlockageRecovery();
  }

  if (millis() - lastCurrent >= CURRENT_INTERVAL) {
    lastCurrent = millis();
    readCurrent();
  }

  handleBlockageRecovery();

  if (millis() - lastVibration >= VIBRATION_INTERVAL) {
    lastVibration = millis();
    readVibration();
  }

  handleBlockageRecovery();

  if (motorState != REVERSING) {

    if (millis() - lastDS >= DS_INTERVAL) {
      readDS18B20();
    }

    if (millis() - lastDHT >= DHT_INTERVAL) {
      lastDHT = millis();
      readDHT22();
    }

    if (mlxPresent && millis() - lastMlx >= 500) {
      lastMlx = millis();
      readMlx();
    }

    if (inaType && millis() - lastIna >= 250) {
      lastIna = millis();
      readIna();
    }

    readTach();

    readSerialCommands();
  }

  evaluateHealth();

  handleBlockageRecovery();

  if (motorState != REVERSING && millis() - lastTelemetry >= TELEMETRY_INTERVAL) {
    lastTelemetry = millis();
    sendTelemetry();
  }

  if (verbose && motorState != REVERSING && millis() - lastSerial >= SERIAL_INTERVAL) {
    lastSerial = millis();
    printStatus();
  }

  delay(1);
}
