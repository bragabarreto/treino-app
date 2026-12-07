// ─── IMPORTAÇÃO DE TREINO DO PERSONAL ────────────────────────────────────────
// 1) matchExercise: compara o nome escrito pelo personal com o banco de exercícios
//    de forma determinística. Só casa automaticamente com coincidência quase total;
//    casos intermediários viram "dúvida" (o usuário decide); o resto é "novo".
// 2) createExerciseWithAI: pesquisa o exercício via IA (web search) e busca
//    vídeo/imagens para incluí-lo no banco.

import { callAIWithSearch, searchExerciseMedia } from "./api";
import { slugify } from "./helpers";

const STOP = new Set(["com","de","da","do","das","dos","na","no","nas","nos","em","e","a","o","as","os","para","um","uma","the","with","on","in","ao","à"]);
// Sinônimos de equipamento (após singularização)
// Inclui abreviações comuns em fichas de personal: H = halteres, W = barra EZ,
// unil. = unilateral, graviton = gravitron, abdutora/adutora = abdução/adução, OHS = overhead squat
const ALIAS = {
  haltere:"halter", dumbbell:"halter", h:"halter", polia:"cabo", pulley:"cabo", machine:"maquina", barbell:"barra",
  kb:"kettlebell", elastico:"banda", miniband:"banda", w:"ez", unil:"unilateral", bil:"bilateral", alt:"alternado",
  graviton:"gravitron", abdutora:"abducao", adutora:"aducao", climber:"alpinista", ohs:"overhead",
};

export function normalizeTokens(str) {
  return String(str || "")
    .toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/\b([a-z])\.(?=\s*[a-z]\b)/g, "$1")   // siglas com ponto: "o.h.s" → "ohs", "p.n" → "pn"
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(t => t && !STOP.has(t))
    .map(t => (t.length > 3 && t.endsWith("s") ? t.slice(0, -1) : t))
    .map(t => ALIAS[t] || t)
    .filter(t => t.length > 1);                     // letras soltas sem significado ("p", "n") são ruído
}

function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return (2 * inter) / (a.size + b.size);
}

function bigrams(tokens) {
  const s = tokens.join(" ");
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

function similarity(tokA, tokB) {
  const td = dice(new Set(tokA), new Set(tokB));
  const bd = dice(bigrams(tokA), bigrams(tokB));
  return 0.6 * td + 0.4 * bd;
}

// Variantes do nome do banco: completo, com equipamento, sem parêntese, só o parêntese, e o id
function dbVariants(id, ex) {
  const name = ex?.name || "";
  const out = [name, id.replace(/-/g, " ")];
  if (ex?.equipment) out.push(`${name} ${ex.equipment}`);
  const noParen = name.replace(/\([^)]*\)/g, " ").trim();
  if (noParen && noParen !== name) out.push(noParen);
  const paren = name.match(/\(([^)]*)\)/);
  if (paren) out.push(paren[1]);
  name.split("/").forEach(p => { if (p.trim() && p.trim() !== name) out.push(p.trim()); });
  return out;
}

export const MATCH_AUTO = 0.85;   // coincidência quase total
export const MATCH_DOUBT = 0.4;   // abaixo disso: exercício novo

export function matchExercise(rawName, exDb) {
  const tokIn = normalizeTokens(rawName);
  const scored = Object.entries(exDb || {})
    .map(([id, ex]) => {
      const score = Math.max(...dbVariants(id, ex).map(v => similarity(tokIn, normalizeTokens(v))));
      return { id, name: ex.name || id, score };
    })
    .filter(c => c.score >= 0.25)
    .sort((a, b) => b.score - a.score);

  const candidates = scored.slice(0, 4);
  const best = candidates[0];
  const second = candidates[1];

  if (!best || best.score < MATCH_DOUBT) return { status: "new", candidates };
  // Auto só se for quase total E sem ambiguidade com o segundo colocado
  if (best.score >= MATCH_AUTO && (!second || best.score - second.score >= 0.15 || second.score < MATCH_AUTO)) {
    return { status: "match", best, candidates };
  }
  return { status: "doubt", best, candidates };
}

// Gera um id único a partir do nome
export function uniqueExerciseId(name, exDb) {
  const base = slugify(name) || `exercicio-${Date.now()}`;
  let id = base, n = 2;
  while (exDb[id]) id = `${base}-${n++}`;
  return id;
}

const CATEGORIES = "Peito, Costas, Ombros, Bíceps, Tríceps, Antebraço, Pernas, Quadril, Glúteo, Adutores, Cadeia Posterior, Panturrilha, Joelho, Tornozelo, Core, Lombar, Mobilidade, Alongamento, Pliometria, Agilidade, Funcional";

// Pesquisa o exercício via IA (com web search) e busca mídia. Retorna { id, data }.
export async function createExerciseWithAI(rawName, context, exDb) {
  const prompt = `Você é personal trainer e fisioterapeuta esportivo brasileiro. O exercício "${rawName}" foi prescrito pelo personal trainer do usuário${context?.bloco ? ` no bloco "${context.bloco}"` : ""}${context?.label ? ` do treino "${context.label}"` : ""}.
${context?.note ? `\nESCLARECIMENTO DO USUÁRIO sobre este exercício (prevalece sobre qualquer outra leitura): "${context.note}"\n` : ""}${context?.obs ? `Observações gerais da ficha: "${context.obs}"\n` : ""}
COMO INTERPRETAR O NOME (regras obrigatórias):
- Leia o nome LITERALMENTE, como se escreve em fichas de academia no Brasil. Não acrescente padrões de movimento que o nome não indica: se não menciona salto, explosão ou pliometria, o exercício NÃO é saltado; "agachamento" é agachar e levantar, "remada" é puxar, "supino" é empurrar deitado.
- Abreviações usuais: H = halteres, B = barra, unil. = unilateral, alt. = alternado, P.N = pegada neutra, O.H.S = overhead squat (agachamento com carga acima da cabeça), graviton = máquina Gravitron (barra/paralela assistida), MMII = membros inferiores, MMSS = membros superiores.
- Parênteses e barras descrevem execução ou amplitude, não outro exercício: "(chão/teto)" = a carga vai do chão até acima da cabeça; "(cotovelo/mão)" = alterna o apoio; "10/10" = cada lado.
- Se ainda assim o nome admitir mais de uma leitura, escolha a mais comum nas academias (nunca a mais exótica) e comece a "description" com "Interpretado como: ..." para o usuário poder corrigir.
Pesquise na web em fontes especializadas (ACE Fitness, Physio-pedia, NSCA, Hipertrofia.org, Treino Mestre) e descreva ESTE exercício específico — não substitua por outro parecido.

Retorne APENAS JSON válido (sem markdown, sem texto antes ou depois):
{"name":"nome padronizado em PT-BR, fiel ao nome prescrito (ex: 'Agachamento Guiado (Smith)')","category":"UMA destas: ${CATEGORIES}","equipment":"equipamento principal","muscles":["músculo 1","músculo 2","músculo 3"],"description":"2-3 frases em português sobre o que trabalha e por que é usado","steps":["passo 1","passo 2","passo 3","passo 4","passo 5"],"tips":["dica de postura 1","dica 2","erro comum a evitar"],"searchName":"nome popular nas academias do Brasil para buscar vídeo"}`;

  const txt = await callAIWithSearch([{ role: "user", content: prompt }], { model: "claude-sonnet-4-6", maxTokens: 2000 });
  const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
  if (s === -1) throw new Error("IA não retornou JSON");
  const p = JSON.parse(txt.slice(s, e + 1));

  const name = (p.name || rawName).trim();
  const data = {
    name,
    category: p.category || "",
    equipment: p.equipment || "",
    muscles: Array.isArray(p.muscles) ? p.muscles.filter(Boolean) : [],
    description: p.description || "",
    steps: Array.isArray(p.steps) ? p.steps.filter(Boolean) : [],
    tips: Array.isArray(p.tips) ? p.tips.filter(Boolean) : [],
    images: [],
    userAdded: true,
    source: "personal-import",
    originalName: rawName,
  };

  // Mídia: vídeo YouTube + imagens (falha aqui não impede a criação)
  try {
    const media = await searchExerciseMedia({ exName: p.searchName || name, muscles: data.muscles, category: data.category });
    const video = media.videos?.[0];
    if (video?.videoId) data.videoId = video.videoId;
    const imgs = (media.images || []).map(i => i.url).filter(Boolean).slice(0, 3);
    if (data.videoId) imgs.push(`https://img.youtube.com/vi/${data.videoId}/hqdefault.jpg`);
    data.images = [...new Set(imgs)];
  } catch {}

  return { id: uniqueExerciseId(name, exDb), data };
}
