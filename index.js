const express = require("express");
const cors = require("cors");
const http = require("http");
const { WebSocketServer, WebSocket } = require("ws");

const app = express();

app.use(cors());
app.use(express.json());

// ==========================================
// ROBOT STATE
// ==========================================

let currentMovement = "Stopped";
let currentDistanceMeters = null;

let robotConnected = false;

const allowedCommands = new Set([
  "Forward",
  "Backward",
  "Left",
  "Right",
  "Stopped",
]);

// Duplicate voice command protection
let lastVoiceKey = "";
let lastVoiceTime = 0;

// ==========================================
// HTTP ROUTES
// ==========================================

app.get("/", (req, res) => {
  res.json({
    project: "SPR-01",
    message: "Robot backend is running",
    mode: "simulation",
    robotConnected,
    movement: currentMovement,
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,
    movement: currentMovement,
    distanceMeters: currentDistanceMeters,
    robotConnected,
    mode: "simulation",
  });
});

// ==========================================
// HTTP SERVER
// ==========================================

const server = http.createServer(app);

const wss = new WebSocketServer({
  server,
});

// ==========================================
// BROADCAST
// ==========================================

function broadcast(data) {
  const message = JSON.stringify(data);

  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

// ==========================================
// WEBSOCKET CONNECTION
// ==========================================

wss.on("connection", (socket) => {
  socket.role = "unknown";
  socket.source = "unknown";

  console.log("[WS] New client connected");

  // Initial state
  socket.send(
    JSON.stringify({
      type: "server_ready",
      movement: currentMovement,
      distanceMeters: currentDistanceMeters,
      robotConnected,
      mode: "simulation",
    }),
  );

  // ========================================
  // INCOMING MESSAGES
  // ========================================

  socket.on("message", (rawMessage) => {
    try {
      const data = JSON.parse(rawMessage.toString());

      // ------------------------------------
      // CLIENT IDENTIFICATION
      // ------------------------------------

      if (data.type === "client_hello") {
        if (data.role !== "robot" && data.role !== "controller") {
          return;
        }

        socket.role = data.role;

        socket.source =
          data.source === "robot"
            ? "robot"
            : data.source === "pixel"
              ? "pixel"
              : data.role;

        if (socket.role === "robot") {
          robotConnected = true;

          console.log("[ROBOT] ESP32 connected");
        } else {
          console.log(`[CONTROLLER] ${socket.source} connected`);
        }

        socket.send(
          JSON.stringify({
            type: "hello_ack",
            success: true,
            role: socket.role,
          }),
        );

        return;
      }

      // ------------------------------------
      // ROBOT STATUS
      // ------------------------------------

      if (data.type === "robot_status") {
        if (socket.role !== "robot") {
          return;
        }

        console.log("[ROBOT STATUS]", data.status, data.detail || "");

        broadcast({
          type: "robot_status",
          status: data.status || "unknown",
          detail: data.detail || "",
          value: data.value ?? null,
          updatedAt: new Date().toISOString(),
        });

        return;
      }

      // ------------------------------------
      // ONLY COMMAND MESSAGES
      // ------------------------------------

      if (data.type !== "command") {
        return;
      }

      // Only React controller can command
      if (socket.role !== "controller") {
        socket.send(
          JSON.stringify({
            type: "error",
            message: "Controller not registered",
          }),
        );

        return;
      }

      // Validate movement
      if (!allowedCommands.has(data.direction)) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: "Invalid robot command",
          }),
        );

        return;
      }

      // ------------------------------------
      // tom WAKE WORD VALIDATION
      // ------------------------------------

      if (data.voice === true && data.wakeWordVerified !== true) {
        socket.send(
          JSON.stringify({
            type: "error",
            message: "tom wake word required",
          }),
        );

        return;
      }

      // ------------------------------------
      // DISTANCE VALIDATION
      // ------------------------------------

      let distanceMeters = null;

      if (data.distanceMeters !== undefined && data.distanceMeters !== null) {
        distanceMeters = Number(data.distanceMeters);

        if (
          !Number.isFinite(distanceMeters) ||
          distanceMeters <= 0 ||
          distanceMeters > 20
        ) {
          socket.send(
            JSON.stringify({
              type: "error",
              message: "Distance must be 0-20 metres",
            }),
          );

          return;
        }

        if (data.direction !== "Forward" && data.direction !== "Backward") {
          socket.send(
            JSON.stringify({
              type: "error",
              message: "Distance is only valid for Forward or Backward",
            }),
          );

          return;
        }
      }

      // ------------------------------------
      // DUPLICATE VOICE FILTER
      // ------------------------------------

      if (data.voice === true) {
        const voiceKey = `${data.direction}:${distanceMeters ?? "continuous"}`;

        const now = Date.now();

        if (voiceKey === lastVoiceKey && now - lastVoiceTime < 1500) {
          console.log("[VOICE] Duplicate command ignored");

          return;
        }

        lastVoiceKey = voiceKey;
        lastVoiceTime = now;
      }

      // ------------------------------------
      // UPDATE ROBOT STATE
      // ------------------------------------

      currentMovement = data.direction;

      currentDistanceMeters =
        currentMovement === "Stopped" ? null : distanceMeters;

      const source =
        data.source === "robot" || data.source === "pixel"
          ? data.source
          : "controller";

      console.log(
        `[COMMAND] ${currentMovement}`,
        currentDistanceMeters ? `${currentDistanceMeters} metres` : "",
        `[${source}]`,
      );

      // ------------------------------------
      // BROADCAST TO ALL CLIENTS
      // ------------------------------------

      broadcast({
        type: "robot_state",

        movement: currentMovement,

        distanceMeters: currentDistanceMeters,

        voice: data.voice === true,

        source,

        mode: "simulation",

        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      console.error("[ERROR]", error.message);
    }
  });

  // ========================================
  // CONNECTION CLOSE
  // ========================================

  socket.on("close", () => {
    console.log(`[WS] ${socket.role} disconnected`);

    if (socket.role === "robot") {
      robotConnected = false;

      currentMovement = "Stopped";

      currentDistanceMeters = null;

      broadcast({
        type: "robot_status",
        status: "robot_disconnected",
        detail: "ESP32 disconnected",
      });
    }
  });

  socket.on("error", (error) => {
    console.error("[WS ERROR]", error.message);
  });
});

// ==========================================
// START SERVER
// ==========================================

const PORT = process.env.PORT || 3001;

server.listen(PORT, "0.0.0.0", () => {
  console.log("--------------------------------");
  console.log("SPR-01 BACKEND STARTED");
  console.log(`HTTP: http://localhost:${PORT}`);
  console.log(`WEBSOCKET: ws://localhost:${PORT}`);
  console.log("tom VOICE: ENABLED");
  console.log("DUAL PHONE CONTROLLERS: ENABLED");
  console.log("DISTANCE COMMANDS: ENABLED");
  console.log("--------------------------------");
});
