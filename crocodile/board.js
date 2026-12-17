// Холст для рисования.
// Точки хранятся как доли 0..1 от ширины и высоты холста.
// Так рисунок одинаково ложится на любом экране.

const MIN_DISTANCE = 0.0016;

function hexToRgb(hex) {
  const clean = String(hex).replace("#", "").trim();
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  const value = parseInt(clean, 16);
  return {
    r: (value >> 16) & 255,
    g: (value >> 8) & 255,
    b: value & 255,
    a: 255,
  };
}

// Flood fill for one connected area of the canvas.
// Changes image.data in place. Returns true if anything was painted.
export function floodFill(image, x, y, color, tolerance = 40) {
  const { data, width, height } = image;
  if (!data || x < 0 || y < 0 || x >= width || y >= height) return false;

  const start = (y * width + x) * 4;
  const sr = data[start];
  const sg = data[start + 1];
  const sb = data[start + 2];
  const sa = data[start + 3];

  const near = (index) =>
    Math.abs(data[index] - sr) <= tolerance &&
    Math.abs(data[index + 1] - sg) <= tolerance &&
    Math.abs(data[index + 2] - sb) <= tolerance &&
    Math.abs(data[index + 3] - sa) <= tolerance;

  // Paint color is too close to the target. A second pass would loop.
  if (
    Math.abs(color.r - sr) <= tolerance &&
    Math.abs(color.g - sg) <= tolerance &&
    Math.abs(color.b - sb) <= tolerance &&
    Math.abs(color.a - sa) <= tolerance
  ) {
    return false;
  }

  const paint = (index) => {
    data[index] = color.r;
    data[index + 1] = color.g;
    data[index + 2] = color.b;
    data[index + 3] = color.a;
  };

  const stack = [[x, y]];
  let changed = false;

  while (stack.length) {
    const [seedX, seedY] = stack.pop();
    let left = seedX;
    while (left >= 0 && near((seedY * width + left) * 4)) left -= 1;
    left += 1;

    let spanUp = false;
    let spanDown = false;
    let px = left;

    while (px < width && near((seedY * width + px) * 4)) {
      paint((seedY * width + px) * 4);
      changed = true;

      if (seedY > 0) {
        const up = near(((seedY - 1) * width + px) * 4);
        if (up && !spanUp) {
          stack.push([px, seedY - 1]);
          spanUp = true;
        } else if (!up) {
          spanUp = false;
        }
      }

      if (seedY < height - 1) {
        const down = near(((seedY + 1) * width + px) * 4);
        if (down && !spanDown) {
          stack.push([px, seedY + 1]);
          spanDown = true;
        } else if (!down) {
          spanDown = false;
        }
      }

      px += 1;
    }
  }

  return changed;
}

export class Board {
  constructor(canvas, handlers = {}) {
    this.canvas = canvas;
    this.wrap = canvas.parentElement;
    this.ctx = canvas.getContext("2d");
    this.handlers = handlers;

    this.strokes = [];
    this.live = null;
    this.remoteLive = null;

    this.interactive = false;
    this.color = "#111827";
    this.width = 0.012;
    this.mode = "brush";

    this.pointerId = null;
    this.flushTimer = null;

    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.w = 0;
    this.h = 0;

    canvas.style.touchAction = "none";
    canvas.addEventListener("pointerdown", (e) => this.onDown(e));
    canvas.addEventListener("pointermove", (e) => this.onMove(e));
    canvas.addEventListener("pointerup", (e) => this.onUp(e));
    canvas.addEventListener("pointercancel", (e) => this.onUp(e));
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.wrap);
    this.resize();
  }

  setInteractive(value) {
    this.interactive = !!value;
    this.canvas.classList.toggle("drawable", this.interactive);
    if (!this.interactive) this.finishLive(true);
  }

  setColor(color) {
    this.color = color;
  }

  setWidth(width) {
    this.width = width;
  }

  setMode(mode) {
    this.mode = mode === "fill" || mode === "eraser" ? mode : "brush";
    this.canvas.classList.toggle("mode-fill", this.mode === "fill");
    this.canvas.classList.toggle("mode-eraser", this.mode === "eraser");
  }

  resize() {
    const rect = this.wrap.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (w === this.w && h === this.h) return;
    this.w = w;
    this.h = h;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.redraw();
  }

  pointOf(event) {
    const rect = this.canvas.getBoundingClientRect();
    const x = rect.width ? (event.clientX - rect.left) / rect.width : 0;
    const y = rect.height ? (event.clientY - rect.top) / rect.height : 0;
    return [
      Math.min(1, Math.max(0, x)),
      Math.min(1, Math.max(0, y)),
    ];
  }

  onDown(event) {
    if (!this.interactive) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();

    if (this.mode === "fill") {
      this.fillAt(event);
      return;
    }

    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {}
    this.pointerId = event.pointerId;

    const eraser = this.mode === "eraser";
    const stroke = {
      id: "s" + Math.random().toString(36).slice(2, 10),
      color: eraser ? "#ffffff" : this.color,
      width: eraser ? this.width * 3 : this.width,
      points: [],
      drawn: 0,
      sent: 0,
    };
    this.live = stroke;
    this.addPoint(stroke, this.pointOf(event));
    this.handlers.onStart?.(stroke);
    this.startFlush();
  }

  onMove(event) {
    if (!this.live || event.pointerId !== this.pointerId) return;
    event.preventDefault();
    const events =
      typeof event.getCoalescedEvents === "function"
        ? event.getCoalescedEvents()
        : null;
    const list = events && events.length ? events : [event];
    for (const item of list) {
      this.addPoint(this.live, this.pointOf(item));
    }
  }

  onUp(event) {
    if (!this.live || event.pointerId !== this.pointerId) return;
    this.addPoint(this.live, this.pointOf(event));
    this.pointerId = null;
    this.finishLive(true);
  }

  addPoint(stroke, point) {
    const points = stroke.points;
    if (points.length >= 2) {
      const dx = point[0] - points[points.length - 2];
      const dy = point[1] - points[points.length - 1];
      if (dx * dx + dy * dy < MIN_DISTANCE * MIN_DISTANCE) return;
    }
    points.push(point[0], point[1]);
    this.drawFrom(stroke, stroke.drawn || 0);
  }

  startFlush() {
    this.stopFlush();
    // Один пакет за 50 мс: примерно 20 сообщений в секунду.
    this.flushTimer = setInterval(() => this.flushPoints(), 50);
  }

  stopFlush() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  flushPoints() {
    const stroke = this.live;
    if (!stroke) return;
    if (stroke.points.length <= stroke.sent) return;
    const points = stroke.points.slice(stroke.sent);
    stroke.sent = stroke.points.length;
    this.handlers.onPoints?.(stroke, points);
  }

  finishLive(send) {
    if (!this.live) return;
    this.stopFlush();
    this.flushPoints();
    const stroke = this.live;
    this.live = null;
    if (send) this.handlers.onEnd?.(stroke);
    this.strokes.push(stroke);
    stroke.drawn = stroke.points.length;
  }

  drawFrom(stroke, fromIndex) {
    if (stroke.kind === "fill") {
      this.applyFill(stroke.points[0], stroke.points[1], stroke.color);
      stroke.drawn = 2;
      return;
    }

    const points = stroke.points;
    if (points.length < 2) return;
    const ctx = this.ctx;
    const lineWidth = Math.max(1, stroke.width * this.w);
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (points.length === 2) {
      if (!stroke.drawn) {
        ctx.beginPath();
        ctx.arc(points[0] * this.w, points[1] * this.h, lineWidth / 2, 0, Math.PI * 2);
        ctx.fill();
        stroke.drawn = 2;
      }
      return;
    }

    let i = fromIndex > 0 ? fromIndex - 2 : 0;
    ctx.beginPath();
    ctx.moveTo(points[i] * this.w, points[i + 1] * this.h);
    for (i += 2; i < points.length; i += 2) {
      ctx.lineTo(points[i] * this.w, points[i + 1] * this.h);
    }
    ctx.stroke();
    stroke.drawn = points.length;
  }

  redraw() {
    this.ctx.fillStyle = "#ffffff";
    this.ctx.fillRect(0, 0, this.w, this.h);
    for (const stroke of this.strokes) {
      stroke.drawn = 0;
      this.drawFrom(stroke, 0);
    }
    if (this.remoteLive) {
      this.remoteLive.drawn = 0;
      this.drawFrom(this.remoteLive, 0);
    }
    if (this.live) {
      this.live.drawn = 0;
      this.drawFrom(this.live, 0);
    }
  }

  reset() {
    this.stopFlush();
    this.live = null;
    this.remoteLive = null;
    this.pointerId = null;
    this.strokes = [];
    this.redraw();
  }

  undo() {
    if (!this.interactive || this.live) return;
    if (!this.strokes.length) return;
    this.strokes.pop();
    this.redraw();
    this.handlers.onUndo?.(this.strokes.length);
  }

  clear() {
    if (!this.interactive) return;
    this.reset();
    this.handlers.onClear?.();
  }

  fillAt(event) {
    const point = this.pointOf(event);
    const color = this.color;
    if (!this.applyFill(point[0], point[1], color)) return;

    const stroke = {
      id: "f" + Math.random().toString(36).slice(2, 10),
      kind: "fill",
      color,
      points: [point[0], point[1]],
      drawn: 2,
      sent: 2,
    };
    this.strokes.push(stroke);
    this.handlers.onFill?.(stroke);
  }

  applyFill(nx, ny, color) {
    if (typeof this.ctx.getImageData !== "function") return true;
    const width = this.canvas.width;
    const height = this.canvas.height;
    if (!width || !height) return false;

    const rgb = hexToRgb(color);
    if (!rgb) return false;

    const x = Math.min(width - 1, Math.max(0, Math.floor(nx * width)));
    const y = Math.min(height - 1, Math.max(0, Math.floor(ny * height)));
    const image = this.ctx.getImageData(0, 0, width, height);
    if (!image || !image.data) return false;
    if (!floodFill(image, x, y, rgb, 40)) return false;
    this.ctx.putImageData(image, 0, 0);
    return true;
  }

  // --- сообщения от ведущего (рисующего) ---

  remoteBegin(msg) {
    this.remoteLive = {
      id: msg.id,
      color: msg.color,
      width: msg.width,
      points: [],
      drawn: 0,
    };
  }

  remoteFill(msg) {
    const point = Array.isArray(msg.point) ? msg.point : [0, 0];
    const stroke = {
      id: msg.id || "f" + Math.random().toString(36).slice(2, 10),
      kind: "fill",
      color: msg.color || "#111827",
      points: [Number(point[0]) || 0, Number(point[1]) || 0],
      drawn: 2,
      sent: 2,
    };
    if (this.strokes.some((item) => item.id === stroke.id)) return;
    this.strokes.push(stroke);
    this.applyFill(stroke.points[0], stroke.points[1], stroke.color);
  }

  remotePoints(msg) {
    let stroke = null;
    if (this.remoteLive && this.remoteLive.id === msg.id) {
      stroke = this.remoteLive;
    } else {
      stroke = this.strokes.find((item) => item.id === msg.id) || null;
    }
    if (!stroke) {
      stroke = {
        id: msg.id,
        color: "#111827",
        width: 0.012,
        points: [],
        drawn: 0,
      };
      this.remoteLive = stroke;
    }
    const start = stroke.points.length;
    for (const value of msg.points || []) stroke.points.push(value);
    this.drawFrom(stroke, start);
  }

  remoteEnd(msg) {
    let stroke = null;
    if (this.remoteLive && this.remoteLive.id === msg.id) {
      stroke = this.remoteLive;
      this.remoteLive = null;
    } else {
      stroke = this.strokes.find((item) => item.id === msg.id) || null;
    }
    if (!stroke) return;
    if (!this.strokes.includes(stroke)) this.strokes.push(stroke);
    stroke.drawn = stroke.points.length;
  }

  remoteUndo(length) {
    const next = Math.max(0, Math.min(this.strokes.length, length | 0));
    this.strokes.length = next;
    this.redraw();
  }

  remoteClear() {
    this.remoteLive = null;
    this.strokes = [];
    this.redraw();
  }

  loadSync(msg) {
    if (msg.first) {
      this.strokes = [];
      this.remoteLive = null;
    }
    for (const item of msg.strokes || []) {
      if (this.strokes.some((stroke) => stroke.id === item.id)) continue;
      this.strokes.push({ ...item, drawn: 0 });
    }
    this.redraw();
  }

  snapshot() {
    const out = this.strokes.map((stroke) => {
      if (stroke.kind === "fill") {
        return {
          id: stroke.id,
          kind: "fill",
          color: stroke.color,
          points: [stroke.points[0], stroke.points[1]],
        };
      }
      return {
        id: stroke.id,
        color: stroke.color,
        width: stroke.width,
        points: stroke.points.slice(0, stroke.sent ?? stroke.points.length),
      };
    });
    if (this.live && this.live.points.length) {
      const points = this.live.points.slice(0, this.live.sent ?? this.live.points.length);
      if (points.length) {
        out.push({
          id: this.live.id,
          color: this.live.color,
          width: this.live.width,
          points,
        });
      }
    }
    return out;
  }
}
