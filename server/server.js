// server/server.js
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");

const app = express();
app.use(cors());
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: "*" },
});

const PORT = process.env.PORT || 4000;

// In-memory room store
// rooms[roomId] = { shapes: [], view: { pan, scale }, lastActive, cleanupTimer }
const rooms = {};

function ensureRoom(id) {
  if (!rooms[id]) {
    rooms[id] = { shapes: [], view: { pan: { x: 0, y: 0 }, scale: 1 }, lastActive: Date.now(), cleanupTimer: null };
  }
  rooms[id].lastActive = Date.now();
  return rooms[id];
}

function scheduleCleanup(id) {
  const r = rooms[id];
  if (!r) return;
  if (r.cleanupTimer) clearTimeout(r.cleanupTimer);
  r.cleanupTimer = setTimeout(() => {
    const clients = io.sockets.adapter.rooms.get(id);
    if (!clients || clients.size === 0) {
      delete rooms[id];
      console.log("Cleaned up room", id);
    }
  }, 1000 * 60 * 60); // 60 minutes
}

io.on("connection", (socket) => {
  console.log("socket connected", socket.id);

  socket.on("join_room", ({ roomId }) => {
    if (!roomId) return;
    socket.join(roomId);
    ensureRoom(roomId);
    scheduleCleanup(roomId);
    const room = rooms[roomId];
    // send init state
    socket.emit("room_init", { shapes: room.shapes, view: room.view });
    socket.to(roomId).emit("peer_joined", { id: socket.id });
    console.log(`socket ${socket.id} joined room ${roomId}`);
  });

  socket.on("add_shape", ({ roomId, shape, _src }) => {
    if (!roomId || !shape) return;
    ensureRoom(roomId);
    const r = rooms[roomId];
    // Keep a shallow copy; images may include dataUrl on client
    r.shapes.push(shape);
    r.lastActive = Date.now();
    socket.to(roomId).emit("shape_added", { ...shape, _src: socket.id });
  });

  socket.on("update_shape", ({ roomId, shape, _src }) => {
    if (!roomId || !shape) return;
    ensureRoom(roomId);
    const r = rooms[roomId];
    const idx = r.shapes.findIndex((s) => s.id === shape.id);
    if (idx >= 0) r.shapes[idx] = { ...r.shapes[idx], ...shape };
    socket.to(roomId).emit("shape_updated", { ...shape, _src: socket.id });
  });

  socket.on("delete_shape", ({ roomId, id, _src }) => {
    if (!roomId || !id) return;
    ensureRoom(roomId);
    rooms[roomId].shapes = rooms[roomId].shapes.filter((s) => s.id !== id);
    socket.to(roomId).emit("shape_deleted", { id, _src: socket.id });
  });

  socket.on("path_chunk", ({ roomId, id, points, stroke, strokeWidth, _src }) => {
    if (!roomId || !id || !points) return;
    ensureRoom(roomId);
    const r = rooms[roomId];
    let p = r.shapes.find((s) => s.id === id);
    if (!p) {
      p = { id, type: "path", points: [...points], stroke, strokeWidth };
      r.shapes.push(p);
    } else {
      p.points.push(...points);
    }
    socket.to(roomId).emit("path_chunk", { id, points, stroke, strokeWidth, _src: socket.id });
  });

  socket.on("request_room_state", ({ roomId }) => {
    if (!roomId) return;
    const r = rooms[roomId];
    if (r) socket.emit("room_init", { shapes: r.shapes, view: r.view });
  });

  socket.on("update_view", ({ roomId, view, _src }) => {
    if (!roomId || !view) return;
    ensureRoom(roomId);
    rooms[roomId].view = view;
    socket.to(roomId).emit("update_view", { view, _src: socket.id });
  });

  socket.on("disconnecting", () => {
    for (const roomId of socket.rooms) {
      if (roomId === socket.id) continue;
      scheduleCleanup(roomId);
    }
  });

  socket.on("disconnect", () => {
    console.log("socket disconnected", socket.id);
  });
});

app.get("/", (req, res) => res.send("Realtime canvas signaling server running"));

server.listen(PORT, () => console.log("Server listening on", PORT));
