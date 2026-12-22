"use strict";

const express = require("express");
const cors = require("cors");
const http = require("http");
const crypto = require("crypto");

const { WebSocketServer, WebSocket } = require("ws");

// ==================================================
// 1. CONFIGURATION
// ==================================================

const PORT = Number(process.env.PORT) || 3001;

const CONTROLLER_TOKEN = process.env.CONTROLLER_TOKEN || "";

const ROBOT_TOKEN = process.env.ROBOT_TOKEN || "";

// Allowed browser origins
const allowedOrigins = new Set([
  "https://spr01.vercel.app",
  "http://localhost:5173",
  "http://127.0.0.1:5173",

  ...(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
]);

// Tokens must be configured in Render
if (CONTROLLER_TOKEN.length < 32 || ROBOT_TOKEN.length < 32) {
  console.error("--------------------------------");
  console.error("AUTHENTICATION CONFIGURATION ERROR");
  console.error("CONTROLLER_TOKEN and ROBOT_TOKEN");
  console.error("must both be at least 32 characters.");
  console.error("--------------------------------");

  process.exit(1);
}

// ==================================================
// 2. EXPRESS APP
// ==================================================

const app = express();

app.disable("x-powered-by");

app.use(
  express.json({
    limit: "16kb",
  }),
);

app.use(
  cors({
    origin(origin, callback) {
      // Native ESP32 clients generally have no Origin.
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.has(origin)) {
        return callback(null, true);
      }

      return callback(null, false);
    },

    methods: ["GET", "POST"],
  }),
);

// ==================================================
// 3. ROBOT STATE
// ==================================================

let currentMovement = "Stopped";

let currentDistanceMeters = null;

let robotSocket = null;

let robotConnected = false;

const controllerSockets = new Set();

const allowedCommands = new Set([
  "Forward",
  "Backward",
  "Left",
  "Right",
  "Stopped",
]);

// ==================================================
// 4. DUPLICATE COMMAND PROTECTION
// ==================================================

const processedCommandIds = new Map();

let lastVoiceCommand = {
  key: "",
  time: 0,
};

// Remove expired command IDs periodically
function cleanupCommandIds() {
  const now = Date.now();

  for (const [id, timestamp] of processedCommandIds) {
    if (now - timestamp > 60000) {
      processedCommandIds.delete(id);
    }
  }
}

setInterval(cleanupCommandIds, 30000).unref();

// ==================================================
// 5. AUTHENTICATION
// ==================================================

function safeTokenCompare(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string") {
    return false;
  }

  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);

  if (receivedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(receivedBuffer, expectedBuffer);
}

// ==================================================
// 6. SAFE JSON SEND
// ==================================================

function sendJson(socket, data) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return false;
  }

  try {
    socket.send(JSON.stringify(data));

    return true;
  } catch (error) {
    console.error("[WS SEND ERROR]", error.message);

    return false;
  }
}

// ==================================================
// 7. SEND TO ROBOT
// ==================================================

function sendToRobot(data) {
  if (!robotSocket || robotSocket.readyState !== WebSocket.OPEN) {
    return false;
  }

  return sendJson(robotSocket, data);
}

// ==================================================
// 8. SEND TO CONTROLLERS
// ==================================================

function broadcastToControllers(data) {
  for (const socket of controllerSockets) {
    sendJson(socket, data);
  }
}

// ==================================================
// 9. ROBOT STATE BROADCAST
// ==================================================

function sendRobotState() {
  const state = {
    type: "server_ready",

    movement: currentMovement,

    distanceMeters: currentDistanceMeters,

    robotConnected,

    mode: "production",
  };

  broadcastToControllers(state);
}

// ==================================================
// 10. STOP ROBOT SAFELY
// ==================================================

function stopRobot(reason = "Safety stop") {
  currentMovement = "Stopped";

  currentDistanceMeters = null;

  sendToRobot({
    type: "robot_state",

    movement: "Stopped",

    distanceMeters: null,

    mode: "production",

    reason,

    updatedAt: new Date().toISOString(),
  });

  broadcastToControllers({
    type: "robot_state",

    movement: "Stopped",

    distanceMeters: null,

    mode: "production",

    reason,

    updatedAt: new Date().toISOString(),
  });

  console.log(`[SAFETY] Robot stopped: ${reason}`);
}

// ==================================================
// 11. HTTP ROUTES
// ==================================================

app.get("/", (req, res) => {
  res.json({
    project: "SPR-01",

    message: "Robot backend is running",

    mode: "production",

    robotConnected,

    controllerCount: controllerSockets.size,

    movement: currentMovement,

    distanceMeters: currentDistanceMeters,

    websocket: "enabled",
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    success: true,

    project: "SPR-01",

    robotConnected,

    controllerCount: controllerSockets.size,

    movement: currentMovement,

    distanceMeters: currentDistanceMeters,

    mode: "production",
  });
});

// ==================================================
// 12. HTTP SERVER
// ==================================================

const server = http.createServer(app);

// ==================================================
// 13. WEBSOCKET SERVER
// ==================================================

const wss = new WebSocketServer({
  server,

  maxPayload: 4096,

  // Only allow approved browser origins.
  // ESP32 connections can omit the Origin header
  // and must authenticate using ROBOT_TOKEN.

  verifyClient(info, done) {
    const origin = info.origin;

    if (!origin || allowedOrigins.has(origin)) {
      return done(true);
    }

    console.log("[SECURITY] Rejected origin:", origin);

    return done(false, 403, "Origin not allowed");
  },
});

// ==================================================
// 14. CLIENT AUTHENTICATION
// ==================================================

function authenticateClient(socket, data) {
  const role = data.role;

  if (role !== "robot" && role !== "controller") {
    return false;
  }

  const expectedToken = role === "robot" ? ROBOT_TOKEN : CONTROLLER_TOKEN;

  if (!safeTokenCompare(data.token, expectedToken)) {
    sendJson(socket, {
      type: "error",

      message: "Authentication failed",
    });

    setTimeout(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(1008, "Authentication failed");
      }
    }, 100);

    console.log(`[SECURITY] Failed ${role} authentication`);

    return false;
  }

  // Register role
  socket.role = role;

  socket.authenticated = true;

  clearTimeout(socket.authTimer);

  if (role === "robot") {
    // Source cannot be selected by the robot client.
    socket.source = "esp32";
  } else {
    const source = data.source;

    socket.source =
      source === "pixel" || source === "robot" ? source : "controller";
  }

  return true;
}

// ==================================================
// 15. REGISTER AUTHENTICATED CLIENT
// ==================================================

function registerClient(socket) {
  sendJson(socket, {
    type: "hello_ack",

    success: true,

    role: socket.role,

    source: socket.source,
  });

  if (socket.role === "robot") {
    // Keep only the latest authenticated robot session.
    if (
      robotSocket &&
      robotSocket !== socket &&
      robotSocket.readyState === WebSocket.OPEN
    ) {
      const oldSocket = robotSocket;

      robotSocket = socket;

      oldSocket.close(1000, "Robot session replaced");
    } else {
      robotSocket = socket;
    }

    robotConnected = true;

    console.log("[ROBOT] ESP32 authenticated and connected");

    // Start in a safe state.
    stopRobot("ESP32 connected - initial safety stop");

    broadcastToControllers({
      type: "robot_status",

      status: "robot_connected",

      detail: "SPR-01 ESP32 is connected.",

      updatedAt: new Date().toISOString(),
    });
  } else {
    controllerSockets.add(socket);

    console.log(`[CONTROLLER] ${socket.source} authenticated`);

    sendJson(socket, {
      type: "server_ready",

      movement: currentMovement,

      distanceMeters: currentDistanceMeters,

      robotConnected,

      mode: "production",
    });
  }
}

// ==================================================
// 16. ROBOT STATUS HANDLER
// ==================================================

function handleRobotStatus(socket, data) {
  if (socket.role !== "robot") {
    return;
  }

  const status =
    typeof data.status === "string" ? data.status.slice(0, 80) : "unknown";

  const detail =
    typeof data.detail === "string" ? data.detail.slice(0, 300) : "";

  let value = null;

  if (
    typeof data.value === "number" ||
    typeof data.value === "string" ||
    typeof data.value === "boolean"
  ) {
    value = data.value;
  }

  console.log("[ROBOT STATUS]", status, detail);

  broadcastToControllers({
    type: "robot_status",

    status,

    detail,

    value,

    updatedAt: new Date().toISOString(),
  });
}

// ==================================================
// 17. COMMAND VALIDATION
// ==================================================

function validateCommand(data) {
  if (!allowedCommands.has(data.direction)) {
    return {
      valid: false,
      message: "Invalid movement command",
    };
  }

  if (data.voice !== undefined && typeof data.voice !== "boolean") {
    return {
      valid: false,
      message: "Invalid voice command format",
    };
  }

  // The browser's Tommy parser must have recognized
  // the wake-word before sending a voice movement.
  if (data.voice === true && data.wakeWordVerified !== true) {
    return {
      valid: false,
      message: "Tommy wake word required",
    };
  }

  let distanceMeters = null;

  if (data.distanceMeters !== undefined && data.distanceMeters !== null) {
    distanceMeters = Number(data.distanceMeters);

    if (
      !Number.isFinite(distanceMeters) ||
      distanceMeters <= 0 ||
      distanceMeters > 20
    ) {
      return {
        valid: false,
        message: "Distance must be between 0 and 20 metres",
      };
    }

    if (data.direction !== "Forward" && data.direction !== "Backward") {
      return {
        valid: false,
        message: "Distance is only valid for Forward or Backward",
      };
    }
  }

  if (data.direction === "Stopped") {
    distanceMeters = null;
  }

  return {
    valid: true,

    direction: data.direction,

    distanceMeters,

    voice: data.voice === true,
  };
}

// ==================================================
// 18. DUPLICATE COMMAND FILTER
// ==================================================

function isDuplicateVoiceCommand(command) {
  const key = `${command.direction}:${command.distanceMeters ?? "continuous"}`;

  const now = Date.now();

  if (key === lastVoiceCommand.key && now - lastVoiceCommand.time < 1500) {
    return true;
  }

  lastVoiceCommand = {
    key,

    time: now,
  };

  return false;
}

// ==================================================
// 19. HANDLE CONTROLLER COMMAND
// ==================================================

function handleControllerCommand(socket, data) {
  if (socket.role !== "controller") {
    sendJson(socket, {
      type: "error",

      message: "Controller authentication required",
    });

    return;
  }

  const validation = validateCommand(data);

  if (!validation.valid) {
    sendJson(socket, {
      type: "error",

      message: validation.message,
    });

    return;
  }

  const command = validation;

  // Command ID replay protection
  if (typeof data.commandId === "string" && data.commandId.length > 0) {
    if (processedCommandIds.has(data.commandId)) {
      console.log("[COMMAND] Duplicate command ID ignored");

      return;
    }

    processedCommandIds.set(data.commandId, Date.now());
  }

  // Only voice commands use time-based duplicate filtering.
  if (command.voice) {
    if (isDuplicateVoiceCommand(command)) {
      console.log("[VOICE] Duplicate voice command ignored");

      return;
    }
  }

  // Do not update state if robot is offline.
  if (!robotSocket || robotSocket.readyState !== WebSocket.OPEN) {
    sendJson(socket, {
      type: "error",

      message: "SPR-01 robot is currently disconnected",
    });

    return;
  }

  // Reset duplicate voice state for STOP.
  if (command.direction === "Stopped") {
    lastVoiceCommand = {
      key: "",
      time: 0,
    };
  }

  currentMovement = command.direction;

  currentDistanceMeters = command.distanceMeters;

  const state = {
    type: "robot_state",

    movement: currentMovement,

    distanceMeters: currentDistanceMeters,

    voice: command.voice,

    source: socket.source,

    mode: "production",

    commandId:
      typeof data.commandId === "string" ? data.commandId.slice(0, 100) : null,

    updatedAt: new Date().toISOString(),
  };

  // Send command to physical robot.
  const sent = sendToRobot(state);

  if (!sent) {
    currentMovement = "Stopped";

    currentDistanceMeters = null;

    sendJson(socket, {
      type: "error",

      message: "Could not send command to ESP32",
    });

    return;
  }

  // Update all controller dashboards.
  broadcastToControllers(state);

  console.log(
    `[COMMAND] ${command.direction}`,
    command.distanceMeters ? `${command.distanceMeters} metres` : "",
    `[${socket.source}]`,
    command.voice ? "[VOICE]" : "[MANUAL]",
  );
}

// ==================================================
// 20. WEBSOCKET CONNECTION
// ==================================================

wss.on("connection", (socket, request) => {
  socket.role = "unknown";

  socket.source = "unknown";

  socket.authenticated = false;

  socket.isAlive = true;

  console.log("[WS] New connection:", request.socket.remoteAddress);

  // Authentication must happen quickly.
  socket.authTimer = setTimeout(() => {
    if (!socket.authenticated) {
      console.log("[SECURITY] Unauthenticated socket closed");

      socket.close(1008, "Authentication timeout");
    }
  }, 10000);

  // ----------------------------------------------
  // MESSAGE HANDLER
  // ----------------------------------------------

  socket.on("message", (rawMessage, isBinary) => {
    try {
      if (isBinary) {
        socket.close(1003, "Text messages only");

        return;
      }

      const data = JSON.parse(rawMessage.toString());

      // ------------------------------------------
      // FIRST MESSAGE MUST BE CLIENT HELLO
      // ------------------------------------------

      if (!socket.authenticated) {
        if (data.type !== "client_hello") {
          socket.close(1008, "Authentication required");

          return;
        }

        if (!authenticateClient(socket, data)) {
          return;
        }

        registerClient(socket);

        return;
      }

      // ------------------------------------------
      // ROBOT MESSAGES
      // ------------------------------------------

      if (socket.role === "robot") {
        if (data.type === "robot_status") {
          handleRobotStatus(socket, data);
        }

        return;
      }

      // ------------------------------------------
      // CONTROLLER MESSAGES
      // ------------------------------------------

      if (socket.role === "controller") {
        if (data.type === "command") {
          handleControllerCommand(socket, data);
        }

        return;
      }
    } catch (error) {
      console.error("[MESSAGE ERROR]", error.message);

      sendJson(socket, {
        type: "error",

        message: "Invalid message format",
      });
    }
  });

  // ----------------------------------------------
  // PONG
  // ----------------------------------------------

  socket.on("pong", () => {
    socket.isAlive = true;
  });

  // ----------------------------------------------
  // CONNECTION CLOSE
  // ----------------------------------------------

  socket.on("close", () => {
    clearTimeout(socket.authTimer);

    console.log(`[WS] ${socket.role} disconnected`);

    // Robot disconnected
    if (socket.role === "robot" && robotSocket === socket) {
      robotSocket = null;

      robotConnected = false;

      currentMovement = "Stopped";

      currentDistanceMeters = null;

      broadcastToControllers({
        type: "robot_status",

        status: "robot_disconnected",

        detail: "ESP32 has disconnected from Render.",

        updatedAt: new Date().toISOString(),
      });

      broadcastToControllers({
        type: "robot_state",

        movement: "Stopped",

        distanceMeters: null,

        mode: "production",
      });
    }

    // Controller disconnected
    if (socket.role === "controller") {
      controllerSockets.delete(socket);

      // If nobody is controlling the robot,
      // make it stop for safety.
      if (controllerSockets.size === 0 && robotConnected) {
        stopRobot("All controller devices disconnected");
      }
    }
  });

  // ----------------------------------------------
  // CONNECTION ERROR
  // ----------------------------------------------

  socket.on("error", (error) => {
    console.error("[WS ERROR]", error.message);
  });
});

// ==================================================
// 21. HEARTBEAT FOR RENDER WEBSOCKETS
// ==================================================

const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((socket) => {
    if (socket.isAlive === false) {
      console.log("[WS] Dead connection terminated");

      socket.terminate();

      return;
    }

    socket.isAlive = false;

    socket.ping();
  });
}, 25000);

heartbeatTimer.unref();

// ==================================================
// 22. GRACEFUL SHUTDOWN
// ==================================================

function shutdown(signal) {
  console.log(`[SERVER] ${signal} received`);

  stopRobot("Backend shutting down");

  clearInterval(heartbeatTimer);

  wss.clients.forEach((socket) => {
    socket.close(1001, "Server shutting down");
  });

  server.close(() => {
    console.log("[SERVER] Shutdown complete");

    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});

process.on("SIGINT", () => {
  shutdown("SIGINT");
});

// ==================================================
// 23. START SERVER
// ==================================================

server.listen(PORT, "0.0.0.0", () => {
  console.log("--------------------------------");
  console.log("SPR-01 BACKEND STARTED");
  console.log("--------------------------------");

  console.log(`HTTP: https://spr-01-backend.onrender.com/`);

  console.log(`WEBSOCKET: wss://spr-01-backend.onrender.com/`);

  console.log("TOMMY VOICE: ENABLED");

  console.log("CONTROLLER AUTH: ENABLED");

  console.log("ROBOT AUTH: ENABLED");

  console.log("DUAL PHONE: ENABLED");

  console.log("DISTANCE COMMANDS: ENABLED");

  console.log("WEBSOCKET HEARTBEAT: ENABLED");

  console.log("--------------------------------");
});
