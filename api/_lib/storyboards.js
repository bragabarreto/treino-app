// ─── STORYBOARDS DO YOUTUBE ───────────────────────────────────────────────────
// As miniaturas da barra de progresso do YouTube: dezenas de quadros por vídeo, em
// folhas (mosaicos) WebP. Não há API oficial: o "spec" vem embutido na página do vídeo.
// Usado para achar os momentos de EXECUÇÃO em tutoriais longos, onde os 3 frames fixos
// (hq1/hq2/hq3) costumam cair em trechos de fala. Qualquer falha → null (fallback).

import sharp from "sharp";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
const MIN_CELL_WIDTH = 100; // abaixo disso (Shorts: 50x90) os frames fixos são melhores

function withTimeout(promise, ms, fallback) {
  let t;
  const timeout = new Promise(res => { t = setTimeout(() => res(fallback), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// Lê o spec de storyboard da página do vídeo e escolhe o melhor nível utilizável
export async function getStoryboard(videoId) {
  const r = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1" },
  });
  if (!r.ok) return null;
  const html = await r.text();
  const m = html.match(/"playerStoryboardSpecRenderer":\{"spec":"([^"]+)"/);
  if (!m) return null;
  const [base, ...levels] = m[1].replace(/\\u0026/g, "&").split("|");
  let best = null;
  levels.forEach((l, li) => {
    const [w, h, count, cols, rows, interval, name, sigh] = l.split("#");
    const lv = { li, w: +w, h: +h, count: +count, cols: +cols, rows: +rows, interval: +interval, name, sigh };
    if (lv.interval > 0 && lv.w >= MIN_CELL_WIDTH && lv.count > 3) best = lv; // níveis vêm do menor para o maior
  });
  if (!best) return null;
  const perSheet = best.cols * best.rows;
  const sheetUrl = (n) => base.replace("$L", best.li).replace("$N", best.name).replace("$M", n) + "&sigh=" + best.sigh;
  return { videoId, ...best, perSheet, sheets: Math.ceil(best.count / perSheet), sheetUrl };
}

// Recorta até maxCells quadros distribuídos ao longo do vídeo. Retorna [{ t, jpeg }] ou null.
export async function extractStoryboardCells(videoId, { maxCells = 12, timeoutMs = 8000 } = {}) {
  return withTimeout((async () => {
    const sb = await getStoryboard(videoId);
    if (!sb) return null;
    // Amostra uniforme, pulando o primeiro e o último quadro (vinheta/encerramento)
    const first = 1, last = sb.count - 2;
    const n = Math.min(maxCells, last - first + 1);
    const idxs = [...new Set(Array.from({ length: n }, (_, k) => Math.round(first + (k * (last - first)) / Math.max(1, n - 1))))];
    const sheetIdxs = [...new Set(idxs.map(i => Math.floor(i / sb.perSheet)))];
    const sheets = {};
    await Promise.all(sheetIdxs.map(async (s) => {
      try {
        const rs = await fetch(sb.sheetUrl(s), { headers: { "User-Agent": UA } });
        if (rs.ok) sheets[s] = Buffer.from(await rs.arrayBuffer());
      } catch {}
    }));
    const cells = [];
    for (const i of idxs) {
      const s = Math.floor(i / sb.perSheet), k = i % sb.perSheet;
      const buf = sheets[s];
      if (!buf) continue;
      const left = (k % sb.cols) * sb.w, top = Math.floor(k / sb.cols) * sb.h;
      try {
        const jpeg = await sharp(buf).extract({ left, top, width: sb.w, height: sb.h }).jpeg({ quality: 82 }).toBuffer();
        cells.push({ t: Math.round((i * sb.interval) / 1000), jpeg, w: sb.w, h: sb.h });
      } catch {}
    }
    return cells.length ? cells : null;
  })(), timeoutMs, null).catch(() => null);
}
