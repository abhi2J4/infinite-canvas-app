// src/components/InfiniteCanvas.jsx
import React, { useRef, useEffect, useState, useCallback } from "react";
import { io } from "socket.io-client";

/**
 * InfiniteCanvas.jsx
 * - Vite-friendly (uses import.meta.env.VITE_SIGNALING_URL)
 * - Tools: select, pen, rect, ellipse, image upload
 * - Realtime sync via socket.io
 * - Per-user Undo/Redo (local stacks)
 *
 * Notes:
 *  - Make sure you `npm install socket.io-client`
 *  - Add .env: VITE_SIGNALING_URL=http://localhost:4000  (or your server)
 */

const SERVER_URL = import.meta.env.VITE_SIGNALING_URL || "http://localhost:4000";

export default function InfiniteCanvas() {
  // ---------- Refs & view state ----------
  const canvasRef = useRef(null);
  const containerRef = useRef(null);

  const [pan, setPan] = useState({ x: 0, y: 0 });
  const panRef = useRef(pan);
  panRef.current = pan;

  const [scale, setScale] = useState(1);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  // ---------- Interaction state ----------
  const draggingRef = useRef(false);
  const lastPointerRef = useRef({ x: 0, y: 0 });
  const spaceDownRef = useRef(false);

  // ---------- Tools ----------
  const [tool, setTool] = useState("select"); // select | pen | rect | ellipse | image
  const fileInputRef = useRef(null);

  // ---------- Shapes (shared model) ----------
  // shape types:
  // { id, type: 'path'|'rect'|'ellipse'|'image', ... }
  const [shapes, setShapes] = useState([]);
  const shapesRef = useRef(shapes);
  shapesRef.current = shapes;

  const [selectedId, setSelectedId] = useState(null);
  const tempRef = useRef(null); // temp drawing (in-progress)

  // ---------- Networking ----------
  const socketRef = useRef(null);
  const clientIdRef = useRef(null);
  const roomIdRef = useRef(null);

  // ---------- Undo/Redo (per-user local stacks) ----------
  const localUserId = useRef(
    // fallback if crypto.randomUUID unavailable
    (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `u_${Date.now()}_${Math.floor(Math.random()*1000)}`)
  ).current;
  const undoStack = useRef([]); // array of actions by this user
  const redoStack = useRef([]);

  // Action shape:
  // { type: 'create'|'update'|'delete', id, prevState, newState, userId: localUserId }

  function pushAction(action) {
    // Only push local actions (we'll call this when user performs a local change)
    undoStack.current.push({ ...action, userId: localUserId });
    redoStack.current = [];
  }

  function addShapeLocal(shape) {
    setShapes((s) => {
      // avoid duplicates
      if (s.find((x) => x.id === shape.id)) return s;
      return [...s, shape];
    });
  }
  function updateShapeLocal(shape) {
    setShapes((s) => s.map((x) => (x.id === shape.id ? { ...x, ...shape } : x)));
  }
  function deleteShapeLocal(id) {
    setShapes((s) => s.filter((x) => x.id !== id));
    if (selectedId === id) setSelectedId(null);
  }

  // Undo / Redo operations (local)
  function undo() {
    const action = undoStack.current.pop();
    if (!action) return;
    redoStack.current.push(action);

    if (action.type === "create") {
      // undo create => delete shape
      deleteShapeLocal(action.id);
      socketRef.current?.emit("delete_shape", { roomId: roomIdRef.current, id: action.id, _src: clientIdRef.current });
    } else if (action.type === "update") {
      updateShapeLocal(action.prevState);
      socketRef.current?.emit("update_shape", { roomId: roomIdRef.current, shape: action.prevState, _src: clientIdRef.current });
    } else if (action.type === "delete") {
      addShapeLocal(action.prevState);
      // for images: prevState may contain dataUrl
      socketRef.current?.emit("add_shape", { roomId: roomIdRef.current, shape: action.prevState, _src: clientIdRef.current });
    }
  }

  function redo() {
    const action = redoStack.current.pop();
    if (!action) return;
    undoStack.current.push(action);

    if (action.type === "create") {
      addShapeLocal(action.newState);
      socketRef.current?.emit("add_shape", { roomId: roomIdRef.current, shape: action.newState, _src: clientIdRef.current });
    } else if (action.type === "update") {
      updateShapeLocal(action.newState);
      socketRef.current?.emit("update_shape", { roomId: roomIdRef.current, shape: action.newState, _src: clientIdRef.current });
    } else if (action.type === "delete") {
      deleteShapeLocal(action.id);
      socketRef.current?.emit("delete_shape", { roomId: roomIdRef.current, id: action.id, _src: clientIdRef.current });
    }
  }

  // ---------- Utility coordinate conversions ----------
  const clientToWorld = useCallback((clientX, clientY) => {
    const rect = canvasRef.current.getBoundingClientRect();
    const cx = clientX - rect.left;
    const cy = clientY - rect.top;
    return {
      x: (cx - panRef.current.x) / scaleRef.current,
      y: (cy - panRef.current.y) / scaleRef.current,
    };
  }, []);

  const worldToScreen = useCallback((wx, wy) => {
    const x = wx * scaleRef.current + panRef.current.x;
    const y = wy * scaleRef.current + panRef.current.y;
    return { x, y };
  }, []);

  // ---------- Drawing ----------
  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const { width, height } = canvas;
    ctx.clearRect(0, 0, width, height);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.setTransform(scaleRef.current, 0, 0, scaleRef.current, panRef.current.x, panRef.current.y);

    // grid
    const grid = 100;
    const minor = grid / 5;
    const inv = 1 / scaleRef.current;
    const left = -panRef.current.x * inv;
    const top = -panRef.current.y * inv;
    const right = (width - panRef.current.x) * inv;
    const bottom = (height - panRef.current.y) * inv;

    ctx.beginPath();
    ctx.lineWidth = 1 * inv;
    ctx.strokeStyle = "rgba(0,0,0,0.06)";
    for (let x = Math.floor(left / minor) * minor; x < right; x += minor) {
      ctx.moveTo(x, top); ctx.lineTo(x, bottom);
    }
    for (let y = Math.floor(top / minor) * minor; y < bottom; y += minor) {
      ctx.moveTo(left, y); ctx.lineTo(right, y);
    }
    ctx.stroke();

    ctx.beginPath();
    ctx.lineWidth = 1.5 * inv;
    ctx.strokeStyle = "rgba(0,0,0,0.12)";
    for (let x = Math.floor(left / grid) * grid; x < right; x += grid) {
      ctx.moveTo(x, top); ctx.lineTo(x, bottom);
    }
    for (let y = Math.floor(top / grid) * grid; y < bottom; y += grid) {
      ctx.moveTo(left, y); ctx.lineTo(right, y);
    }
    ctx.stroke();

    // draw shapes
    const drawShape = (s) => {
      ctx.save();
      if (s.type === "path") {
        ctx.beginPath();
        ctx.lineWidth = s.strokeWidth || 3;
        ctx.strokeStyle = s.stroke || "#111827";
        const pts = s.points || [];
        if (pts.length > 0) {
          ctx.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        }
        ctx.stroke();
      } else if (s.type === "rect") {
        ctx.beginPath();
        ctx.lineWidth = s.strokeWidth || 2;
        if (s.fill) { ctx.fillStyle = s.fill; ctx.fillRect(s.x, s.y, s.w, s.h); }
        if (s.stroke) { ctx.strokeStyle = s.stroke; ctx.strokeRect(s.x, s.y, s.w, s.h); }
      } else if (s.type === "ellipse") {
        ctx.beginPath();
        ctx.lineWidth = s.strokeWidth || 2;
        const cx = s.x + s.w / 2; const cy = s.y + s.h / 2;
        ctx.ellipse(cx, cy, Math.abs(s.w / 2), Math.abs(s.h / 2), 0, 0, Math.PI * 2);
        if (s.fill) ctx.fillStyle = s.fill, ctx.fill();
        if (s.stroke) ctx.strokeStyle = s.stroke, ctx.stroke();
      } else if (s.type === "image" && s.img) {
        try { ctx.drawImage(s.img, s.x, s.y, s.w, s.h); } catch (err) {}
      }
      ctx.restore();
    };

    for (let s of shapesRef.current) drawShape(s);

    // draw temp
    if (tempRef.current) {
      const t = tempRef.current;
      ctx.save();
      ctx.setLineDash([6 * inv, 6 * inv]);
      ctx.lineWidth = 2 * inv;
      ctx.strokeStyle = "rgba(30,144,255,0.9)";
      if (t.type === "rect") ctx.strokeRect(t.x, t.y, t.w, t.h);
      else if (t.type === "ellipse") { ctx.beginPath(); ctx.ellipse(t.x + t.w / 2, t.y + t.h / 2, Math.abs(t.w / 2), Math.abs(t.h / 2), 0, 0, Math.PI * 2); ctx.stroke(); }
      else if (t.type === "path") { ctx.beginPath(); const pts = t.points || []; if (pts.length) { ctx.moveTo(pts[0].x, pts[0].y); for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y); } ctx.stroke(); }
      ctx.restore();
    }

    // selection
    if (selectedId) {
      const s = shapesRef.current.find((x) => x.id === selectedId);
      if (s && (s.type === "rect" || s.type === "image" || s.type === "ellipse")) {
        ctx.save();
        ctx.lineWidth = 1 * inv;
        ctx.strokeStyle = "rgba(59,130,246,0.9)";
        ctx.setLineDash([4 * inv, 4 * inv]);
        ctx.strokeRect(s.x - 6 * inv, s.y - 6 * inv, s.w + 12 * inv, s.h + 12 * inv);
        ctx.setLineDash([]);
        const handles = [[s.x, s.y], [s.x + s.w, s.y], [s.x + s.w, s.y + s.h], [s.x, s.y + s.h]];
        for (let h of handles) {
          ctx.beginPath(); ctx.fillStyle = "#fff"; ctx.strokeStyle = "#3b82f6"; ctx.lineWidth = 1 * inv;
          ctx.rect(h[0] - 6 * inv, h[1] - 6 * inv, 12 * inv, 12 * inv); ctx.fill(); ctx.stroke();
        }
        ctx.restore();
      }
    }

    ctx.restore();
  }, []);

  // animation loop
  useEffect(() => {
    let raf = null;
    const loop = () => { draw(); raf = requestAnimationFrame(loop); };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [draw]);

  // resize canvas (DPR aware)
  useEffect(() => {
    const canvas = canvasRef.current; const container = containerRef.current;
    if (!canvas || !container) return;
    const resize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(300, Math.floor(rect.width * dpr));
      canvas.height = Math.max(150, Math.floor(rect.height * dpr));
      canvas.style.width = `${Math.floor(rect.width)}px`;
      canvas.style.height = `${Math.floor(rect.height)}px`;
      const ctx = canvas.getContext("2d"); ctx.setTransform(1, 0, 0, 1, 0, 0);
      draw();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);
    window.addEventListener("orientationchange", resize);
    return () => { ro.disconnect(); window.removeEventListener("orientationchange", resize); };
  }, [draw]);

  // ---------- Socket.IO connection & handlers ----------
  useEffect(() => {
    const socket = io(SERVER_URL, { transports: ["websocket"], reconnection: true });
    socketRef.current = socket;

    socket.on("connect", () => {
      clientIdRef.current = socket.id;
      // If we already have a room from URL, join it:
      if (roomIdRef.current) socket.emit("join_room", { roomId: roomIdRef.current });
    });

    socket.on("room_init", (data) => {
      if (data.shapes) {
        // recreate images for shapes that have dataUrl
        const prepared = data.shapes.map((s) => {
          if (s.type === "image" && s.dataUrl) {
            const img = new Image();
            img.src = s.dataUrl;
            return { ...s, img };
          }
          return s;
        });
        setShapes(prepared);
      }
      if (data.view) {
        setPan(data.view.pan || { x: 0, y: 0 }); panRef.current = data.view.pan || { x: 0, y: 0 };
        setScale(data.view.scale || 1); scaleRef.current = data.view.scale || 1;
      }
    });

    socket.on("shape_added", (s) => {
      if (s._src === clientIdRef.current) return;
      if (s.type === "image" && s.dataUrl) {
        const img = new Image(); img.onload = () => addShapeLocal({ ...s, img }); img.src = s.dataUrl;
      } else addShapeLocal(s);
    });

    socket.on("shape_updated", (s) => {
      if (s._src === clientIdRef.current) return;
      updateShapeLocal(s);
    });

    socket.on("shape_deleted", ({ id, _src }) => {
      if (_src === clientIdRef.current) return;
      deleteShapeLocal(id);
    });

    socket.on("path_chunk", (payload) => {
      if (payload._src === clientIdRef.current) return;
      // append points to existing path or create
      setShapes((curr) => {
        const idx = curr.findIndex((x) => x.id === payload.id);
        if (idx >= 0) {
          const copy = [...curr];
          copy[idx] = { ...copy[idx], points: [...(copy[idx].points || []), ...payload.points] };
          return copy;
        } else {
          return [...curr, { id: payload.id, type: "path", points: payload.points, stroke: payload.stroke, strokeWidth: payload.strokeWidth }];
        }
      });
    });

    socket.on("update_view", ({ view }) => {
      if (!view) return;
      setPan(view.pan || { x: 0, y: 0 }); panRef.current = view.pan || { x: 0, y: 0 };
      setScale(view.scale || 1); scaleRef.current = view.scale || 1;
    });

    return () => { socket.disconnect(); socketRef.current = null; };
  }, []);

  // ---------- Pointer handlers (tools + panning + network emits) ----------
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const getHitShape = (worldPt) => {
      for (let i = shapesRef.current.length - 1; i >= 0; i--) {
        const s = shapesRef.current[i];
        if (s.type === "path") {
          const xs = (s.points || []).map((p) => p.x); const ys = (s.points || []).map((p) => p.y);
          if (!xs.length) continue;
          const minx = Math.min(...xs), maxx = Math.max(...xs);
          const miny = Math.min(...ys), maxy = Math.max(...ys);
          if (worldPt.x >= minx && worldPt.x <= maxx && worldPt.y >= miny && worldPt.y <= maxy) return s;
        } else if (s.type === "rect" || s.type === "image" || s.type === "ellipse") {
          if (worldPt.x >= s.x && worldPt.x <= s.x + s.w && worldPt.y >= s.y && worldPt.y <= s.y + s.h) return s;
        }
      }
      return null;
    };

    let activeResizeCorner = null;
    let moving = false;
    let moveOffset = { x: 0, y: 0 };
    let penEmitLast = 0;

    const makeId = (tag = "s") => `${clientIdRef.current ?? "c"}_${tag}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

    const onPointerDown = (e) => {
      const isMiddle = e.button === 1; const isRight = e.button === 2; const isLeft = e.button === 0;
      const wantPan = isMiddle || isRight || (isLeft && spaceDownRef.current);
      if (wantPan) {
        draggingRef.current = true;
        lastPointerRef.current = { x: e.clientX, y: e.clientY };
        if (e.pointerId) el.setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }

      const world = clientToWorld(e.clientX, e.clientY);

      if (tool === "pen") {
        const id = makeId("path");
        tempRef.current = { id, type: "path", points: [world], stroke: "#111827", strokeWidth: 3 };
        setSelectedId(id);
        // push action: create (we'll finalize create on pointer up)
        pushAction({ type: "create", id, prevState: null, newState: null });
        // emit initial chunk
        socketRef.current?.emit("path_chunk", { roomId: roomIdRef.current, id, points: [world], stroke: "#111827", strokeWidth: 3, _src: clientIdRef.current });
        penEmitLast = performance.now();
        return;
      }

      if (tool === "rect" || tool === "ellipse") {
        const id = makeId(tool);
        tempRef.current = { id, type: tool, x: world.x, y: world.y, w: 0, h: 0, stroke: "#111827", fill: "rgba(59,130,246,0.08)", strokeWidth: 2 };
        setSelectedId(id);
        // record create action
        pushAction({ type: "create", id, prevState: null, newState: null });
        return;
      }

      // selection/move
      const hit = getHitShape(world);
      if (hit) {
        setSelectedId(hit.id);
        moving = true;
        moveOffset = { x: world.x - hit.x, y: world.y - hit.y };
        if (hit.type !== "path") {
          const corners = [{ name: "nw", x: hit.x, y: hit.y }, { name: "ne", x: hit.x + hit.w, y: hit.y }, { name: "se", x: hit.x + hit.w, y: hit.y + hit.h }, { name: "sw", x: hit.x, y: hit.y + hit.h }];
          for (let c of corners) {
            const dx = Math.abs(world.x - c.x); const dy = Math.abs(world.y - c.y);
            const tol = 12 / scaleRef.current;
            if (dx <= tol && dy <= tol) { activeResizeCorner = c.name; moving = false; break; }
          }
        }
        // record update action: capture prev state now
        const prev = JSON.parse(JSON.stringify(hit));
        pushAction({ type: "update", id: hit.id, prevState: prev, newState: null });
      } else {
        setSelectedId(null);
      }
    };

    const onPointerMove = (e) => {
      if (draggingRef.current) {
        const dx = e.clientX - lastPointerRef.current.x; const dy = e.clientY - lastPointerRef.current.y;
        lastPointerRef.current = { x: e.clientX, y: e.clientY };
        setPan((p) => { const next = { x: p.x + dx, y: p.y + dy }; panRef.current = next; return next; });
        return;
      }

      const world = clientToWorld(e.clientX, e.clientY);

      if (tempRef.current && tempRef.current.type === "path") {
        tempRef.current.points.push(world);
        // throttle chunk emits
        const now = performance.now();
        if (now - penEmitLast > 50) {
          socketRef.current?.emit("path_chunk", { roomId: roomIdRef.current, id: tempRef.current.id, points: [world], stroke: tempRef.current.stroke, strokeWidth: tempRef.current.strokeWidth, _src: clientIdRef.current });
          penEmitLast = now;
        }
        return;
      }

      if (tempRef.current && (tempRef.current.type === "rect" || tempRef.current.type === "ellipse")) {
        const t = tempRef.current; t.w = world.x - t.x; t.h = world.y - t.y; return;
      }

      if (selectedId && (moving || activeResizeCorner)) {
        setShapes((curr) => {
          const next = curr.map((s) => {
            if (s.id !== selectedId) return s;
            const copy = { ...s };
            if (activeResizeCorner) {
              const minSize = 8 / scaleRef.current;
              if (activeResizeCorner === "nw") {
                const nx = world.x; const ny = world.y; const newW = copy.x + copy.w - nx; const newH = copy.y + copy.h - ny;
                if (newW > minSize) { copy.w = newW; copy.x = nx; } if (newH > minSize) { copy.h = newH; copy.y = ny; }
              } else if (activeResizeCorner === "ne") {
                const ny = world.y; const newW = world.x - copy.x; const newH = copy.y + copy.h - ny; if (newW > minSize) copy.w = newW; if (newH > minSize) { copy.h = newH; copy.y = ny; }
              } else if (activeResizeCorner === "se") {
                const newW = world.x - copy.x; const newH = world.y - copy.y; if (newW > minSize) copy.w = newW; if (newH > minSize) copy.h = newH;
              } else if (activeResizeCorner === "sw") {
                const nx = world.x; const newW = copy.x + copy.w - nx; const newH = world.y - copy.y; if (newW > minSize) { copy.w = newW; copy.x = nx; } if (newH > minSize) copy.h = newH;
              }
            } else if (moving) {
              copy.x = world.x - moveOffset.x; copy.y = world.y - moveOffset.y;
            }
            // optimistic immediate broadcast
            socketRef.current?.emit("update_shape", { roomId: roomIdRef.current, shape: copy, _src: clientIdRef.current });
            return copy;
          });
          shapesRef.current = next;
          return next;
        });
      }
    };

    const onPointerUp = (e) => {
      if (draggingRef.current) { draggingRef.current = false; try { if (e.pointerId) el.releasePointerCapture(e.pointerId); } catch (err) {} return; }

      if (tempRef.current) {
        const t = tempRef.current;
        if (t.type === "path") {
          // finalize path
          setShapes((c) => [...c, { ...t }]);
          // update last create action with newState
          const last = undoStack.current[undoStack.current.length - 1];
          if (last && last.id === t.id && last.type === "create") last.newState = { ...t };
          socketRef.current?.emit("add_shape", { roomId: roomIdRef.current, shape: t, _src: clientIdRef.current });
        } else if (t.type === "rect" || t.type === "ellipse") {
          // normalize negative dims
          const norm = { ...t };
          if (norm.w < 0) { norm.x += norm.w; norm.w = Math.abs(norm.w); }
          if (norm.h < 0) { norm.y += norm.h; norm.h = Math.abs(norm.h); }
          setShapes((c) => [...c, norm]);
          // update last create action
          const last = undoStack.current[undoStack.current.length - 1];
          if (last && last.id === norm.id && last.type === "create") last.newState = { ...norm };
          socketRef.current?.emit("add_shape", { roomId: roomIdRef.current, shape: norm, _src: clientIdRef.current });
        }
        tempRef.current = null;
        return;
      }

      // finish moving/resizing => push newState to last update action and emit final update
      // find last action for this id at top of stack (should be the update we pushed on pointerdown)
      const lastAction = undoStack.current[undoStack.current.length - 1];
      if (lastAction && lastAction.type === "update") {
        const currentShape = shapesRef.current.find((s) => s.id === lastAction.id);
        if (currentShape) {
          lastAction.newState = JSON.parse(JSON.stringify(currentShape));
          socketRef.current?.emit("update_shape", { roomId: roomIdRef.current, shape: currentShape, _src: clientIdRef.current });
        }
      }
      activeResizeCorner = null; moving = false;
    };

    el.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    const onContext = (e) => { if (draggingRef.current) e.preventDefault(); };
    el.addEventListener("contextmenu", onContext);

    return () => {
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("contextmenu", onContext);
    };
  }, [tool, selectedId]);

  // ---------- Keyboard shortcuts ----------
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.code === "Space") { spaceDownRef.current = true; e.preventDefault(); }
      // Undo/Redo: Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z
      const isUndo = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey;
      const isRedo = (e.ctrlKey || e.metaKey) && ((e.key.toLowerCase() === "z" && e.shiftKey) || e.key.toLowerCase() === "y");
      if (isUndo) { e.preventDefault(); undo(); }
      if (isRedo) { e.preventDefault(); redo(); }
      if (e.key === "p") setTool("pen");
      if (e.key === "r") setTool("rect");
      if (e.key === "e") setTool("ellipse");
      if (e.key === "v") setTool("select");
      if ((e.key === "Delete" || e.key === "Backspace") && selectedId) {
        const victim = shapesRef.current.find((s) => s.id === selectedId);
        if (victim) {
          pushAction({ type: "delete", id: victim.id, prevState: JSON.parse(JSON.stringify(victim)), newState: null });
          deleteShapeLocal(victim.id);
          socketRef.current?.emit("delete_shape", { roomId: roomIdRef.current, id: victim.id, _src: clientIdRef.current });
        }
      }
    };
    const onKeyUp = (e) => { if (e.code === "Space") spaceDownRef.current = false; };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => { window.removeEventListener("keydown", onKeyDown); window.removeEventListener("keyup", onKeyUp); };
  }, [selectedId]);

  // ---------- Wheel Zoom ----------
  useEffect(() => {
    const el = containerRef.current; if (!el) return;
    const onWheel = (e) => {
      const isZoomIntent = e.ctrlKey || e.metaKey || e.shiftKey || e.deltaMode === 0;
      if (!isZoomIntent) return;
      e.preventDefault();
      const rect = canvasRef.current.getBoundingClientRect();
      const mouse = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const zoomIntensity = 0.0015;
      const delta = -e.deltaY;
      const factor = Math.exp(delta * zoomIntensity);
      const worldBefore = { x: (mouse.x - panRef.current.x) / scaleRef.current, y: (mouse.y - panRef.current.y) / scaleRef.current };
      const newScale = Math.max(0.05, Math.min(8, scaleRef.current * factor));
      scaleRef.current = newScale; setScale(newScale);
      const newPanX = mouse.x - worldBefore.x * newScale; const newPanY = mouse.y - worldBefore.y * newScale;
      panRef.current = { x: newPanX, y: newPanY }; setPan(panRef.current);
      // optionally broadcast view to others
      socketRef.current?.emit("update_view", { roomId: roomIdRef.current, view: { pan: panRef.current, scale: scaleRef.current }, _src: clientIdRef.current });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // ---------- Image upload ----------
  const onFileChange = (e) => {
    const file = e.target.files && e.target.files[0]; if (!file) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const id = `${clientIdRef.current ?? "c"}_img_${Date.now()}`;
      const w = img.width; const h = img.height;
      // place near center of current view
      const worldCenter = { x: -panRef.current.x / scaleRef.current + 50, y: -panRef.current.y / scaleRef.current + 50 };
      const newShape = { id, type: "image", x: worldCenter.x, y: worldCenter.y, w: Math.min(400, w), h: Math.min(300, h), img, dataUrl: undefined };
      // to share, convert to dataURL (note: memory/cost for big images)
      const tmp = document.createElement("canvas"); tmp.width = img.width; tmp.height = img.height; tmp.getContext("2d").drawImage(img, 0, 0);
      try { newShape.dataUrl = tmp.toDataURL("image/png"); } catch (err) { newShape.dataUrl = undefined; }
      setShapes((s) => [...s, newShape]);
      setSelectedId(id);
      pushAction({ type: "create", id, prevState: null, newState: newShape });
      // emit add_shape; send dataUrl if available
      const shapeForSend = { ...newShape }; delete shapeForSend.img;
      socketRef.current?.emit("add_shape", { roomId: roomIdRef.current, shape: shapeForSend, _src: clientIdRef.current });
      URL.revokeObjectURL(url);
    };
    img.src = url;
    e.target.value = null;
  };

  // ---------- Share / Room helpers ----------
  useEffect(() => {
    // get room from query param ?room=<id>
    const url = new URL(window.location.href);
    const rid = url.searchParams.get("room");
    if (rid) roomIdRef.current = rid;
  }, []);

  const createAndShareRoom = async () => {
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    roomIdRef.current = id;
    socketRef.current?.emit("join_room", { roomId: id });
    const url = new URL(window.location.href);
    url.searchParams.set("room", id);
    try {
      await navigator.clipboard.writeText(url.toString());
      alert(`Room created and link copied:\n${url.toString()}`);
    } catch (err) {
      prompt("Room link:", url.toString());
    }
  };

  const requestSync = () => {
    socketRef.current?.emit("request_room_state", { roomId: roomIdRef.current });
  };

  // ---------- Cursor world display ----------
  const [cursorWorld, setCursorWorld] = useState(null);
  useEffect(() => {
    const el = containerRef.current; if (!el) return;
    const onMove = (e) => { const w = clientToWorld(e.clientX, e.clientY); setCursorWorld({ x: w.x.toFixed(1), y: w.y.toFixed(1) }); };
    el.addEventListener("pointermove", onMove); return () => el.removeEventListener("pointermove", onMove);
  }, [clientToWorld]);

  // ---------- Render ----------
  return (
    <div className="w-full h-full min-h-[500px] flex flex-col gap-2 p-3 bg-slate-50">
      <div className="flex items-center gap-2">
        <div className="flex gap-1 bg-white p-1 rounded shadow-sm">
          <button onClick={() => setTool("select")} className={`px-3 py-1 rounded ${tool === "select" ? "bg-sky-600 text-white" : "hover:bg-slate-100"}`}>Select</button>
          <button onClick={() => setTool("pen")} className={`px-3 py-1 rounded ${tool === "pen" ? "bg-sky-600 text-white" : "hover:bg-slate-100"}`}>Pen</button>
          <button onClick={() => setTool("rect")} className={`px-3 py-1 rounded ${tool === "rect" ? "bg-sky-600 text-white" : "hover:bg-slate-100"}`}>Rect</button>
          <button onClick={() => setTool("ellipse")} className={`px-3 py-1 rounded ${tool === "ellipse" ? "bg-sky-600 text-white" : "hover:bg-slate-100"}`}>Ellipse</button>
          <button onClick={() => fileInputRef.current.click()} className="px-3 py-1 rounded hover:bg-slate-100">Image</button>
          <input ref={fileInputRef} type="file" accept="image/*" onChange={onFileChange} className="hidden" />
        </div>

        <div className="flex gap-1 ml-2">
          <button onClick={undo} title="Undo (Ctrl/Cmd+Z)" className="px-3 py-1 rounded bg-white shadow-sm">Undo</button>
          <button onClick={redo} title="Redo (Ctrl/Cmd+Shift+Z)" className="px-3 py-1 rounded bg-white shadow-sm">Redo</button>
        </div>

        <button onClick={createAndShareRoom} className="ml-2 px-3 py-1 rounded bg-white shadow-sm">Share</button>
        <button onClick={requestSync} className="ml-2 px-3 py-1 rounded bg-white shadow-sm">Sync</button>

        <div className="ml-auto text-xs text-slate-600 flex items-center gap-4">
          <div>Room: <strong className="ml-1">{roomIdRef.current ?? "—"}</strong></div>
          <div>Tool: <strong className="ml-1">{tool}</strong></div>
          <div>Scale: {scale.toFixed(3)}x</div>
          <div>Cursor: {cursorWorld ? `${cursorWorld.x}, ${cursorWorld.y}` : "-"}</div>
        </div>
      </div>

      <div ref={containerRef} className="relative flex-1 border border-slate-200 rounded-md overflow-hidden bg-white" title="Infinite Canvas Container">
        <canvas ref={canvasRef} className="absolute inset-0 touch-none" style={{ cursor: draggingRef.current ? "grabbing" : "default" }} />
        <div className="absolute left-2 bottom-2 bg-white/90 backdrop-blur-sm px-2 py-1 rounded text-xs border">
          <div>Shapes: {shapes.length}</div>
          <div>Selected: {selectedId ?? "-"}</div>
        </div>
      </div>

      <div className="text-xs text-slate-500">Pan: middle/right mouse or Space + drag. Zoom: Ctrl/Cmd + wheel or trackpad. Shortcuts: p=pen r=rect e=ellipse v=select. Undo/Redo scoped to you (local only).</div>
    </div>
  );
}
