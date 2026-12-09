import { createContext, useContext, useState, useEffect, useRef } from "react";
import { LS } from "../lib/storage";
import { callAI, testAPIConnection, saveUserDataToCloud, loadUserDataFromCloud } from "../lib/api";
import { EXERCISE_DB_DEFAULT } from "../data/exerciseDatabase";
import { ALL_TREINOS } from "../data/defaultTreinos";

const AppContext = createContext(null);
export const useApp = () => useContext(AppContext);

// Mescla um exercício salvo (localStorage/nuvem) com o banco do app. Para exercícios padrão,
// images e videoId vêm SEMPRE do banco: o banco inteiro é persistido a cada alteração e, sem isso,
// uma cópia antiga esconderia melhorias de mídia publicadas no app. Mídia personalizada pelo
// usuário fica em userImages/userVideos, que têm prioridade na exibição.
function mergeWithDefault(id, data) {
  const def = EXERCISE_DB_DEFAULT[id];
  if (!def) return data;
  return { ...def, ...data, images: def.images, videoId: def.videoId };
}

export function AppProvider({ children }) {
  const [page, setPage] = useState("treinos");
  const [tab, setTab] = useState("A");
  const [calY, setCalY] = useState(new Date().getFullYear());
  const [calM, setCalM] = useState(new Date().getMonth());

  // Persistent user data — initialize from LS, merge with defaults
  const [marks, setMarks] = useState(() => LS.get("tm7-marks", {}));
  const [logs, setLogs] = useState(() => LS.get("tm7-logs", {}));
  const [exDb, setExDb] = useState(() => {
    const saved = LS.get("tm7-exdb", null);
    if (!saved) return EXERCISE_DB_DEFAULT;
    const merged = { ...EXERCISE_DB_DEFAULT };
    for (const [id, data] of Object.entries(saved)) merged[id] = mergeWithDefault(id, data);
    return merged;
  });
  const [userImages, setUserImages] = useState(() => LS.get("tm7-imgs", {}));
  const [userVideos, setUserVideos] = useState(() => LS.get("tm7-videos", {}));
  const [allTreinos, setAllTreinos] = useState(() => {
    const saved = LS.get("tm7-treinos", null);
    if (!saved) return ALL_TREINOS;
    // Sempre usar PA/PB dos defaults (fonte da verdade do personal)
    // a menos que o usuario tenha editado via modal (flag _edited)
    return {
      ...ALL_TREINOS,
      ...saved,
      PA: saved.PA?._edited ? saved.PA : ALL_TREINOS.PA,
      PB: saved.PB?._edited ? saved.PB : ALL_TREINOS.PB,
    };
  });
  const [monthFeedback, setMonthFeedback] = useState(() => LS.get("tm7-feedback", {}));
  const [rotina, setRotina] = useState(() => LS.get("tm7-rotina", {
    0:[{t:"m",a:[]},{t:"t",a:[]},{t:"n",a:[]}],
    1:[{t:"m",a:[]},{t:"t",a:["🏋️ Treino A Avulso"]},{t:"n",a:["🏐 Vôlei de Praia"]}],
    2:[{t:"m",a:["🏋️ Personal"]},{t:"t",a:["🧘 Pilates"]},{t:"n",a:[]}],
    3:[{t:"m",a:[]},{t:"t",a:["🏋️ Treino B Avulso"]},{t:"n",a:["🏐 Vôlei de Praia"]}],
    4:[{t:"m",a:["🚴 Bicicleta"]},{t:"t",a:["🧘 Pilates"]},{t:"n",a:[]}],
    5:[{t:"m",a:["🏋️ Personal"]},{t:"t",a:[]},{t:"n",a:[]}],
    6:[{t:"m",a:["🚴 Bicicleta"]},{t:"t",a:[]},{t:"n",a:[]}],
  }));
  const [plogs, setPlogs] = useState(() => LS.get("tm7-plogs", []));
  const [extraTreino, setExtraTreino] = useState(() => LS.get("tm7-extra", null));
  const [workoutHistory, setWorkoutHistory] = useState(() => LS.get("tm7-history", []));

  // UI-only state
  const [detailEx, setDetailEx] = useState(null);
  const [dayModal, setDayModal] = useState(null);
  const [dayOpts, setDayOpts] = useState({A:false,B:false,PA:false,PB:false,EX:false,miss:false});
  const [showFeedbackModal, setShowFeedbackModal] = useState(false);
  const [showUpdate, setShowUpdate] = useState(false);
  const [searchQ, setSearchQ] = useState("");
  const [showAddEx, setShowAddEx] = useState(false);
  const [addRT, setAddRT] = useState(null);
  const [addRI, setAddRI] = useState("");
  const [pInput, setPInput] = useState("");
  const [pType, setPType] = useState("text");
  const [fotoData, setFotoData] = useState(null);
  const [pLoading, setPLoading] = useState(false);
  const [pResult, setPResult] = useState("");
  const [apiStatus, setApiStatus] = useState(null);
  const [apiMsg, setApiMsg] = useState("");
  const [syncStatus, setSyncStatus] = useState("idle");
  const fileRef = useRef();
  // Impede que o useEffect de persistência sobrescreva o cloud antes do sync inicial
  // Nenhum efeito abaixo grava na nuvem antes do sync inicial: senão um dispositivo com estado
  // antigo ou vazio sobrescreve, já na montagem, o que outros dispositivos salvaram.
  const cloudSynced = useRef(false);

  // ── Cloud load on mount ──────────────────────────────────────────────────
  useEffect(() => {
    loadUserDataFromCloud().then(cloudData => {
      cloudSynced.current = true;
      if (!cloudData) return;
      if (cloudData.exdb) setExDb(p => {
        const merged = { ...EXERCISE_DB_DEFAULT };
        for (const [id, data] of Object.entries(cloudData.exdb)) merged[id] = mergeWithDefault(id, data);
        // Local state on top (highest priority), mas mídia só se a cópia local tiver alguma:
        // um exercício criado sem vídeo/imagens (importação com falha de mídia) não pode apagar
        // a mídia que já foi gravada na nuvem para ele.
        for (const [id, data] of Object.entries(p)) {
          const cloud = merged[id] || {};
          const local = { ...data };
          if (!local.images?.length && cloud.images?.length) local.images = cloud.images;
          if (!local.videoId && cloud.videoId) local.videoId = cloud.videoId;
          merged[id] = mergeWithDefault(id, { ...cloud, ...local });
        }
        return merged;
      });
      if (cloudData.treinos) setAllTreinos(() => {
        // Cloud é a fonte de verdade — substitui o localStorage por completo
        const merged = { ...ALL_TREINOS, ...cloudData.treinos };
        // PA/PB: cloud editado pelo usuário tem prioridade, senão usa default
        merged.PA = cloudData.treinos.PA?._edited ? cloudData.treinos.PA : ALL_TREINOS.PA;
        merged.PB = cloudData.treinos.PB?._edited ? cloudData.treinos.PB : ALL_TREINOS.PB;
        return merged;
      });
      if (cloudData.rotina) setRotina(p => cloudData.rotina);
      if (cloudData.plogs) setPlogs(p => p.length ? p : cloudData.plogs);
      if (cloudData.feedback) setMonthFeedback(p => ({ ...cloudData.feedback, ...p }));
      if (cloudData.videos) setUserVideos(p => ({ ...cloudData.videos, ...p }));
      if (cloudData.logs) setLogs(p => ({ ...cloudData.logs, ...p }));
      if (cloudData.imgs) setUserImages(p => ({ ...cloudData.imgs, ...p }));
    }).catch(() => {});
  }, []);

  // ── Log key migration (compound → simple) ────────────────────────────────
  // Migra dados de carga/obs de chaves antigas "A-exercicio" para "exercicio"
  const logsMigrated = useRef(false);
  useEffect(() => {
    if (logsMigrated.current) return;
    logsMigrated.current = true;
    // Aguarda 2s para cloud sync completar antes de migrar
    const timer = setTimeout(() => {
      setLogs(prev => {
        const migrated = { ...prev };
        let changed = false;
        for (const [key, value] of Object.entries(prev)) {
          const match = key.match(/^(A|B|PA|PB|EX)-(.+)$/);
          if (match) {
            const exId = match[2];
            // Copiar dados para chave simples se não existe ou está vazia
            if ((!migrated[exId]?.carga && value.carga) || (!migrated[exId]?.obs && value.obs) || (!migrated[exId]?.tempo && value.tempo)) {
              migrated[exId] = { ...(migrated[exId] || {}), ...value };
              changed = true;
            }
          }
        }
        return changed ? migrated : prev;
      });
    }, 2000);
    return () => clearTimeout(timer);
  }, []);

  // ── Calendar cloud sync ──────────────────────────────────────────────────
  useEffect(() => {
    setSyncStatus("syncing");
    fetch("/api/calendar")
      .then(r => r.json())
      .then(d => {
        if (d.marks && Object.keys(d.marks).length > 0) {
          setMarks(prev => ({ ...prev, ...d.marks }));
        }
        setSyncStatus(d.offline ? "offline" : "synced");
      })
      .catch(() => setSyncStatus("offline"));
  }, []);

  // ── LocalStorage persistence ─────────────────────────────────────────────
  useEffect(() => LS.set("tm7-marks", marks), [marks]);
  useEffect(() => { LS.set("tm7-logs", logs); if (cloudSynced.current) saveUserDataToCloud("logs", logs).catch(()=>{}); }, [logs]);
  useEffect(() => { LS.set("tm7-exdb", exDb); if (cloudSynced.current) saveUserDataToCloud("exdb", exDb).catch(()=>{}); }, [exDb]);
  // userImages: agora sincroniza com nuvem (Cloudinary URLs são pequenas)
  useEffect(() => { LS.set("tm7-imgs", userImages); if (cloudSynced.current) saveUserDataToCloud("imgs", userImages).catch(()=>{}); }, [userImages]);
  useEffect(() => { LS.set("tm7-videos", userVideos); if (cloudSynced.current) saveUserDataToCloud("videos", userVideos).catch(()=>{}); }, [userVideos]);
  useEffect(() => { if (allTreinos) { LS.set("tm7-treinos", allTreinos); if (cloudSynced.current) saveUserDataToCloud("treinos", allTreinos).catch(()=>{}); } }, [allTreinos]);
  useEffect(() => { if (monthFeedback) { LS.set("tm7-feedback", monthFeedback); if (cloudSynced.current) saveUserDataToCloud("feedback", monthFeedback).catch(()=>{}); } }, [monthFeedback]);
  useEffect(() => { LS.set("tm7-rotina", rotina); if (cloudSynced.current) saveUserDataToCloud("rotina", rotina).catch(()=>{}); }, [rotina]);
  useEffect(() => { LS.set("tm7-plogs", plogs); if (cloudSynced.current) saveUserDataToCloud("plogs", plogs).catch(()=>{}); }, [plogs]);
  useEffect(() => { LS.set("tm7-extra", extraTreino); if (cloudSynced.current && extraTreino) saveUserDataToCloud("extra", extraTreino).catch(()=>{}); }, [extraTreino]);
  useEffect(() => { LS.set("tm7-history", workoutHistory); }, [workoutHistory]);
  // Auto-expirar treino extra se não for de hoje
  useEffect(() => {
    if (extraTreino?.date) {
      const today = new Date().toISOString().split("T")[0];
      if (extraTreino.date !== today) setExtraTreino(null);
    }
  }, []);

  // ── Helpers ─────────────────────────────────────────────────────────────
  function updateEx(id, data) { setExDb(p => ({ ...p, [id]: data })); }
  function deleteEx(id) { setExDb(p => { const n = { ...p }; delete n[id]; return n; }); }
  function updateLog(k, v) { setLogs(p => ({ ...p, [k]: v })); }
  function saveImages(exId, imgs) { setUserImages(p => ({ ...p, [exId]: imgs })); }
  function saveVideo(exId, url) { setUserVideos(p => ({ ...p, [exId]: url })); }

  async function runAPITest() {
    setApiStatus("testing");
    try {
      const r = await testAPIConnection();
      setApiStatus("ok"); setApiMsg(r);
    } catch(e) {
      setApiStatus("error"); setApiMsg(e.message);
    }
  }

  function markWorkoutComplete(tk) {
    const now = new Date();
    const dateKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
    setMarks(prev => {
      const current = prev[dateKey] || [];
      if (current.includes(tk)) return prev;
      const updated = [...current, tk];
      saveMarkToCloud(dateKey, updated);
      return { ...prev, [dateKey]: updated };
    });
  }

  async function saveMarkToCloud(dateKey, markArray) {
    try {
      await fetch("/api/calendar/mark", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dateKey, marks: markArray })
      });
    } catch {}
  }

  // Avulso = qualquer treino registrado que não seja do personal (PA, PB...) nem falta.
  // Inclui A, B, EX (extra/único) e quaisquer outros avulsos gerados.
  const isAvulsoMark = (m) => m !== "miss" && !m.startsWith("P");
  const isPersonalMark = (m) => m.startsWith("P");

  function getStats() {
    const days = new Date(calY, calM + 1, 0).getDate();
    let posAvulso = 0, feitosAvulso = 0, feitosPersonal = 0;
    for (let d = 1; d <= days; d++) {
      const dow = new Date(calY, calM, d).getDay();
      const mk = marks[`${calY}-${calM}-${d}`] || [];
      if (dow === 1 || dow === 3) posAvulso++;
      if (mk.some(isAvulsoMark)) feitosAvulso++;
      if (mk.some(isPersonalMark)) feitosPersonal++;
    }
    const pct = posAvulso > 0 ? Math.round(feitosAvulso / posAvulso * 100) : 0;
    return { posAvulso, feitosAvulso, feitosPersonal, feitosTotal: feitosAvulso + feitosPersonal, pct };
  }

  function dayStyle(mk) {
    if (!mk?.length) return { bg: "#1a1a24", bd: "transparent" };
    if (mk.includes("miss")) return { bg: "rgba(239,68,68,.1)", bd: "#ef4444" };
    if ((mk.includes("PA") || mk.includes("PB")) && (mk.includes("A") || mk.includes("B"))) return { bg: "rgba(249,115,22,.2)", bd: "#f97316" };
    if (mk.includes("PA") || mk.includes("PB")) return { bg: "rgba(168,85,247,.2)", bd: "#a855f7" };
    if (mk.includes("A") && mk.includes("B")) return { bg: "rgba(251,191,36,.2)", bd: "#fbbf24" };
    if (mk.includes("A")) return { bg: "rgba(59,130,246,.25)", bd: "#3b82f6" };
    if (mk.includes("B")) return { bg: "rgba(34,197,94,.25)", bd: "#22c55e" };
    if (mk.includes("EX")) return { bg: "rgba(245,158,11,.2)", bd: "#f59e0b" };
    return { bg: "#1a1a24", bd: "transparent" };
  }

  function getAvulsoEligibility() {
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const isEndOfMonth = now.getDate() >= daysInMonth - 3;
    let possible = 0, completed = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dow = new Date(y, m, d).getDay();
      if (dow === 1 || dow === 3) possible++;
      const mk = marks?.[`${y}-${m}-${d}`] || [];
      if (mk.some(isAvulsoMark)) completed++;
    }
    const pct = possible > 0 ? (completed / possible) : 0;
    const feedbackKey = `${y}-${m}`;
    const alreadyUpdated = monthFeedback?.[feedbackKey]?.applied;
    return { eligible: isEndOfMonth && pct > 0.5 && !alreadyUpdated, pct, completed, possible };
  }

  function archiveWorkout(type, data) {
    const entry = {
      id: Date.now(),
      type, // "personal" | "avulso" | "extra"
      data: JSON.parse(JSON.stringify(data)),
      date: new Date().toLocaleDateString("pt-BR"),
    };
    setWorkoutHistory(p => [entry, ...p].slice(0, 30));
  }

  async function savePersonalLog() {
    if (!pInput.trim() && !fotoData) { alert("Adicione conteúdo."); return; }
    setPLoading(true); setPResult("");
    const textNote = pInput.trim();
    const prompt = `Analise este treino do personal e responda em português: grupos musculares por bloco, exercícios principais, e recomendação de grupos para os treinos avulsos (segunda e quarta) evitando sobreposição.\n\nTreino:\n${textNote || "(ver imagem)"}`;
    const messageContent = fotoData
      ? [
          { type: "image", source: { type: "base64", media_type: fotoData.split(";")[0].split(":")[1], data: fotoData.split(",")[1] } },
          { type: "text", text: prompt }
        ]
      : prompt;
    try {
      const txt = await callAI([{ role: "user", content: messageContent }], 1500);
      setPlogs(p => [{ id: Date.now(), date: new Date().toLocaleDateString("pt-BR"), type: pType, content: (textNote || "(análise de foto)").slice(0, 500), analysis: txt, foto: pType === "foto" ? fotoData : null }, ...p]);
      setPResult("✅ Salvo!\n\n" + txt);
      setPInput(""); setFotoData(null);
      if (fileRef.current) fileRef.current.value = "";
    } catch(e) {
      setPlogs(p => [{ id: Date.now(), date: new Date().toLocaleDateString("pt-BR"), type: pType, content: textNote || "(foto)", analysis: "", foto: pType === "foto" ? fotoData : null }, ...p]);
      setPResult("Salvo (sem análise: " + e.message + ")");
    }
    setPLoading(false);
  }

  const value = {
    // Navigation
    page, setPage, tab, setTab,
    // Calendar
    calY, setCalY, calM, setCalM, marks, setMarks, syncStatus, saveMarkToCloud, getStats, dayStyle,
    markWorkoutComplete,
    dayModal, setDayModal, dayOpts, setDayOpts,
    // Workout data
    logs, updateLog, exDb, updateEx, deleteEx,
    userImages, saveImages, userVideos, saveVideo,
    allTreinos, setAllTreinos,
    monthFeedback, setMonthFeedback,
    showFeedbackModal, setShowFeedbackModal,
    showUpdate, setShowUpdate,
    getAvulsoEligibility,
    // Exercise search
    searchQ, setSearchQ, showAddEx, setShowAddEx,
    detailEx, setDetailEx,
    // Rotina
    rotina, setRotina, addRT, setAddRT, addRI, setAddRI,
    // Extra treino
    extraTreino, setExtraTreino,
    // Personal log
    plogs, setPlogs, pInput, setPInput, pType, setPType,
    fotoData, setFotoData, pLoading, pResult, fileRef,
    savePersonalLog,
    // Histórico arquivado
    workoutHistory, setWorkoutHistory, archiveWorkout,
    // API
    apiStatus, apiMsg, runAPITest,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
