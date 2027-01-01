/* Makes a drawing from a product photo. Everything happens in this browser: no photo is sent anywhere. */

/* ---------- Finding the background ---------- */

const LINEAR = Float32Array.from({ length: 256 }, (_, i) => (i <= 10 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4));

/* Colors as the eye compares them (Lab), slightly blurred against noise. */
function toLab(data, w, h) {
  const n = w * h, lab = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 0.13793);
  for (let i = 0; i < n; i++) {
    const r = LINEAR[data[i * 4]], g = LINEAR[data[i * 4 + 1]], b = LINEAR[data[i * 4 + 2]];
    const x = f((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.9505), y = f(0.2126 * r + 0.7152 * g + 0.0722 * b), z = f((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.089);
    lab[0][i] = 116 * y - 16;
    lab[1][i] = 500 * (x - y);
    lab[2][i] = 200 * (y - z);
  }
  return lab.map((channel) => {
    const out = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      const up = (y ? y - 1 : y) * w, row = y * w, down = (y < h - 1 ? y + 1 : y) * w;
      for (let x = 0; x < w; x++) {
        const x0 = x ? x - 1 : x, x1 = x < w - 1 ? x + 1 : x;
        out[row + x] = (channel[up + x0] + channel[up + x] + channel[up + x1] + channel[row + x0] + 2 * channel[row + x] + channel[row + x1] + channel[down + x0] + channel[down + x] + channel[down + x1]) / 10;
      }
    }
    return out;
  });
}

/* Calls visit for the places above, below and beside p. */
function around(p, w, n, visit) {
  const x = p % w;
  if (p >= w) visit(p - w);
  if (p < n - w) visit(p + w);
  if (x) visit(p - 1);
  if (x < w - 1) visit(p + 1);
}

/* Connected areas of a map: calls each(area) with a list of places. */
function areas(map, w, h, each) {
  const n = w * h, seen = new Uint8Array(n), list = new Int32Array(n);
  let end = 0;
  for (let s = 0; s < n; s++) {
    if (seen[s] || !map[s]) continue;
    const start = end;
    seen[s] = 1; list[end++] = s;
    for (let i = start; i < end; i++) around(list[i], w, n, (q) => { if (!seen[q] && map[q]) { seen[q] = 1; list[end++] = q; } });
    each(list.subarray(start, end));
  }
}

/* Every place that has a marked place within r places beside, above or below it */
function grow(map, w, h, r) {
  const pass = (from, count, length, step, jump) => {
    const to = new Uint8Array(from.length);
    for (let i = 0; i < count; i++) {
      const s = i * jump;
      let sum = 0;
      for (let k = 0; k < Math.min(r, length); k++) sum += from[s + k * step];
      for (let k = 0; k < length; k++) {
        if (k + r < length) sum += from[s + (k + r) * step];
        if (k > r) sum -= from[s + (k - r - 1) * step];
        to[s + k * step] = sum ? 1 : 0;
      }
    }
    return to;
  };
  return pass(pass(map, h, w, 1, w), w, h, w, 1);
}

/* How strongly the color changes at each place, compared with the size of the photo: 1 is about the limit between a soft shadow and an outline. */
function slopes([L, A, B], w, h, reach) {
  const out = new Float32Array(w * h), scale = Math.max(w, h) / reach / 2000;
  for (let y = 0; y < h; y++) {
    const up = Math.max(0, y - reach) * w, down = Math.min(h - 1, y + reach) * w, row = y * w;
    for (let x = 0; x < w; x++) {
      const a = row + Math.max(0, x - reach), b = row + Math.min(w - 1, x + reach), c = up + x, d = down + x;
      out[row + x] = scale * Math.sqrt(0.7 * ((L[b] - L[a]) ** 2 + (L[d] - L[c]) ** 2) + (A[b] - A[a]) ** 2 + (A[d] - A[c]) ** 2 + (B[b] - B[a]) ** 2 + (B[d] - B[c]) ** 2);
    }
  }
  return out;
}

const median = (list) => list.sort((a, b) => a - b)[list.length >> 1];

/* Places on the edge of the photo that look like their neighborhood. A leg or a cord that leaves the photo does not. */
function edgeSeeds([L, A, B], w, h, tolerance) {
  const ring = [];
  for (let x = 0; x < w; x++) ring.push(x);
  for (let y = 1; y < h; y++) ring.push(y * w + w - 1);
  for (let x = w - 2; x >= 0; x--) ring.push((h - 1) * w + x);
  for (let y = h - 2; y > 0; y--) ring.push(y * w);
  const reach = Math.max(8, Math.round(Math.min(w, h) * 0.14)), step = Math.max(1, Math.round(reach / 12));
  return ring.filter((p, i) => {
    const l = [], a = [], b = [];
    for (let d = -reach; d <= reach; d += step) {
      const q = ring[(i + d + ring.length) % ring.length];
      l.push(L[q]); a.push(A[q]); b.push(B[q]);
    }
    return Math.hypot(L[p] - median(l), A[p] - median(a), B[p] - median(b)) < tolerance * 1.4;
  });
}

/* Spreads from the seeds as long as the color changes only slowly. It never moves far from the color of its seed. */
function spread([L, A, B], w, h, seeds, tolerance, allowed) {
  const n = w * h, found = new Uint8Array(n), queue = new Int32Array(n), origin = new Int32Array(n);
  const bg = [new Float32Array(n), new Float32Array(n), new Float32Array(n)], [l, a, b] = bg;
  const slow = 0.06, edge = tolerance * 0.62, drift = 6 + tolerance * 0.9;
  let head = 0, tail = 0;
  const add = (p, o, x, y, z) => { found[p] = 1; origin[p] = o; l[p] = x; a[p] = y; b[p] = z; queue[tail++] = p; };
  for (const p of seeds) if (!found[p] && (!allowed || allowed[p])) add(p, p, L[p], A[p], B[p]);
  while (head < tail) {
    const p = queue[head++], o = origin[p];
    around(p, w, n, (q) => {
      if (found[q] || (allowed && !allowed[q])) return;
      const dl = L[q] - l[p], da = A[q] - a[p], db = B[q] - b[p];
      if (dl * dl * 0.7 + da * da + db * db > tolerance * tolerance) return;
      if (Math.abs(L[q] - L[p]) + Math.abs(A[q] - A[p]) + Math.abs(B[q] - B[p]) > edge) return;
      const x = l[p] + dl * slow, y = a[p] + da * slow, z = b[p] + db * slow;
      if ((x - L[o]) ** 2 + 2.25 * ((y - A[o]) ** 2 + (z - B[o]) ** 2) <= drift * drift) add(q, o, x, y, z);
    });
  }
  return { found, bg };
}

/* Places in doubt go to the side they are joined with most softly, so the outline follows the strongest visible edge.
   side: 1 background, 2 product, 0 in doubt. */
function settle(lab, w, h, side) {
  const n = w * h, slope = slopes(lab, w, h, 1), levels = 512, next = new Int32Array(n);
  const first = new Int32Array(levels).fill(-1), last = new Int32Array(levels);
  const add = (p, least) => {
    const level = Math.min(levels - 1, Math.max(least, Math.round(slope[p] * 20)));
    next[p] = -1;
    if (first[level] < 0) first[level] = p; else next[last[level]] = p;
    last[level] = p;
  };
  for (let p = 0; p < n; p++) {
    if (!side[p]) continue;
    let doubt = false;
    around(p, w, n, (q) => { if (!side[q]) doubt = true; });
    if (doubt) add(p, 0);
  }
  for (let level = 0; level < levels; level++) {
    while (first[level] >= 0) {
      const p = first[level];
      first[level] = next[p];
      around(p, w, n, (q) => { if (!side[q]) { side[q] = side[p]; add(q, level); } });
    }
  }
}

/* 1 where the product is, 0 where the background is. */
function findProduct(lab, w, h, tolerance) {
  const n = w * h, size = Math.max(w, h), [L, A, B] = lab, slope = slopes(lab, w, h, Math.max(1, Math.round(size / 600)));
  /* Two tries: a careful one for places that are background for sure, and a bold one for places that may be. */
  const start = edgeSeeds(lab, w, h, tolerance), { found: sure, bg } = spread(lab, w, h, start, tolerance * 0.5), maybe = spread(lab, w, h, start, tolerance).found;

  /* Compare every place with the background nearest to it. */
  const nearest = new Int32Array(n).fill(-1), queue = new Int32Array(n), lighter = new Float32Array(n), hue = new Float32Array(n);
  let head = 0, tail = 0;
  for (let p = 0; p < n; p++) if (sure[p]) { nearest[p] = p; queue[tail++] = p; }
  if (!tail) return new Uint8Array(n).fill(1);
  while (head < tail) {
    const p = queue[head++], o = nearest[p];
    lighter[p] = L[p] - bg[0][o]; hue[p] = Math.sqrt((A[p] - bg[1][o]) ** 2 + (B[p] - bg[2][o]) ** 2);
    around(p, w, n, (q) => { if (nearest[q] < 0) { nearest[q] = o; queue[tail++] = q; } });
  }

  /* Areas in the color of the background are gaps, for example between legs. A gap has the product around it.
     An area with an outline right beside the background is a surface that mirrors the wall. */
  const like = sure.map((v, p) => (!v && 0.7 * lighter[p] ** 2 + hue[p] ** 2 < (tolerance * 0.85) ** 2 ? 1 : 0)), reach = Math.max(2, Math.round(size * 0.003)), gaps = [];
  areas(like, w, h, (area) => {
    if (area.length < n * 0.0004) return;
    let rim = 0, open = 0;
    for (const p of area) {
      const x = p % w, y = (p - x) / w;
      if (x && x < w - 1 && y && y < h - 1 && like[p - 1] && like[p + 1] && like[p - w] && like[p + w]) continue;
      rim++;
      for (const [step, room] of [[-1, x], [1, w - 1 - x], [-w, y], [w, h - 1 - y]]) {
        let k = 1, most = slope[p];
        while (k <= reach && k <= room && !sure[p + k * step]) most = Math.max(most, slope[p + k++ * step]);
        if (k <= reach && k <= room && most > 1) { open++; break; }
      }
    }
    if (open < rim * 0.15) for (const p of area) gaps.push(p);
  });
  if (gaps.length) {
    const more = spread(lab, w, h, gaps, tolerance, sure.map((v) => 1 - v)).found;
    for (let p = 0; p < n; p++) if (more[p]) maybe[p] = 1;
    for (const p of gaps) sure[p] = 1;
  }

  /* A soft shadow and the glow of a lamp have no outline. Narrow openings count as closed, so nothing runs into the product. */
  const soft = sure.map((v, p) => (v || (slope[p] < 1 && hue[p] < 3 + tolerance && lighter[p] < 20 && L[p] > Math.max(20, 0.35 * (L[p] - lighter[p]))) ? 1 : 0));
  const narrow = Math.max(1, Math.round(size * 0.004)), closed = grow(soft.map((v) => 1 - v), w, h, narrow), wide = new Uint8Array(n);
  areas(closed.map((v) => 1 - v), w, h, (area) => { if (area.some((p) => sure[p])) for (const p of area) wide[p] = 1; });
  const shadow = grow(wide, w, h, narrow);
  for (let p = 0; p < n; p++) if (shadow[p] && soft[p]) sure[p] = 1;

  const side = sure.map((v, p) => (v ? 1 : maybe[p] ? 0 : 2));
  settle(lab, w, h, side);
  const keep = side.map((v) => (v === 2 ? 1 : 0));

  /* Specks are not part of the product, and tiny holes are not background. */
  const parts = [];
  areas(keep, w, h, (area) => parts.push(area));
  const largest = parts.reduce((most, area) => Math.max(most, area.length), 0);
  for (const area of parts) if (area.length < largest * 0.03) for (const p of area) keep[p] = 0;
  areas(keep.map((v) => 1 - v), w, h, (area) => { if (area.length < n * 0.0001) for (const p of area) keep[p] = 1; });
  return keep;
}

/* Outlines along the edge of the photo belong to other things around the product. */
function isCrowded(lab, w, h) {
  const slope = slopes(lab, w, h, 1);
  let all = 0, lines = 0;
  for (let p = 0; p < w * h; p++) {
    const x = p % w, y = (p - x) / w;
    if (x > 1 && y > 1 && x < w - 2 && y < h - 2) continue;
    all++;
    if (slope[p] > 1) lines++;
  }
  return lines > all * 0.03;
}

/* Soft edges without a rim in the color of the old background. */
function cutOut(data, w, h, keep) {
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x, i = p * 4;
      let inside = 0, outside = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < w && Y < h) { if (keep[Y * w + X]) inside++; else outside++; } }
      if (!inside) continue;
      if (!outside) { out[i] = data[i]; out[i + 1] = data[i + 1]; out[i + 2] = data[i + 2]; out[i + 3] = data[i + 3]; continue; }
      const f = [0, 0, 0, 0], b = [0, 0, 0, 0];
      for (let dy = -4; dy <= 4; dy++) {
        for (let dx = -4; dx <= 4; dx++) {
          const X = x + dx, Y = y + dy;
          if (X < 1 || Y < 1 || X >= w - 1 || Y >= h - 1) continue;
          const q = Y * w + X, solid = keep[q];
          if (keep[q - 1] !== solid || keep[q + 1] !== solid || keep[q - w] !== solid || keep[q + w] !== solid) continue;
          const t = solid ? f : b;
          t[0] += data[q * 4]; t[1] += data[q * 4 + 1]; t[2] += data[q * 4 + 2]; t[3]++;
        }
      }
      let alpha = keep[p] ? 1 : 0, color = [data[i], data[i + 1], data[i + 2]];
      if (f[3] && b[3]) {
        const fg = f.slice(0, 3).map((v) => v / f[3]), back = b.slice(0, 3).map((v) => v / b[3]);
        const d = fg.map((v, c) => v - back[c]), size = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
        if (size > 500) {
          const share = Math.min(1, Math.max(0, d.reduce((sum, v, c) => sum + v * (color[c] - back[c]), 0) / size));
          alpha = keep[p] ? Math.max(0.35, share) : Math.min(0.5, share);
          if (alpha < 0.98) color = fg;
        }
      }
      if (alpha < 0.12) continue;
      out[i] = color[0]; out[i + 1] = color[1]; out[i + 2] = color[2]; out[i + 3] = Math.round(alpha * data[i + 3]);
    }
  }
  return out;
}

/* The smallest box around the product. */
function boxAround(data, w, h) {
  const rows = new Int32Array(h), columns = new Int32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] > 110) { rows[y]++; columns[x]++; }
  const first = (list) => list.findIndex((v) => v > 1), last = (list) => list.length - 1 - [...list].reverse().findIndex((v) => v > 1);
  return first(rows) < 0 || first(columns) < 0 ? null : { x: first(columns), y: first(rows), w: last(columns) - first(columns) + 1, h: last(rows) - first(rows) + 1 };
}

/* The cable of a hanging lamp: how many rows at the top are very narrow */
function cableLength(data, w, box) {
  for (let y = 0; y < box.h * 0.8; y++) {
    let first = -1, last = -1;
    for (let x = box.x; x < box.x + box.w; x++) if (data[((y + box.y) * w + x) * 4 + 3] > 110) { if (first < 0) first = x; last = x; }
    if (last - first + 1 > box.w * 0.06) return y;
  }
  return 0;
}

/* ---------- The look of a drawing: few flat colors with smooth edges ---------- */

function flatten(data, w, h, count = 9) {
  const n = w * h, lab = toLab(data, w, h), sample = [];
  const step = Math.max(1, Math.round(n / 24000));
  for (let p = 0; p < n; p += step) if (data[p * 4 + 3] > 200) sample.push(p);
  if (sample.length < count) return data;
  const far = (p, c) => (lab[0][p] - c[0]) ** 2 + (lab[1][p] - c[1]) ** 2 + (lab[2][p] - c[2]) ** 2;
  const at = (p) => [lab[0][p], lab[1][p], lab[2][p]];
  let centers = [at(sample[0])];
  while (centers.length < count) { let best = sample[0], most = -1; for (let i = 0; i < sample.length; i += 3) { const d = Math.min(...centers.map((c) => far(sample[i], c))); if (d > most) { most = d; best = sample[i]; } } centers.push(at(best)); }
  const nearest = (p) => { let k = 0, best = Infinity; for (let c = 0; c < centers.length; c++) { const d = far(p, centers[c]); if (d < best) { best = d; k = c; } } return k; };
  for (let round = 0; round < 12; round++) {
    const sums = centers.map(() => [0, 0, 0, 0]);
    for (const p of sample) { const s = sums[nearest(p)]; s[0] += lab[0][p]; s[1] += lab[1][p]; s[2] += lab[2][p]; s[3]++; }
    centers = centers.map((c, k) => (sums[k][3] ? sums[k].slice(0, 3).map((v) => v / sums[k][3]) : c));
  }
  let label = new Uint8Array(n);
  const used = centers.map(() => [0, 0, 0, 0]);
  for (let p = 0; p < n; p++) if (data[p * 4 + 3] > 20) { const k = label[p] = nearest(p); if (data[p * 4 + 3] > 200) { const u = used[k]; u[0] += data[p * 4]; u[1] += data[p * 4 + 1]; u[2] += data[p * 4 + 2]; u[3]++; } }
  /* The most frequent color of the neighborhood wins, which takes away grain and noise. */
  const reach = Math.max(2, Math.round(Math.max(w, h) / 260));
  for (let round = 0; round < 2; round++) {
    const next = new Uint8Array(n);
    for (let y = 0; y < h; y++) {
      const votes = new Int32Array(count);
      const column = (x, by) => { if (x < 0 || x >= w) return; for (let Y = Math.max(0, y - reach); Y <= Math.min(h - 1, y + reach); Y++) if (data[(Y * w + x) * 4 + 3] > 20) votes[label[Y * w + x]] += by; };
      for (let x = 0; x < reach; x++) column(x, 1);
      for (let x = 0; x < w; x++) { column(x + reach, 1); column(x - reach - 1, -1); let k = 0; for (let c = 1; c < count; c++) if (votes[c] > votes[k]) k = c; next[y * w + x] = k; }
    }
    label = next;
  }
  const colors = used.map((u) => (u[3] ? u.slice(0, 3).map((v) => { const mean = v / u[3]; return mean + (mean - 128) * 0.05; }) : [0, 0, 0]));
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (data[p * 4 + 3] <= 20) continue;
      let r = 0, g = 0, b = 0, m = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= w || Y >= h || data[(Y * w + X) * 4 + 3] <= 20) continue; const c = colors[label[Y * w + X]], s = dx || dy ? 1 : 2; r += c[0] * s; g += c[1] * s; b += c[2] * s; m += s; }
      out[p * 4] = r / m; out[p * 4 + 1] = g / m; out[p * 4 + 2] = b / m; out[p * 4 + 3] = data[p * 4 + 3];
    }
  }
  return out;
}

/* ---------- The page ---------- */

const maker = document.querySelector('[data-maker]');
if (maker) {
  const $ = (name) => maker.querySelector(`[data-${name}]`);
  const canvas = $('canvas'), pen = canvas.getContext('2d', { willReadFrequently: true }), status = $('status');
  const PLACES = { floor: 0, table: 740, wall: 1300, ceiling: 1650 };
  let source, name = 'product', w, h, original, lab, keep, forced, cut, result, box, undo = [], busy = false, transparent = false, hangs = false, cable = 0;

  const say = (text) => { status.textContent = text; };
  const pause = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
  const area = (from, sx, sy, sw, sh, max) => { const k = Math.min(1, max / Math.max(sw, sh)); const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(sw * k)); c.height = Math.max(1, Math.round(sh * k)); const x = c.getContext('2d', { willReadFrequently: true }); x.imageSmoothingQuality = 'high'; x.drawImage(from, sx, sy, sw, sh, 0, 0, c.width, c.height); return x.getImageData(0, 0, c.width, c.height); };
  const tolerance = () => 3 + 21 * (Number($('amount').value) / 100) ** 1.5;

  function paint() {
    const mask = keep.slice();
    for (let p = 0; p < mask.length; p++) if (forced[p]) mask[p] = forced[p] === 2 ? 1 : 0;
    cut = transparent && !forced.some(Boolean) ? original.data.slice() : cutOut(original.data, w, h, mask);
    pen.putImageData(new ImageData(cut, w, h), 0, 0);
    box = boxAround(cut, w, h);
    finish();
  }

  /* The cropped picture, in the chosen look, and the preview next to a person */
  function finish() {
    $('result').hidden = !box;
    if (!box) { say('Nothing is left. Move the slider to the left, or undo the last step.'); return; }
    /* The theme draws the cable of a hanging lamp itself. */
    hangs = $('place').value === 'ceiling'; cable = hangs ? cableLength(cut, w, box) : 0;
    const height = box.h - cable;
    const c = document.createElement('canvas'); c.width = box.w; c.height = height;
    const x = c.getContext('2d'); let part = pen.getImageData(box.x, box.y + cable, box.w, height);
    if (maker.querySelector('[name=look]:checked').value === 'drawing') part = new ImageData(flatten(part.data, box.w, height), box.w, height);
    x.putImageData(part, 0, 0);
    result = c; $('preview-image').src = c.toDataURL('image/png');
    measure();
  }

  function measure() {
    if (!result) return;
    const unit = Number($('unit').value), W = Number($('width').value) * unit, H = Number($('height').value) * unit;
    const message = $('shape'), scene = $('scene'), ratio = result.width / result.height;
    if (!(W > 0) || !(H > 0)) { scene.hidden = true; message.textContent = 'Enter the width and the height of the product to see it next to a person.'; return; }
    scene.hidden = false;
    const place = $('place').value, fits = ratio / (W / H) > 0.8 && ratio / (W / H) < 1.25;
    const raise = place === 'ceiling' ? Math.max(0, Math.min(1650, 2450 - H)) : place === 'wall' ? Math.max(0, 1500 - H / 2) : PLACES[place];
    const values = { w: W, h: H, raise, wall: Math.max(2500, H + raise + 150), span: W + 1060 };
    for (const [key, value] of Object.entries(values)) scene.style.setProperty(`--${key}`, value);
    scene.dataset.place = place; $('preview-image').style.objectFit = fits ? 'fill' : 'contain';
    const other = Math.round(W / ratio / unit * (unit === 1 ? 0.1 : 1)) * (unit === 1 ? 10 : 1);
    message.textContent = fits ? 'The shape of the picture matches your numbers.' : `The shape does not match your numbers. In the picture, a product of this width would be about ${other} ${$('unit').selectedOptions[0].text} high. Check both numbers, or use a photo taken straight from the front.`;
    message.dataset.state = fits ? 'good' : 'bad';
  }

  async function analyze() {
    if (transparent) { keep = Uint8Array.from({ length: w * h }, (_, p) => (original.data[p * 4 + 3] > 110 ? 1 : 0)); return; }
    keep = findProduct(lab, w, h, tolerance());
  }

  async function open(file) {
    if (!file || busy) return;
    if (!/^image\/(png|jpeg|webp|avif|gif)$/.test(file.type)) { say('Please choose a .jpg, .png or .webp picture.'); return; }
    busy = true; say('Looking for the product…'); await pause();
    try {
      source = await createImageBitmap(file, { imageOrientation: 'from-image' });
      name = file.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'product';
      const small = area(source, 0, 0, source.width, source.height, 520);
      let clear = 0; for (let i = 3; i < small.data.length; i += 4) if (small.data[i] < 128) clear++;
      transparent = clear > small.width * small.height * 0.03;
      const colors = toLab(small.data, small.width, small.height), crowded = !transparent && isCrowded(colors, small.width, small.height);
      const mask = transparent ? Uint8Array.from({ length: small.width * small.height }, (_, p) => (small.data[p * 4 + 3] > 110 ? 1 : 0)) : findProduct(colors, small.width, small.height, tolerance());
      const shape = new Uint8ClampedArray(small.data.length); mask.forEach((v, p) => { shape[p * 4 + 3] = v * 255; });
      /* Work on the part with the product, in the best size. */
      const b = boxAround(shape, small.width, small.height) || { x: 0, y: 0, w: small.width, h: small.height }, k = source.width / small.width, m = Math.max(b.w, b.h) * 0.08;
      const x0 = Math.max(0, (b.x - m) * k), y0 = Math.max(0, (b.y - m) * k), x1 = Math.min(source.width, (b.x + b.w + m) * k), y1 = Math.min(source.height, (b.y + b.h + m) * k);
      original = area(source, x0, y0, x1 - x0, y1 - y0, 1200); w = original.width; h = original.height;
      canvas.width = w; canvas.height = h; lab = toLab(original.data, w, h); forced = new Uint8Array(w * h); undo = []; $('undo').disabled = true; $('width').value = $('height').value = '';
      await analyze(); $('work').hidden = false; paint();
      const share = keep.reduce((s, v) => s + v, 0) / keep.length;
      say(transparent ? 'This picture already has no background. It is cropped and ready.' : crowded ? 'There are other things around the product in this photo. Does the result look wrong? Then remove the background in Shopify first, as described under Any other photo.' : share > 0.93 ? 'The background could not be told apart. Remove it in Shopify first, as described under Any other photo, and then choose that picture here.' : 'Done. Look at the edges: is something left over, or is a part missing?');
      $('work').scrollIntoView({ block: 'nearest' });
    } catch { say('This picture could not be opened. Try a .jpg or .png file.'); } finally { busy = false; }
  }

  $('file').addEventListener('change', (e) => { open(e.target.files[0]); e.target.value = ''; });
  const drop = $('drop');
  for (const type of ['dragover', 'dragleave', 'drop']) drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.toggle('is-over', type === 'dragover'); if (type === 'drop') open(e.dataTransfer.files[0]); });
  $('example').addEventListener('click', async () => {
    if (busy) return;
    say('Loading the example…');
    let file;
    try { file = new File([await (await fetch('images/example-stool.jpg')).blob()], 'example-stool.jpg', { type: 'image/jpeg' }); } catch { say('The example could not be loaded. Please choose a photo of your own.'); return; }
    $('place').value = 'floor';
    await open(file);
    $('width').value = 430; $('height').value = 650; $('unit').value = '1';
    measure();
  });

  const remember = () => { undo.push(forced.slice()); if (undo.length > 20) undo.shift(); $('undo').disabled = false; };
  $('undo').addEventListener('click', () => { if (!undo.length) return; forced = undo.pop(); $('undo').disabled = !undo.length; paint(); say('Last step undone.'); });
  $('amount').addEventListener('change', async () => { if (!original || busy) return; busy = true; say('Working…'); await pause(); await analyze(); paint(); say('Done.'); busy = false; });

  /* Tools on the picture */
  const tool = () => maker.querySelector('[name=tool]:checked').value;
  const spot = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * w, (e.clientY - r.top) / r.height * h]; };
  let last = null;
  const stroke = ([x0, y0], [x1, y1]) => {
    const r = Number($('brush').value) / 100 * Math.max(w, h) * 0.12 + 2, steps = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / (r / 2)) || 1, value = tool() === 'restore' ? 2 : 1;
    pen.globalCompositeOperation = value === 1 ? 'destination-out' : 'source-over';
    for (let s = 0; s <= steps; s++) {
      const cx = x0 + (x1 - x0) * s / steps, cy = y0 + (y1 - y0) * s / steps;
      for (let y = Math.max(0, Math.ceil(cy - r)); y <= Math.min(h - 1, cy + r); y++) for (let x = Math.max(0, Math.ceil(cx - r)); x <= Math.min(w - 1, cx + r); x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) forced[y * w + x] = value;
      pen.beginPath(); pen.arc(cx, cy, r, 0, 7); pen.fillStyle = 'rgba(146, 63, 20, 0.35)'; pen.fill();
    }
    pen.globalCompositeOperation = 'source-over';
  };
  /* A tap removes an area. A brush paints as long as it is held down. */
  canvas.addEventListener('click', (e) => {
    if (busy || tool() !== 'area') return;
    const at = spot(e), p = Math.min(h - 1, Math.max(0, Math.floor(at[1]))) * w + Math.min(w - 1, Math.max(0, Math.floor(at[0])));
    const allowed = Uint8Array.from(keep, (v, q) => (forced[q] ? (forced[q] === 2 ? 1 : 0) : v));
    if (!allowed[p]) { say('There is nothing to remove here. Click a part that does not belong to the product.'); return; }
    remember();
    /* A thing that stands apart from the product goes completely, otherwise only the area in this color. */
    let found, rest = 0;
    areas(allowed, w, h, (part) => { if (part.includes(p)) found = part; else rest += part.length; });
    if (found.length < rest) { for (const q of found) forced[q] = 1; paint(); say('Removed. Was it too much? Select Undo.'); return; }
    found = spread(lab, w, h, [p], tolerance() * 1.2, allowed).found;
    for (let q = 0; q < found.length; q++) if (found[q]) forced[q] = 1;
    paint(); say('Area removed. Was it too much? Select Undo.');
  });
  canvas.addEventListener('pointerdown', (e) => {
    if (busy || e.button || tool() === 'area') return;
    e.preventDefault(); remember(); canvas.setPointerCapture(e.pointerId); last = spot(e); stroke(last, last);
  });
  canvas.addEventListener('pointermove', (e) => { if (!last) return; const at = spot(e); stroke(last, at); last = at; });
  const end = () => { if (!last) return; last = null; paint(); };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  for (const radio of maker.querySelectorAll('[name=tool]')) radio.addEventListener('change', () => { $('brush-field').hidden = tool() === 'area'; canvas.classList.toggle('is-brush', tool() !== 'area'); });
  for (const radio of maker.querySelectorAll('[name=look]')) radio.addEventListener('change', async () => { if (!box) return; say('Working…'); await pause(); finish(); say('Done.'); });
  for (const field of ['width', 'height', 'unit']) $(field).addEventListener('input', measure);
  $('place').addEventListener('input', async () => {
    if (!box || ($('place').value === 'ceiling') === hangs) { measure(); return; }
    say('Working…'); await pause(); finish(); say(cable ? 'The cable is cut off, because the theme draws it itself.' : 'Done.');
  });

  $('download').addEventListener('click', () => { if (!result) return; result.toBlob((blob) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${name}-drawing.png`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); say(`Saved as ${name}-drawing.png in your downloads.`); }, 'image/png'); });
}
