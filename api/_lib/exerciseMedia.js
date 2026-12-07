// ─── BUSCA DE MÍDIA DE EXERCÍCIO (imagens + vídeos) ──────────────────────────
// Módulo compartilhado por api/index.js (Vercel) e backend/server.js (dev local),
// para os dois ambientes terem exatamente o mesmo comportamento.
//
// Pipeline:
//  1. Claude Haiku gera terminologia (nome BR, nome EN, sinônimos, consultas)
//  2. YouTube Data API: consulta PT-BR (regionCode=BR) + consulta EN
//  3. Claude Haiku pontua cada vídeo (0-10) quanto a mostrar ESTE exercício; descarta os fracos
//  4. Vídeos aprovados são verificados via YouTube oEmbed (ID real e incorporável)
//  5. Imagens = quadros reais dos vídeos aprovados. Para cada vídeo, tenta os storyboards do
//     YouTube (até 12 quadros ao longo do vídeo, ver storyboards.js); sem storyboard utilizável,
//     usa os 3 frames fixos (hq1/hq2/hq3 a 25/50/75%). Claude Haiku (visão) olha cada quadro e
//     só aprova os que mostram o exercício sendo EXECUTADO, classificando a fase
//     (início/meio/fim) para montar a sequência da execução; a capa entra por último
//
// Por que não há busca de imagens no Google: a Custom Search JSON API foi fechada a novos
// clientes (projetos sem uso prévio recebem 403 "This project does not have the access...")
// e será desligada em 01/01/2027. Os frames do YouTube são gratuitos, sem chave e, por virem
// de vídeos já validados, mostram o exercício certo.
//
// Requer: GOOGLE_API_KEY com a YouTube Data API v3 ativada. Sem ela devolve vazio com aviso.

import { extractStoryboardCells } from "./storyboards.js";

const MIN_VIDEO_SCORE = 7;
const RELAXED_SCORE = 5;
const FRAMES_PER_VIDEO = 3;   // quantos vídeos aprovados têm quadros avaliados
const MAX_FRAMES_PER_VIDEO = 4; // quadros aprovados mantidos por vídeo (melhor de cada fase + extras)
const MIN_FRAME_SCORE = 8;    // frame precisa mostrar claramente a execução
const MIN_FRAME_RELAXED = 7;  // usado só se sobrarem menos de 3 frames

function parseJson(txt) {
  const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
  if (s === -1) return null;
  try { return JSON.parse(txt.slice(s, e + 1)); } catch { return null; }
}

// A API do YouTube devolve títulos com entidades HTML (&amp;, &#39;)
const decodeEntities = (t) => String(t || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

async function fetchJson(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { const d = await r.json(); if (d?.error?.message) msg += `: ${d.error.message}`; } catch {}
    throw new Error(msg);
  }
  return r.json();
}

async function withTimeout(promise, ms, fallback) {
  let t;
  const timeout = new Promise(res => { t = setTimeout(() => res(fallback), ms); });
  try { return await Promise.race([promise, timeout]); } finally { clearTimeout(t); }
}

// 1. Terminologia
async function generateTerms(anthropic, { exName, muscles, category }) {
  const fallback = {
    nomeBR: exName, nomeEN: exName, sinonimos: [],
    termosImagem: [`${exName} execução musculação`, `${exName} como fazer`],
    youtubePT: `como fazer ${exName} execução correta`, youtubeEN: `${exName} exercise proper form`,
  };
  try {
    const r = await anthropic.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 400,
      messages: [{ role: "user", content: `Você é especialista em musculação, fisioterapia esportiva e treinamento funcional.

Exercício: "${exName}"
Músculos: ${(muscles || []).slice(0, 4).join(", ") || "não informado"}
Categoria: ${category || "não informada"}

Gere a terminologia para encontrar FOTOS e VÍDEOS que mostrem EXATAMENTE este exercício (não variações diferentes).

Retorne APENAS JSON válido:
{
  "nomeBR": "nome como é chamado nas academias brasileiras",
  "nomeEN": "nome padrão em inglês (ex: 'Copenhagen plank', 'Romanian deadlift')",
  "sinonimos": ["até 3 outros nomes usados para o MESMO exercício, PT ou EN"],
  "termosImagem": ["nomeBR execução", "nomeEN exercise"],
  "youtubePT": "como fazer nomeBR execução correta",
  "youtubeEN": "nomeEN exercise how to proper form"
}` }],
    });
    const p = parseJson(r.content.filter(b => b.type === "text").map(b => b.text).join(""));
    if (!p) return fallback;
    return {
      nomeBR: p.nomeBR || exName,
      nomeEN: p.nomeEN || exName,
      sinonimos: Array.isArray(p.sinonimos) ? p.sinonimos.filter(Boolean).slice(0, 3) : [],
      termosImagem: Array.isArray(p.termosImagem) && p.termosImagem.length ? p.termosImagem : fallback.termosImagem,
      youtubePT: p.youtubePT || fallback.youtubePT,
      youtubeEN: p.youtubeEN || fallback.youtubeEN,
    };
  } catch { return fallback; }
}

// 2. YouTube
async function searchYouTube(key, query, { region = true, max = 10, errors } = {}) {
  const url = `https://www.googleapis.com/youtube/v3/search?key=${key}&q=${encodeURIComponent(query)}&type=video&part=snippet&maxResults=${max}&videoEmbeddable=true&order=relevance`
    + (region ? "&relevanceLanguage=pt&regionCode=BR" : "");
  try {
    const d = await fetchJson(url);
    return (d.items || []).filter(i => i.id?.videoId).map(i => ({
      videoId: i.id.videoId,
      title: decodeEntities(i.snippet?.title),
      channel: decodeEntities(i.snippet?.channelTitle),
      thumb: i.snippet?.thumbnails?.medium?.url || i.snippet?.thumbnails?.default?.url || `https://img.youtube.com/vi/${i.id.videoId}/hqdefault.jpg`,
    }));
  } catch (e) { errors?.push(`YouTube: ${e.message}`); return []; }
}

// 3. Validação de correspondência via Claude
async function scoreCandidates(anthropic, ex, terms, videos) {
  if (!videos.length) return null;
  const vList = videos.map((v, i) => `V${i + 1}: "${v.title}" — canal: ${v.channel}`).join("\n");
  try {
    const r = await anthropic.messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1200,
      messages: [{ role: "user", content: `Você é especialista em musculação e vai AUDITAR resultados de busca.

EXERCÍCIO ALVO: "${ex.exName}"
Nome BR: ${terms.nomeBR} | Nome EN: ${terms.nomeEN} | Sinônimos: ${terms.sinonimos.join(", ") || "—"}
Músculos: ${(ex.muscles || []).join(", ") || "—"} | Categoria: ${ex.category || "—"}

Para cada candidato, dê uma nota de 0 a 10 para a probabilidade de ele mostrar EXATAMENTE este exercício:
- 9-10: título/descrição é claramente este exercício (mesmo movimento, mesmo equipamento ou equipamento equivalente)
- 7-8: é este exercício, mas em compilação curta ou com pequena variação de pegada/ângulo
- 4-6: variação diferente do mesmo movimento (ex: outro equipamento que muda o exercício), ou lista genérica "X exercícios para..."
- 0-3: outro exercício, mesmo que trabalhe o mesmo músculo; conteúdo genérico de treino; não relacionado

VÍDEOS:
${vList}

Retorne APENAS JSON válido com todas as chaves, ex: {"V1":9,"V2":3}` }],
    });
    return parseJson(r.content.filter(b => b.type === "text").map(b => b.text).join(""));
  } catch { return null; }
}

// 4. Verificação de vídeo via oEmbed (ID real + incorporável)
// Rejeita só quando o YouTube responde explicitamente que o vídeo não existe/não é incorporável
// (401/404). Erro de rede ou timeout não derruba um vídeo que a API de busca acabou de devolver.
async function verifyVideo(videoId) {
  const url = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
  return withTimeout(fetch(url).then(r => r.ok || r.status >= 500).catch(() => true), 4000, true);
}

// 5. Validação visual dos frames: mostra a EXECUÇÃO do exercício? Em que fase?
async function scoreFrames(anthropic, ex, terms, frames) {
  if (!frames.length) return null;
  const content = [];
  frames.forEach((f, i) => {
    content.push({ type: "text", text: `F${i + 1} (vídeo: "${f.videoTitle.slice(0, 60)}"${f.t !== undefined ? `, ${f.t}s` : ""})` });
    content.push({ type: "image", source: f.jpeg
      ? { type: "base64", media_type: "image/jpeg", data: f.jpeg.toString("base64") }
      : { type: "url", url: f.url } });
  });
  content.push({ type: "text", text: `Você é especialista em musculação. As imagens acima são quadros de vídeos sobre o exercício alvo.

EXERCÍCIO ALVO: "${ex.exName}" (${terms.nomeBR} / ${terms.nomeEN}). Músculos: ${(ex.muscles || []).join(", ") || "—"}.

Para cada quadro F1..F${frames.length}, avalie:
- "nota" de 0 a 10: o quadro mostra uma pessoa EXECUTANDO este exercício específico? (10 = execução nítida e inequívoca; 5 = posição ambígua ou exercício parecido; 0-2 = pessoa falando/parada, tela de título, texto, outro exercício, academia vazia)
- "fase": "inicio" (posição inicial/alongada), "meio" (transição), "fim" (contração/posição final) ou "nenhuma" se não há execução

Retorne APENAS JSON válido com todas as chaves: {"F1":{"nota":9,"fase":"inicio"},"F2":{"nota":2,"fase":"nenhuma"}}` });
  try {
    const r = await anthropic.messages.create({ model: "claude-haiku-4-5-20251001", max_tokens: 800, messages: [{ role: "user", content }] });
    return parseJson(r.content.filter(b => b.type === "text").map(b => b.text).join(""));
  } catch { return null; }
}

function dedupeBy(arr, keyFn) {
  const seen = new Set();
  return arr.filter(x => { const k = keyFn(x); if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * Busca mídia para um exercício.
 * @returns {{ images: object[], videos: object[], urls: object[], terms: string[], nomeBR: string, validated: boolean, warning?: string }}
 */
export async function findExerciseMedia(anthropic, { exName, muscles = [], category = "" }, env = process.env) {
  const GKEY = env.GOOGLE_API_KEY;
  if (!GKEY) return { images: [], videos: [], urls: [], terms: [], nomeBR: exName, validated: false, warning: "GOOGLE_API_KEY não configurada" };

  const ex = { exName, muscles, category };
  const terms = await generateTerms(anthropic, ex);
  const errors = []; // erros da API do YouTube, expostos em `warning`

  // 2. YouTube em PT-BR e EN, em paralelo
  const [ytPT, ytEN] = await Promise.all([
    searchYouTube(GKEY, terms.youtubePT, { region: true, max: 10, errors }),
    searchYouTube(GKEY, terms.youtubeEN, { region: false, max: 8, errors }),
  ]);
  let videos = dedupeBy([...ytPT, ...ytEN], v => v.videoId);

  // 3. Pontuação
  const scores = await scoreCandidates(anthropic, ex, terms, videos);
  let validated = false;
  if (scores) {
    validated = true;
    const vScored = videos.map((v, i) => ({ ...v, score: Number(scores[`V${i + 1}`] ?? 0) }));
    let vOk = vScored.filter(v => v.score >= MIN_VIDEO_SCORE);
    if (vOk.length < 2) vOk = vScored.filter(v => v.score >= RELAXED_SCORE);
    // Em empate de nota, vídeos normais antes de Shorts (tutoriais mais completos, frames melhores)
    const isShort = v => /#shorts?\b/i.test(v.title);
    videos = vOk.sort((a, b) => (b.score - a.score) || (isShort(a) - isShort(b)));
  }

  // 4. oEmbed nos melhores vídeos
  const top = videos.slice(0, 6);
  const checks = await Promise.all(top.map(v => verifyVideo(v.videoId)));
  videos = top.filter((_, i) => checks[i]);

  // 5. Imagens: quadros dos melhores vídeos (storyboards ou frames fixos), validados por visão, + capas
  const PHASE_ORDER = { inicio: 0, meio: 1, fim: 2 };
  const topVideos = videos.slice(0, FRAMES_PER_VIDEO);
  const hqFrame = (v, name, label) => ({
    url: `https://img.youtube.com/vi/${v.videoId}/${name}.jpg`, source: "YouTube",
    videoTitle: v.title, score: v.score, videoId: v.videoId, label,
  });
  const storyboards = await Promise.all(topVideos.map(v => extractStoryboardCells(v.videoId)));
  let candidates = topVideos.flatMap((v, vi) => storyboards[vi]
    ? storyboards[vi].map(c => ({ jpeg: c.jpeg, t: c.t, source: "YouTube (storyboard)", videoTitle: v.title, score: v.score, videoId: v.videoId }))
    : ["hq1", "hq2", "hq3"].map((n, k) => hqFrame(v, n, `frame ${k + 1}`)));
  let framesValidated = false;
  const fScores = await scoreFrames(anthropic, ex, terms, candidates);
  if (fScores) {
    framesValidated = true;
    const scored = candidates.map((f, i) => {
      const r = fScores[`F${i + 1}`] || {};
      const fase = PHASE_ORDER[r.fase] !== undefined ? r.fase : null;
      return { ...f, frameScore: Number(r.nota ?? 0), fase };
    });
    let kept = scored.filter(f => f.frameScore >= MIN_FRAME_SCORE);
    if (kept.length < 3) kept = scored.filter(f => f.frameScore >= MIN_FRAME_RELAXED);
    // Por vídeo: o melhor quadro de cada fase, depois os melhores restantes, até MAX_FRAMES_PER_VIDEO
    candidates = topVideos.flatMap(v => {
      const mine = kept.filter(f => f.videoId === v.videoId).sort((a, b) => b.frameScore - a.frameScore);
      const pick = [];
      for (const fase of ["inicio", "meio", "fim"]) { const f = mine.find(x => x.fase === fase && !pick.includes(x)); if (f) pick.push(f); }
      for (const f of mine) { if (pick.length >= MAX_FRAMES_PER_VIDEO) break; if (!pick.includes(f)) pick.push(f); }
      // Sequência da execução: início → meio → fim; empate pelo tempo no vídeo
      return pick.sort((a, b) => ((PHASE_ORDER[a.fase] ?? 1) - (PHASE_ORDER[b.fase] ?? 1)) || ((a.t ?? 0) - (b.t ?? 0)));
    });
  } else {
    candidates = candidates.filter(f => !f.jpeg).slice(0, 9); // sem visão: só frames fixos (URLs)
  }
  const toImage = (f) => {
    const url = f.jpeg ? `data:image/jpeg;base64,${f.jpeg.toString("base64")}` : f.url;
    const label = f.fase || f.label || "";
    return { url, thumb: url, source: f.source, title: `${f.videoTitle}${label ? ` (${label})` : ""}`, score: f.score, videoId: f.videoId,
      ...(f.frameScore !== undefined && { frameScore: f.frameScore }), ...(f.fase && { fase: f.fase }), ...(f.t !== undefined && { t: f.t }) };
  };
  const images = dedupeBy([
    ...candidates.map(toImage),
    ...videos.map(v => toImage({ ...hqFrame(v, "hqdefault", "capa") })),
  ], i => i.url).slice(0, 12);
  const storyboardCount = storyboards.filter(Boolean).length;

  return {
    images,
    videos,
    urls: images.slice(0, 6).map(i => ({ url: i.url, thumb: i.thumb, source: i.source })),
    terms: [terms.nomeBR, terms.nomeEN, ...terms.sinonimos],
    nomeBR: terms.nomeBR,
    validated,
    framesValidated,
    storyboards: storyboardCount,
    ...(errors.length ? { warning: [...new Set(errors)].join(" | ") } : {}),
  };
}

// Exposto apenas para testes
export const _internals = { generateTerms, scoreCandidates, scoreFrames, verifyVideo };
