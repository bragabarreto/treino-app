import express from "express";
import cors from "cors";
import Anthropic from "@anthropic-ai/sdk";
import dotenv from "dotenv";
import { findExerciseMedia } from "../api/_lib/exerciseMedia.js";

dotenv.config();

// Neon DB client (only if DATABASE_URL is set)
let dbClient = null;
async function getDb() {
  if (!process.env.DATABASE_URL) return null;
  if (!dbClient) {
    const { neon } = await import("@neondatabase/serverless");
    dbClient = neon(process.env.DATABASE_URL);
  }
  return dbClient;
}

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors({ origin: process.env.FRONTEND_ORIGIN || "*" }));
app.use(express.json({ limit: "2mb" }));

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── HEALTH CHECK ───────────────────────────────────────────────────────────
app.get("/api/health", (_req, res) => {
  const hasKey = !!process.env.ANTHROPIC_API_KEY;
  res.json({ status: "ok", apiKey: hasKey });
});

// ─── BASIC CLAUDE CALL ──────────────────────────────────────────────────────
app.post("/api/ai", async (req, res) => {
  const { messages, max_tokens = 1500, model = "claude-haiku-4-5-20251001" } = req.body;

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: "Campo 'messages' obrigatório (array)" });
  }

  try {
    const response = await anthropic.messages.create({
      model,
      max_tokens,
      messages,
    });

    const text = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");

    res.json({ text });
  } catch (err) {
    console.error("[/api/ai]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── CLAUDE CALL COM WEB SEARCH (para busca de imagens) ─────────────────────
app.post("/api/ai/search", async (req, res) => {
  const { messages, max_tokens = 1500, model = "claude-haiku-4-5-20251001" } = req.body;

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: "Campo 'messages' obrigatório (array)" });
  }

  try {
    const response = await anthropic.messages.create({
      model,
      max_tokens,
      tools: [{ type: "web_search_20250305", name: "web_search" }],
      messages,
    });

    const text = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");

    res.json({ text });
  } catch (err) {
    console.error("[/api/ai/search]", err.status || "", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── BUSCA DE IMAGENS E VÍDEOS — módulo compartilhado (api/_lib/exerciseMedia.js) ──
app.post("/api/images/exercise", async (req, res) => {
  const { exName, muscles = [], category = "" } = req.body;
  if (!exName) return res.status(400).json({ error: "Campo 'exName' obrigatório" });
  try {
    const out = await findExerciseMedia(anthropic, { exName, muscles, category });
    console.log(`[/api/images/exercise] ${exName}: ${out.images.length} imagens, ${out.videos.length} vídeos${out.validated ? " (validados)" : ""}${out.warning ? ` — ${out.warning}` : ""}`);
    res.json(out);
  } catch (err) {
    console.error("[/api/images/exercise]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Helper: extrair grupos musculares de um treino ────────────────────────
function extractMuscleGroups(treino, exerciseDb) {
  if (!treino?.blocos) return "não definido";
  const muscles = new Set();
  treino.blocos.forEach(bl => {
    bl.exercises.forEach(ex => {
      const dbEntry = exerciseDb?.[ex.id];
      if (dbEntry?.muscles) dbEntry.muscles.forEach(m => muscles.add(m));
    });
  });
  return [...muscles].join(", ") || "não identificado";
}

// ─── ATUALIZAÇÃO DE TREINOS COM IA ──────────────────────────────────────────
app.post("/api/treinos/update", async (req, res) => {
  const { currentTreinos, feedback, exerciseDb, model = "claude-sonnet-4-6" } = req.body;

  if (!currentTreinos || !exerciseDb) {
    return res.status(400).json({ error: "Campos 'currentTreinos' e 'exerciseDb' obrigatórios" });
  }

  const availableExercises = Object.entries(exerciseDb)
    .map(([id, ex]) => `${id}: ${ex.name} (${ex.category}, ${(ex.muscles || []).join(", ")})`)
    .join("\n");

  const musculosPA = extractMuscleGroups(currentTreinos.PA, exerciseDb);
  const musculosPB = extractMuscleGroups(currentTreinos.PB, exerciseDb);

  const prompt = `Você é um personal trainer especialista em periodização e planejamento de treinos.

TREINOS ATUAIS (JSON):
${JSON.stringify(currentTreinos, null, 2)}

EXERCÍCIOS DISPONÍVEIS NO BANCO:
${availableExercises}

SOLICITAÇÃO DO USUÁRIO:
${feedback || "Otimize os treinos mantendo o volume e progressão adequados."}

MÚSCULOS JÁ TRABALHADOS PELO PERSONAL (EVITAR EM A/B):
- Personal A (PA): ${musculosPA}
- Personal B (PB): ${musculosPB}

INSTRUÇÕES:
- Retorne APENAS o JSON dos treinos atualizados, no mesmo formato do input
- Atualize SOMENTE os treinos A e B (avulsos). NUNCA altere PA ou PB (são treinos fixos do personal trainer)
- REGRA CRÍTICA: Os treinos A e B devem trabalhar grupos musculares DIFERENTES e COMPLEMENTARES aos de PA e PB
- Analise os músculos listados acima de PA e PB e NÃO os repita como foco primário em A e B
- Priorize grupos sub-trabalhados pelo personal: isquiotibiais, panturrilha, core anti-rotação, deltóide posterior, mobilidade
- A e B devem ser diferentes entre si — jamais repita o mesmo grupo muscular primário nos dois
- Cada treino deve ter 3 blocos com 3 exercícios cada
- Mantenha a estrutura de blocos (blocos com nome e exercises)
- Cada exercise tem: id (do banco de exercícios), s (séries, string), r (repetições, string)
- Use IDs exatos do banco de exercícios fornecido
- Incorpore o feedback do usuário, especialmente dificuldades e necessidades reportadas
- Justifique brevemente as mudanças em um campo "justificativa" no JSON retornado
- Não inclua markdown, apenas JSON puro

Formato de resposta:
{
  "justificativa": "Explicação das mudanças...",
  "treinos": { ... mesmo formato de ALL_TREINOS ... }
}`;

  try {
    const response = await anthropic.messages.create({
      model,
      max_tokens: 4000,
      messages: [{ role: "user", content: prompt }],
    });

    const txt = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");

    const s = txt.indexOf("{");
    const e = txt.lastIndexOf("}");
    if (s === -1) return res.json({ text: txt, parsed: null });

    try {
      const parsed = JSON.parse(txt.slice(s, e + 1));
      res.json({ text: txt, parsed });
    } catch {
      res.json({ text: txt, parsed: null });
    }
  } catch (err) {
    console.error("[/api/treinos/update]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── TREINO EXTRA AD-HOC ────────────────────────────────────────────────────
app.post("/api/treinos/extra", async (req, res) => {
  const { request, currentTreinos, exerciseDb, model = "claude-sonnet-4-6" } = req.body;

  if (!request || !exerciseDb) {
    return res.status(400).json({ error: "Campos 'request' e 'exerciseDb' obrigatórios" });
  }

  const availableExercises = Object.entries(exerciseDb)
    .map(([id, ex]) => `${id}: ${ex.name} (${ex.category}, ${(ex.muscles || []).join(", ")})`)
    .join("\n");

  function summarizeTreino(treino) {
    if (!treino?.blocos) return "não definido";
    return treino.blocos.map(bl =>
      `${bl.nome}: ${bl.exercises.map(ex => ex.id).join(", ")}`
    ).join(" | ");
  }

  const dias = ["Domingo","Segunda","Terça","Quarta","Quinta","Sexta","Sábado"];
  const hoje = dias[new Date().getDay()];

  const prompt = `Você é um personal trainer especialista.

O usuário quer fazer um TREINO EXTRA hoje (${hoje}), além dos treinos regulares.

PEDIDO DO USUÁRIO: ${request}

TREINOS REGULARES DO USUÁRIO (para EVITAR sobreposição):
- Treino A (Segunda): ${summarizeTreino(currentTreinos?.A)}
- Treino B (Quarta): ${summarizeTreino(currentTreinos?.B)}
- Personal A (Ter/Sex): ${summarizeTreino(currentTreinos?.PA)}
- Personal B (Ter/Sex): ${summarizeTreino(currentTreinos?.PB)}

EXERCÍCIOS DISPONÍVEIS NO BANCO:
${availableExercises}

INSTRUÇÕES:
- Crie um treino específico para o pedido do usuário
- O treino deve ter 2-3 blocos com 2-3 exercícios cada (treino mais curto que os regulares)
- EVITE repetir exercícios que já estão nos treinos regulares acima
- Priorize exercícios do banco disponível. Use IDs exatos.
- Se o pedido for vago, crie algo equilibrado focando grupos sub-trabalhados
- Adapte volume (séries/reps) ao tipo de treino pedido

Retorne APENAS JSON puro, sem markdown:
{
  "label": "Treino Extra — [descrição curta]",
  "color": "#f59e0b",
  "dia": "${hoje}",
  "blocos": [
    {"nome": "Bloco I — ...", "exercises": [{"id": "exercicio-id", "s": "3", "r": "12"}]}
  ],
  "justificativa": "Breve explicação de por que estes exercícios foram escolhidos"
}`;

  try {
    const response = await anthropic.messages.create({
      model,
      max_tokens: 3000,
      messages: [{ role: "user", content: prompt }],
    });

    const txt = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");

    const s = txt.indexOf("{");
    const e = txt.lastIndexOf("}");
    if (s === -1) return res.json({ text: txt, parsed: null });

    try {
      const parsed = JSON.parse(txt.slice(s, e + 1));
      res.json({ text: txt, parsed });
    } catch {
      res.json({ text: txt, parsed: null });
    }
  } catch (err) {
    console.error("[/api/treinos/extra]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── PARSE DE TREINO DO PERSONAL (foto ou texto) ─────────────────────────────
// Devolve os nomes exatamente como na ficha; o matching com o banco é no frontend.
app.post("/api/treinos/parse-personal", async (req, res) => {
  const { image, text } = req.body;
  if (!image && !text) return res.status(400).json({ error: "image ou text obrigatório" });

  const textPrompt = `Analise o treino abaixo (ficha de personal trainer) e extraia sua estrutura completa em JSON.
${text ? `\nTEXTO DO TREINO:\n${text}\n` : ""}
INSTRUÇÕES:
- Identifique label (nome do treino), dia(s) da semana e blocos com exercícios, na ordem em que aparecem
- Para cada exercício, "name" deve ser o nome EXATAMENTE como está escrito na ficha (corrija apenas erros óbvios de OCR). NÃO substitua por sinônimos nem por nomes "padronizados"
- Inclua variações relevantes no nome (ex: "unilateral", "no smith", "com halteres", "isométrico") quando constarem na ficha
- Séries/reps: use os valores da ficha; se ausentes, "3" e "10-12". Tempo/isometria vai em "r" (ex: "30s")
- Se não houver blocos explícitos, use um único bloco "Bloco I"

Retorne APENAS JSON válido (sem texto extra):
{"label":"Nome do Treino","dia":"Ter/Sex","blocos":[{"nome":"Bloco I — Descrição","exercises":[{"name":"Nome como na ficha","s":"3","r":"12"}]}]}`;

  const messageContent = image
    ? [
        { type: "image", source: { type: "base64", media_type: image.split(";")[0].split(":")[1], data: image.split(",")[1] } },
        { type: "text", text: textPrompt }
      ]
    : textPrompt;

  try {
    const r = await anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 3000, messages: [{ role: "user", content: messageContent }] });
    const txt = r.content.filter(b => b.type === "text").map(b => b.text).join("");
    const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
    if (s === -1) return res.json({ text: txt, parsed: null });
    try { return res.json({ text: txt, parsed: JSON.parse(txt.slice(s, e + 1)) }); }
    catch { return res.json({ text: txt, parsed: null }); }
  } catch (err) {
    console.error("[/api/treinos/parse-personal]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── CALENDAR — GET /api/calendar ────────────────────────────────────────────
app.get("/api/calendar", async (_req, res) => {
  const sql = await getDb();
  if (!sql) return res.json({ marks: {}, offline: true });
  try {
    const rows = await sql`SELECT date_key, marks FROM calendar_marks WHERE user_id = 'default'`;
    const marks = {};
    rows.forEach(r => { marks[r.date_key] = r.marks; });
    res.json({ marks });
  } catch(e) {
    console.error("[/api/calendar GET]", e.message);
    res.json({ marks: {}, error: e.message });
  }
});

// ─── CALENDAR — POST /api/calendar/mark ──────────────────────────────────────
app.post("/api/calendar/mark", async (req, res) => {
  const { dateKey, marks } = req.body;
  if (!dateKey) return res.status(400).json({ error: "dateKey obrigatório" });
  const sql = await getDb();
  if (!sql) return res.json({ ok: true, offline: true });
  try {
    if (!marks || marks.length === 0) {
      await sql`DELETE FROM calendar_marks WHERE user_id = 'default' AND date_key = ${dateKey}`;
    } else {
      await sql`INSERT INTO calendar_marks (user_id, date_key, marks) VALUES ('default', ${dateKey}, ${marks})
        ON CONFLICT (user_id, date_key) DO UPDATE SET marks = ${marks}, updated_at = NOW()`;
    }
    res.json({ ok: true });
  } catch(e) {
    console.error("[/api/calendar/mark]", e.message);
    res.json({ ok: false, error: e.message });
  }
});


// ─── USER DATA — GET /api/user-data ──────────────────────────────────────────
// Carrega todos os dados do usuário do banco
app.get("/api/user-data", async (_req, res) => {
  const sql = await getDb();
  if (!sql) return res.json({ data: {}, offline: true });
  try {
    const rows = await sql`SELECT data_key, data_value FROM user_data WHERE user_id = 'default'`;
    const data = {};
    rows.forEach(r => { data[r.data_key] = r.data_value; });
    res.json({ data });
  } catch (e) {
    console.error("[/api/user-data GET]", e.message);
    res.json({ data: {}, error: e.message });
  }
});

// ─── USER DATA — POST /api/user-data ─────────────────────────────────────────
// Salva/atualiza um dado do usuário no banco (upsert)
app.post("/api/user-data", async (req, res) => {
  const { key, value } = req.body;
  if (!key) return res.status(400).json({ error: "Campo key obrigatório" });
  const sql = await getDb();
  if (!sql) return res.json({ ok: true, offline: true });
  try {
    const jsonValue = JSON.stringify(value);
    await sql`
      INSERT INTO user_data (user_id, data_key, data_value)
      VALUES ('default', ${key}, ${jsonValue}::jsonb)
      ON CONFLICT (user_id, data_key)
      DO UPDATE SET data_value = ${jsonValue}::jsonb, updated_at = NOW()
    `;
    res.json({ ok: true });
  } catch (e) {
    console.error("[/api/user-data POST]", e.message);
    res.json({ ok: false, error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`✅ Backend rodando em http://localhost:${PORT}`);
  console.log(`   API Key configurada: ${!!process.env.ANTHROPIC_API_KEY}`);
  console.log(`   Neon DB configurado: ${!!process.env.DATABASE_URL}`);
});
