/**
 * chess-activity/server/index.js
 * Backend Express + Socket.io pour la Discord Activity d'échecs.
 * Gère les parties en temps réel, l'état du plateau et l'intégration Elo.
 */
import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import cors from "cors";
import { Chess } from "chess.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── Config ────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
// Chemin vers chess_stats.json du bot Python (relatif au dossier parent)
const STATS_PATH =
  process.env.STATS_PATH ||
  path.join(__dirname, "..", "..", "chess_stats.json");

// ─── Express app ───────────────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json());

// Servir les fichiers buildés du frontend (en production)
const distDir = path.join(__dirname, "..", "dist");
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
}

// ─── Stockage des parties en mémoire ───────────────────────────────────────
// Map<roomId, GameState>
const rooms = new Map();

function createRoom(roomId, whiteId, whiteName, blackId, blackName) {
  const game = new Chess();
  rooms.set(roomId, {
    id: roomId,
    chess: game,
    white: { id: whiteId, name: whiteName },
    black: { id: blackId, name: blackName },
    moves: [],
    startedAt: Date.now(),
    result: null, // null | "white" | "black" | "draw"
  });
  return rooms.get(roomId);
}

function getRoomState(room) {
  return {
    id: room.id,
    fen: room.chess.fen(),
    turn: room.chess.turn(), // "w" | "b"
    white: room.white,
    black: room.black,
    moves: room.moves,
    inCheck: room.chess.inCheck(),
    isGameOver: room.chess.isGameOver(),
    result: room.result,
    legalMoves: room.chess.moves({ verbose: true }),
  };
}

// ─── Lecture des stats Elo depuis le bot Python ────────────────────────────
function readStats() {
  try {
    if (fs.existsSync(STATS_PATH)) {
      return JSON.parse(fs.readFileSync(STATS_PATH, "utf8"));
    }
  } catch {
    /* ignore */
  }
  return {};
}

function writeStats(data) {
  try {
    fs.writeFileSync(STATS_PATH, JSON.stringify(data, null, 2), "utf8");
  } catch {
    /* ignore */
  }
}

function getElo(userId) {
  const stats = readStats();
  return stats[userId]?.elo ?? 1200;
}

function calcEloChange(eloA, eloB, scoreA) {
  const K = 32;
  const expected = 1 / (1 + Math.pow(10, (eloB - eloA) / 400));
  return Math.round(K * (scoreA - expected));
}

function applyEloResult(whiteId, blackId, result) {
  const stats = readStats();
  const defaults = { wins: 0, losses: 0, draws: 0, elo: 1200, best_elo: 1200, streak: 0, last_delta: 0 };

  const w = { ...defaults, ...(stats[whiteId] || {}) };
  const b = { ...defaults, ...(stats[blackId] || {}) };

  let scoreW, scoreB;
  if (result === "white") { scoreW = 1; scoreB = 0; }
  else if (result === "black") { scoreW = 0; scoreB = 1; }
  else { scoreW = 0.5; scoreB = 0.5; }

  const deltaW = calcEloChange(w.elo, b.elo, scoreW);
  const deltaB = calcEloChange(b.elo, w.elo, scoreB);

  w.elo = Math.max(100, w.elo + deltaW);
  b.elo = Math.max(100, b.elo + deltaB);
  w.best_elo = Math.max(w.best_elo, w.elo);
  b.best_elo = Math.max(b.best_elo, b.elo);
  w.last_delta = deltaW;
  b.last_delta = deltaB;

  if (result === "white") { w.wins++; b.losses++; w.streak = (w.streak > 0 ? w.streak : 0) + 1; b.streak = 0; }
  else if (result === "black") { b.wins++; w.losses++; b.streak = (b.streak > 0 ? b.streak : 0) + 1; w.streak = 0; }
  else { w.draws++; b.draws++; w.streak = 0; b.streak = 0; }

  stats[whiteId] = w;
  stats[blackId] = b;
  writeStats(stats);

  return { deltaW, deltaB, newEloW: w.elo, newEloB: b.elo };
}

// ─── API REST ───────────────────────────────────────────────────────────────

// Échange du code OAuth2 contre un access token (requis par Discord SDK)
app.post("/api/token", async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: "code requis" });

  try {
    const response = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.VITE_DISCORD_CLIENT_ID || process.env.DISCORD_CLIENT_ID,
        client_secret: process.env.DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
      }),
    });
    const data = await response.json();
    if (data.error) return res.status(400).json(data);
    return res.json({ access_token: data.access_token });
  } catch (err) {
    return res.status(500).json({ error: "Échange de token échoué: " + err.message });
  }
});

// Le bot Python appelle cet endpoint pour créer une partie et obtenir l'URL d'invitation
app.post("/api/rooms", (req, res) => {
  const { roomId, whiteId, whiteName, blackId, blackName } = req.body;
  if (!roomId || !whiteId || !blackId) {
    return res.status(400).json({ error: "roomId, whiteId, blackId requis" });
  }
  if (rooms.has(roomId)) {
    return res.json({ roomId, status: "existing" });
  }
  createRoom(roomId, whiteId, whiteName || whiteId, blackId, blackName || blackId);
  return res.json({ roomId, status: "created" });
});

// Récupérer l'état d'une partie
app.get("/api/rooms/:roomId", (req, res) => {
  const room = rooms.get(req.params.roomId);
  if (!room) return res.status(404).json({ error: "Partie introuvable" });
  return res.json(getRoomState(room));
});

// Récupérer les stats Elo d'un joueur
app.get("/api/stats/:userId", (req, res) => {
  const stats = readStats();
  const userStats = stats[req.params.userId] || { elo: 1200, wins: 0, losses: 0, draws: 0 };
  return res.json(userStats);
});

// ─── Socket.io ──────────────────────────────────────────────────────────────
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: "*" },
});

io.on("connection", (socket) => {
  console.log(`[WS] Connecté: ${socket.id}`);

  // Le client rejoint une room
  socket.on("join_room", ({ roomId, userId, color }) => {
    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.userId = userId;
    socket.data.color = color; // "white" | "black" | "spectator"

    const room = rooms.get(roomId);
    if (room) {
      socket.emit("game_state", getRoomState(room));
    } else {
      socket.emit("error", { message: "Partie introuvable" });
    }
    console.log(`[WS] ${userId} a rejoint room ${roomId} en tant que ${color}`);
  });

  // Un joueur fait un coup
  socket.on("make_move", ({ roomId, userId, from, to, promotion }) => {
    const room = rooms.get(roomId);
    if (!room) return socket.emit("error", { message: "Partie introuvable" });
    if (room.result) return socket.emit("error", { message: "La partie est terminée" });

    // Vérifier que c'est bien le tour de ce joueur
    const turn = room.chess.turn();
    const isWhite = room.white.id === userId;
    const isBlack = room.black.id === userId;
    if ((turn === "w" && !isWhite) || (turn === "b" && !isBlack)) {
      return socket.emit("error", { message: "Ce n'est pas votre tour" });
    }

    // Tenter le coup
    let move;
    try {
      move = room.chess.move({ from, to, promotion: promotion || "q" });
    } catch {
      return socket.emit("error", { message: "Coup illégal" });
    }
    if (!move) return socket.emit("error", { message: "Coup illégal" });

    room.moves.push(move.san);

    // Vérifier fin de partie
    if (room.chess.isGameOver()) {
      if (room.chess.isCheckmate()) {
        room.result = turn === "w" ? "white" : "black";
      } else {
        room.result = "draw";
      }

      // Mettre à jour l'Elo
      if (room.white.id !== "AI" && room.black.id !== "AI") {
        const eloResult = applyEloResult(room.white.id, room.black.id, room.result);
        room.eloResult = eloResult;
      }
    }

    // Diffuser le nouvel état à tous dans la room
    io.to(roomId).emit("game_state", getRoomState(room));

    if (room.result) {
      io.to(roomId).emit("game_over", {
        result: room.result,
        eloResult: room.eloResult || null,
        white: room.white,
        black: room.black,
      });
    }
  });

  // Offre de nulle
  socket.on("offer_draw", ({ roomId, userId }) => {
    socket.to(roomId).emit("draw_offered", { by: userId });
  });

  socket.on("accept_draw", ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room || room.result) return;
    room.result = "draw";
    if (room.white.id !== "AI" && room.black.id !== "AI") {
      const eloResult = applyEloResult(room.white.id, room.black.id, "draw");
      room.eloResult = eloResult;
    }
    io.to(roomId).emit("game_state", getRoomState(room));
    io.to(roomId).emit("game_over", {
      result: "draw",
      eloResult: room.eloResult || null,
      white: room.white,
      black: room.black,
    });
  });

  // Abandon
  socket.on("resign", ({ roomId, userId }) => {
    const room = rooms.get(roomId);
    if (!room || room.result) return;
    const isWhite = room.white.id === userId;
    room.result = isWhite ? "black" : "white";
    if (room.white.id !== "AI" && room.black.id !== "AI") {
      const eloResult = applyEloResult(room.white.id, room.black.id, room.result);
      room.eloResult = eloResult;
    }
    io.to(roomId).emit("game_state", getRoomState(room));
    io.to(roomId).emit("game_over", {
      result: room.result,
      eloResult: room.eloResult || null,
      white: room.white,
      black: room.black,
      resigned: userId,
    });
  });

  socket.on("disconnect", () => {
    console.log(`[WS] Déconnecté: ${socket.id}`);
  });
});

// ─── Démarrage ──────────────────────────────────────────────────────────────
httpServer.listen(PORT, () => {
  console.log(`♟  Chess Activity server démarré sur le port ${PORT}`);
  console.log(`   Stats Elo path: ${STATS_PATH}`);
});
