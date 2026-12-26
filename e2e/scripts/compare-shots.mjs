// Compare freshly taken documentation screenshots (E2E_SHOTS) with docs/screenshots and copy over the ones that
// really changed (the Screenshots workflow, docs/DEVELOPMENT.md).
//
// Every run shows other times, durations and ids, and those pixels can outnumber a real change (the topbar of every
// screenshot is about 0.3% of its pixels). So the screenshots are taken twice: pixels that differ between the two
// runs are dynamic and, widened by SHOTS_DYNAMIC_MARGIN pixels (default 6), left out. A screenshot counts as changed
// when more than SHOTS_MIN_CHANGED (default 0.002, 0.2%) of its other pixels differ from docs/screenshots, or its
// size differs. Areas listed in <name>.dynamic.json (shot()'s ``dynamic`` option: a chart's time axis) are left out
// too. New screenshots are always copied. Measured: what is left of the noise after that (an elapsed time
// that shifts a toolbar, a chart's time axis) stays under 0.15%; the topbar alone is 0.27%.
//
//   node scripts/compare-shots.mjs <run 1> <run 2> <docs/screenshots> [--apply] [--summary file.md]
//
// Prints one line per screenshot; --apply copies the changed and new ones (from run 1); --summary writes a Markdown
// table for the pull request (empty when nothing changed).
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const MATCH = { threshold: 0.1, includeAA: false };

function read(path) {
  return PNG.sync.read(readFileSync(path));
}

/** Pixels where a and b differ (1) or not (0); pixelmatch paints differences red into its output. */
function diffMask(a, b) {
  const out = new PNG({ width: a.width, height: a.height });
  pixelmatch(a.data, b.data, out.data, a.width, a.height, { ...MATCH, diffMask: true });
  const mask = new Uint8Array(a.width * a.height);
  for (let i = 0; i < mask.length; i++) mask[i] = out.data[i * 4 + 3] > 0 ? 1 : 0;
  return mask;
}

/** The mask widened by r pixels (a square around each set pixel): text that moves a little stays inside. */
function dilate(mask, w, h, r) {
  if (r <= 0) return mask;
  const rows = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++) {
    let last = -Infinity;
    for (let x = 0; x < w; x++) if (mask[y * w + x]) last = x; else if (x - last <= r) rows[y * w + x] = 1;
    last = Infinity;
    for (let x = w - 1; x >= 0; x--) if (mask[y * w + x]) { last = x; rows[y * w + x] = 1; } else if (last - x <= r) rows[y * w + x] = 1;
  }
  const out = new Uint8Array(mask.length);
  for (let x = 0; x < w; x++) {
    let last = -Infinity;
    for (let y = 0; y < h; y++) if (rows[y * w + x]) { last = y; out[y * w + x] = 1; } else if (y - last <= r) out[y * w + x] = 1;
    last = Infinity;
    for (let y = h - 1; y >= 0; y--) if (rows[y * w + x]) last = y; else if (last - y <= r) out[y * w + x] = 1;
  }
  return out;
}

/**
 * How much of ``now`` differs from ``before`` outside the pixels that differ between ``now`` and ``again`` (two
 * fresh runs). Returns { changed: share of compared pixels, dynamic: share left out, note }.
 */
export function compare(now, again, before, margin, rects = []) {
  if (now.width !== before.width || now.height !== before.height) {
    return { changed: 1, dynamic: 0, note: `size ${before.width}×${before.height} → ${now.width}×${now.height}` };
  }
  const w = now.width, h = now.height;
  const dynamic = again && again.width === w && again.height === h ? dilate(diffMask(now, again), w, h, margin)
    : new Uint8Array(w * h);
  for (const r of rects) {
    for (let y = Math.max(0, r.y); y < Math.min(h, r.y + r.h); y++) dynamic.fill(1, y * w + Math.max(0, r.x), y * w + Math.min(w, r.x + r.w));
  }
  const diff = diffMask(now, before);
  let changed = 0, left = 0;
  for (let i = 0; i < diff.length; i++) {
    if (dynamic[i]) left++;
    else if (diff[i]) changed++;
  }
  return { changed: changed / (w * h - left || 1), dynamic: left / (w * h), note: "" };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const [run1, run2, docs, ...rest] = process.argv.slice(2);
  if (!run1 || !run2 || !docs) {
    console.error("usage: compare-shots.mjs <run 1> <run 2> <docs/screenshots> [--apply] [--summary file.md]");
    process.exit(2);
  }
  const apply = rest.includes("--apply");
  const summaryAt = rest.indexOf("--summary");
  const summary = summaryAt >= 0 ? rest[summaryAt + 1] : null;
  const minChanged = Number(process.env.SHOTS_MIN_CHANGED ?? "0.002");
  const margin = Number(process.env.SHOTS_DYNAMIC_MARGIN ?? "6");
  const pct = (v) => `${(v * 100).toFixed(2)}%`;

  const rows = [];
  for (const name of readdirSync(run1).filter((f) => f.endsWith(".png")).sort()) {
    const fresh = join(run1, name);
    const before = join(docs, name);
    let status = "new", detail = "";
    if (existsSync(before)) {
      const again = existsSync(join(run2, name)) ? read(join(run2, name)) : null;
      const side = join(run1, name.replace(/\.png$/, ".dynamic.json"));
      const rects = existsSync(side) ? JSON.parse(readFileSync(side, "utf8")) : [];
      const r = compare(read(fresh), again, read(before), margin, rects);
      detail = r.note || `${pct(r.changed)} of pixels, ${pct(r.dynamic)} left out as dynamic`;
      status = r.changed > minChanged ? "changed" : "same";
    }
    rows.push({ name, status, detail });
    console.log(`${status.padEnd(8)} ${name}${detail ? `  (${detail})` : ""}`);
    if (apply && status !== "same") copyFileSync(fresh, before);
  }
  const updated = rows.filter((r) => r.status !== "same");
  console.log(`${updated.length} of ${rows.length} screenshots changed or new (threshold ${pct(minChanged)} of pixels)`);
  if (summary) {
    const lines = updated.map((r) => `| \`${r.name}\` | ${r.status} | ${r.detail} |`);
    writeFileSync(summary, updated.length
      ? `| Screenshot | | Difference |\n|---|---|---|\n${lines.join("\n")}\n\nAn image counts as changed when more than ${pct(minChanged)} of its pixels differ, leaving out those that differ between two runs (times, ids).\n`
      : "");
  }
}
