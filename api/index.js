// Vercel Serverless Function — todas as rotas /api/*
import Anthropic from "@anthropic-ai/sdk";
import { findExerciseMedia } from "./_lib/exerciseMedia.js";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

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

function json(res, data, status = 200) {
  res.status(status).json(data);
}

export default async function handler(req, res) {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  const path = req.url.replace(/^\/api/, "").split("?")[0];

  // ─── GET /api/health ────────────────────────────────────────────────────
  if (req.method === "GET" && path === "/health") {
    return json(res, { status: "ok", apiKey: !!process.env.ANTHROPIC_API_KEY });
  }

  // ─── POST /api/ai ────────────────────────────────────────────────────────
  if (req.method === "POST" && path === "/ai") {
    const { messages, max_tokens = 1500, model = "claude-haiku-4-5-20251001" } = req.body;
    if (!messages) return json(res, { error: "messages obrigatório" }, 400);
    try {
      const r = await anthropic.messages.create({ model, max_tokens, messages });
      const text = r.content.filter(b => b.type === "text").map(b => b.text).join("");
      return json(res, { text });
    } catch (e) {
      return json(res, { error: e.message }, 500);
    }
  }

  // ─── POST /api/ai/search ─────────────────────────────────────────────────
  if (req.method === "POST" && path === "/ai/search") {
    const { messages, max_tokens = 1500, model = "claude-haiku-4-5-20251001" } = req.body;
    if (!messages) return json(res, { error: "messages obrigatório" }, 400);
    try {
      const r = await anthropic.messages.create({
        model, max_tokens,
        tools: [{ type: "web_search_20250305", name: "web_search" }],
        messages,
      });
      const text = r.content.filter(b => b.type === "text").map(b => b.text).join("");
      return json(res, { text });
    } catch (e) {
      return json(res, { error: e.message }, 500);
    }
  }

  // ─── BUSCA DE IMAGENS E VÍDEOS — módulo compartilhado (api/_lib/exerciseMedia.js) ──
  if (req.method === "POST" && path === "/images/exercise") {
    const { exName, muscles = [], category = "" } = req.body;
    if (!exName) return json(res, { error: "exName obrigatório" }, 400);
    try {
      return json(res, await findExerciseMedia(anthropic, { exName, muscles, category }));
    } catch (e) {
      return json(res, { error: e.message }, 500);
    }
  }

  // ─── POST /api/treinos/update ─────────────────────────────────────────────
  if (req.method === "POST" && path === "/treinos/update") {
    const { currentTreinos, feedback, exerciseDb, model = "claude-sonnet-4-6" } = req.body;
    if (!currentTreinos || !exerciseDb) return json(res, { error: "campos obrigatórios" }, 400);
    const availableExercises = Object.entries(exerciseDb)
      .map(([id, ex]) => `${id}: ${ex.name} (${ex.category}, ${(ex.muscles || []).join(", ")})`)
      .join("\n");

    function extractMuscles(treino) {
      if (!treino?.blocos) return "não definido";
      const m = new Set();
      treino.blocos.forEach(bl => bl.exercises.forEach(ex => {
        const d = exerciseDb?.[ex.id];
        if (d?.muscles) d.muscles.forEach(x => m.add(x));
      }));
      return [...m].join(", ") || "não identificado";
    }

    const prompt = `Você é personal trainer especialista em periodização.

TREINOS ATUAIS (JSON):
${JSON.stringify(currentTreinos, null, 2)}

EXERCÍCIOS DISPONÍVEIS:
${availableExercises}

SOLICITAÇÃO: ${feedback || "Otimize os treinos mantendo volume e progressão adequados."}

MÚSCULOS JÁ TRABALHADOS PELO PERSONAL (EVITAR EM A/B):
- Personal A (PA): ${extractMuscles(currentTreinos.PA)}
- Personal B (PB): ${extractMuscles(currentTreinos.PB)}

INSTRUÇÕES:
- Atualize SOMENTE A e B. NUNCA altere PA ou PB (treinos fixos do personal)
- REGRA CRÍTICA: A e B devem trabalhar grupos musculares DIFERENTES e COMPLEMENTARES aos de PA e PB
- NÃO repita os músculos listados acima como foco primário em A e B
- Priorize grupos sub-trabalhados: isquiotibiais, panturrilha, core anti-rotação, deltóide posterior
- A e B devem ser diferentes entre si
- 3 blocos com 3 exercícios cada, use IDs exatos do banco
- Cada exercise: {id, s (séries string), r (reps string)}
- Incorpore o feedback do usuário

Retorne APENAS JSON:
{"justificativa":"Explicação das mudanças...","treinos":{...mesmo formato...}}`;
    try {
      const r = await anthropic.messages.create({
        model, max_tokens: 4000,
        messages: [{ role: "user", content: prompt }],
      });
      const txt = r.content.filter(b => b.type === "text").map(b => b.text).join("");
      const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
      if (s === -1) return json(res, { text: txt, parsed: null });
      try {
        return json(res, { text: txt, parsed: JSON.parse(txt.slice(s, e + 1)) });
      } catch {
        return json(res, { text: txt, parsed: null });
      }
    } catch (e) {
      return json(res, { error: e.message }, 500);
    }
  }

  // ─── POST /api/treinos/extra ──────────────────────────────────────────────
  if (req.method === "POST" && path === "/treinos/extra") {
    const { request, currentTreinos, exerciseDb, model = "claude-sonnet-4-6" } = req.body;
    if (!request || !exerciseDb) return json(res, { error: "campos obrigatórios" }, 400);

    const availableExercises = Object.entries(exerciseDb)
      .map(([id, ex]) => `${id}: ${ex.name} (${ex.category}, ${(ex.muscles || []).join(", ")})`)
      .join("\n");

    function summarize(treino) {
      if (!treino?.blocos) return "não definido";
      return treino.blocos.map(bl => `${bl.nome}: ${bl.exercises.map(ex => ex.id).join(", ")}`).join(" | ");
    }

    const dias = ["Domingo","Segunda","Terça","Quarta","Quinta","Sexta","Sábado"];
    const hoje = dias[new Date().getDay()];

    const prompt = `Você é um personal trainer especialista.

O usuário quer fazer um TREINO EXTRA hoje (${hoje}), além dos treinos regulares.

PEDIDO DO USUÁRIO: ${request}

TREINOS REGULARES (EVITAR sobreposição):
- A (Seg): ${summarize(currentTreinos?.A)}
- B (Qua): ${summarize(currentTreinos?.B)}
- PA (Ter/Sex): ${summarize(currentTreinos?.PA)}
- PB (Ter/Sex): ${summarize(currentTreinos?.PB)}

EXERCÍCIOS DISPONÍVEIS:
${availableExercises}

INSTRUÇÕES:
- 2-3 blocos, 2-3 exercícios por bloco
- EVITE exercícios dos treinos regulares
- Use IDs exatos do banco
- Adapte ao pedido do usuário

Retorne APENAS JSON:
{"label":"Treino Extra — [desc]","color":"#f59e0b","dia":"${hoje}","blocos":[{"nome":"Bloco I — ...","exercises":[{"id":"id","s":"3","r":"12"}]}],"justificativa":"..."}`;

    try {
      const r = await anthropic.messages.create({ model, max_tokens: 3000, messages: [{ role: "user", content: prompt }] });
      const txt = r.content.filter(b => b.type === "text").map(b => b.text).join("");
      const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
      if (s === -1) return json(res, { text: txt, parsed: null });
      try { return json(res, { text: txt, parsed: JSON.parse(txt.slice(s, e + 1)) }); }
      catch { return json(res, { text: txt, parsed: null }); }
    } catch (e) { return json(res, { error: e.message }, 500); }
  }

  // ─── POST /api/treinos/parse-personal ────────────────────────────────────────
  // Extrai estrutura de treino a partir de foto ou texto (visão AI).
  // NÃO mapeia para o banco: devolve os nomes exatamente como o personal escreveu.
  // O matching com o banco é feito no frontend (lib/exerciseImport.js).
  if (req.method === "POST" && path === "/treinos/parse-personal") {
    const { image, text } = req.body;
    if (!image && !text) return json(res, { error: "image ou text obrigatório" }, 400);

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
      if (s === -1) return json(res, { text: txt, parsed: null });
      try { return json(res, { text: txt, parsed: JSON.parse(txt.slice(s, e + 1)) }); }
      catch { return json(res, { text: txt, parsed: null }); }
    } catch (e) { return json(res, { error: e.message }, 500); }
  }

  // ─── POST /api/treinos/generate-avulsos ──────────────────────────────────────
  // Gera treinos avulsos A/B ou A/B/C com base nos treinos do personal + feedback
  if (req.method === "POST" && path === "/treinos/generate-avulsos") {
    const { personalTreinos, feedback, format = "AB", exerciseDb, model = "claude-sonnet-4-6" } = req.body;
    if (!exerciseDb) return json(res, { error: "exerciseDb obrigatório" }, 400);

    const availableExercises = Object.entries(exerciseDb)
      .map(([id, ex]) => `${id}: ${ex.name} (${ex.category || ""}, ${(ex.muscles || []).join(", ")})`)
      .join("\n");

    function extractMusclesFromTreino(treino) {
      if (!treino?.blocos) return "";
      const m = new Set();
      treino.blocos.forEach(bl => bl.exercises.forEach(ex => {
        const d = exerciseDb?.[ex.id];
        if (d?.muscles) d.muscles.forEach(x => m.add(x));
      }));
      return [...m].join(", ") || "não identificado";
    }

    const personalDetails = Object.entries(personalTreinos || {})
      .map(([key, t]) => `${key} (${t.label}, ${t.dia}): ${extractMusclesFromTreino(t)}`)
      .join("\n");

    const labels = format === "ABC" ? ["A", "B", "C"] : ["A", "B"];
    const COLORS = { A: "#3b82f6", B: "#22c55e", C: "#f59e0b" };
    const DIAS = { A: "Segunda", B: "Quarta", C: "Sexta" };

    const exampleEntry = (l) => `"${l}":{"label":"Treino ${l} — ...","color":"${COLORS[l]}","dia":"${DIAS[l]}","blocos":[{"nome":"Bloco I — ...","exercises":[{"id":"id-exato","s":"3","r":"12"}]}]}`;
    const exampleJson = `{${labels.map(exampleEntry).join(",")}}`;

    const prompt = `Você é personal trainer especialista em periodização. Gere ${labels.length} treinos avulsos complementares.

TREINOS DO PERSONAL (MÚSCULOS JÁ TRABALHADOS — NÃO REPETIR como foco em avulsos):
${personalDetails}

EXERCÍCIOS DISPONÍVEIS:
${availableExercises}

FEEDBACK DO USUÁRIO:
${feedback || "Sem feedback específico — use bom senso esportivo."}

INSTRUÇÕES CRÍTICAS:
- Gere ${labels.length} treinos avulsos (${labels.join(", ")}) que complementem o personal
- REGRA: Cada avulso deve trabalhar grupos musculares DIFERENTES dos listados acima
- Os treinos avulsos devem ser diferentes entre si
- 3 blocos com 3 exercícios cada por treino
- Use APENAS IDs exatos do banco de exercícios acima
- Cada exercise: {id, s (séries string), r (repetições string)}
- Incorpore as preferências e necessidades do feedback

Retorne APENAS JSON válido:
{"justificativa":"Explicação clara das escolhas musculares e de volume...","treinos":${exampleJson}}`;

    try {
      const r = await anthropic.messages.create({ model, max_tokens: 5000, messages: [{ role: "user", content: prompt }] });
      const txt = r.content.filter(b => b.type === "text").map(b => b.text).join("");
      const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
      if (s === -1) return json(res, { text: txt, parsed: null });
      try { return json(res, { text: txt, parsed: JSON.parse(txt.slice(s, e + 1)) }); }
      catch { return json(res, { text: txt, parsed: null }); }
    } catch (e) { return json(res, { error: e.message }, 500); }
  }

  // GET /api/calendar — fetch all marks
  if (req.method === "GET" && path === "/calendar") {
    const sql = await getDb();
    if (!sql) return json(res, { marks: {}, offline: true });
    try {
      const rows = await sql`SELECT date_key, marks FROM calendar_marks WHERE user_id = 'default'`;
      const marks = {};
      rows.forEach(r => { marks[r.date_key] = r.marks; });
      return json(res, { marks });
    } catch(e) {
      return json(res, { marks: {}, error: e.message });
    }
  }

  // POST /api/calendar/mark — save a mark
  if (req.method === "POST" && (path === "/calendar/mark" || path === "/calendar")) {
    const { dateKey, marks } = req.body;
    if (!dateKey) return json(res, { error: "dateKey obrigatório" }, 400);
    const sql = await getDb();
    if (!sql) return json(res, { ok: true, offline: true });
    try {
      if (!marks || marks.length === 0) {
        await sql`DELETE FROM calendar_marks WHERE user_id = 'default' AND date_key = ${dateKey}`;
      } else {
        await sql`INSERT INTO calendar_marks (user_id, date_key, marks) VALUES ('default', ${dateKey}, ${marks})
          ON CONFLICT (user_id, date_key) DO UPDATE SET marks = ${marks}, updated_at = NOW()`;
      }
      return json(res, { ok: true });
    } catch(e) {
      return json(res, { ok: false, error: e.message });
    }
  }

  // GET /api/user-data — carrega todos os dados do usuário
  if (req.method === "GET" && path === "/user-data") {
    const sql = await getDb();
    if (!sql) return json(res, { data: {}, offline: true });
    try {
      const rows = await sql`SELECT data_key, data_value FROM user_data WHERE user_id = 'default'`;
      const data = {};
      rows.forEach(r => { data[r.data_key] = r.data_value; });
      return json(res, { data });
    } catch (e) {
      return json(res, { data: {}, error: e.message });
    }
  }

  // POST /api/user-data — salva/atualiza dado do usuário (upsert)
  if (req.method === "POST" && path === "/user-data") {
    const { key, value } = req.body;
    if (!key) return json(res, { error: "Campo key obrigatório" }, 400);
    const sql = await getDb();
    if (!sql) return json(res, { ok: true, offline: true });
    try {
      const jsonValue = JSON.stringify(value);
      await sql`
        INSERT INTO user_data (user_id, data_key, data_value)
        VALUES ('default', ${key}, ${jsonValue}::jsonb)
        ON CONFLICT (user_id, data_key)
        DO UPDATE SET data_value = ${jsonValue}::jsonb, updated_at = NOW()
      `;
      return json(res, { ok: true });
    } catch (e) {
      return json(res, { ok: false, error: e.message });
    }
  }

  return json(res, { error: "Rota não encontrada" }, 404);
}
