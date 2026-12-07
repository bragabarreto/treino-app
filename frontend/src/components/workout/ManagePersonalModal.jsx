import { useState, useRef, useMemo } from "react";
import EditPersonalWorkoutModal from "./EditPersonalWorkoutModal";
import { matchExercise, createExerciseWithAI, uniqueExerciseId } from "../../lib/exerciseImport";

const P_COLORS = { PA:"#a855f7", PB:"#ec4899", PC:"#06b6d4", PD:"#f59e0b", PE:"#10b981", PF:"#f97316" };
const getPColor = (k) => P_COLORS[k] || "#a855f7";

const getNextKey = (existingKeys) => {
  for (const l of ["A","B","C","D","E","F"]) {
    if (!existingKeys.includes("P" + l)) return "P" + l;
  }
  return "P" + Date.now();
};

const EMPTY_TREINO = (key) => ({
  label: `Personal — Treino ${key.slice(1)}`,
  color: getPColor(key),
  dia: "",
  blocos: [{ nome: "Bloco I", exercises: [] }],
});

export default function ManagePersonalModal({ allTreinos, exDb, onAddExercise, onSave, onClose }) {
  const [workouts, setWorkouts] = useState(() =>
    Object.entries(allTreinos)
      .filter(([k]) => k.startsWith("P"))
      .sort(([a], [b]) => a.localeCompare(b))
      .reduce((obj, [k, t]) => { obj[k] = JSON.parse(JSON.stringify(t)); return obj; }, {})
  );
  const [view, setView] = useState("list"); // "list" | "edit" | "import"
  const [editingKey, setEditingKey] = useState(null);
  const [newKey, setNewKey] = useState(null);
  const [importMode, setImportMode] = useState("text"); // "text" | "photo"
  const [importText, setImportText] = useState("");
  const [importImage, setImportImage] = useState(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const [importPreview, setImportPreview] = useState(null);
  const [resolutions, setResolutions] = useState({}); // "bi-ei" → { mode: "db"|"new"|null, id, auto, match }
  const [rowSearch, setRowSearch] = useState(null);   // { key, q } — busca manual numa linha
  const [creating, setCreating] = useState(null);     // { done, total, name } — progresso da criação via IA
  const [changed, setChanged] = useState(false);
  const importFileRef = useRef();

  const personalKeys = Object.keys(workouts).sort();

  function updateWorkout(key, data) {
    setWorkouts(p => ({ ...p, [key]: { ...data, _edited: true } }));
    setChanged(true);
  }

  function deleteWorkout(key) {
    if (!window.confirm(`Remover treino ${key}? Esta ação não pode ser desfeita.`)) return;
    setWorkouts(p => { const n = { ...p }; delete n[key]; return n; });
    setChanged(true);
  }

  function startAdd() {
    const key = getNextKey(personalKeys);
    setNewKey(key);
    setImportPreview(null);
    setImportText("");
    setImportImage(null);
    setImportError("");
    setView("import");
  }

  function startReplace(key) {
    setNewKey(key);
    setImportPreview(null);
    setImportText("");
    setImportImage(null);
    setImportError("");
    setView("import");
  }

  async function parseFromMedia() {
    if (!importText.trim() && !importImage) {
      setImportError("Adicione foto ou texto do treino.");
      return;
    }
    setImporting(true);
    setImportError("");
    try {
      const res = await fetch("/api/treinos/parse-personal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image: importImage || null, text: importText.trim() || null }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      if (!data.parsed?.blocos?.length) throw new Error("Não consegui extrair o treino. Tente adicionar mais detalhes.");
      // Matching determinístico com o banco: só casa sozinho em coincidência quase total
      const res0 = {};
      data.parsed.blocos.forEach((bl, bi) => (bl.exercises || []).forEach((ex, ei) => {
        const m = matchExercise(ex.name || ex.id || "", exDb);
        res0[`${bi}-${ei}`] =
          m.status === "match" ? { mode: "db", id: m.best.id, auto: true, match: m } :
          m.status === "new"   ? { mode: "new", match: m } :
                                 { mode: null, match: m };
      }));
      setResolutions(res0);
      setRowSearch(null);
      setImportPreview(data.parsed);
    } catch (e) {
      setImportError(e.message);
    }
    setImporting(false);
  }

  function resolve(key, patch) {
    setResolutions(p => ({ ...p, [key]: { ...p[key], ...patch } }));
    setRowSearch(null);
  }

  const allResolved = useMemo(() => Object.values(resolutions).every(r => r.mode), [resolutions]);
  const newCount = useMemo(() => Object.values(resolutions).filter(r => r.mode === "new").length, [resolutions]);

  const rowSearchResults = useMemo(() => {
    const q = rowSearch?.q?.trim().toLowerCase();
    if (!q) return [];
    return Object.entries(exDb)
      .filter(([, ex]) => ex.name?.toLowerCase().includes(q) || (ex.muscles || []).some(m => m.toLowerCase().includes(q)))
      .slice(0, 8);
  }, [rowSearch, exDb]);

  // Cria no banco (via IA) os exercícios marcados como novos e monta o treino final com IDs
  async function finalizeImport(goEdit) {
    if (!importPreview || !newKey || !allResolved || creating) return;
    const dbLocal = { ...exDb };
    const newKeys = Object.entries(resolutions).filter(([, r]) => r.mode === "new" && !r.id).map(([k]) => k);
    const errors = [];
    const createdIds = {}; // key → id dos exercícios criados agora
    let done = 0;
    for (const key of newKeys) {
      const [bi, ei] = key.split("-").map(Number);
      const bl = importPreview.blocos[bi];
      const ex = bl.exercises[ei];
      setCreating({ done, total: newKeys.length, name: ex.name });
      const ctx = { bloco: bl.nome, label: importPreview.label, note: resolutions[key]?.note?.trim() || "", obs: importText.trim() };
      let created;
      try {
        try {
          created = await createExerciseWithAI(ex.name, ctx, dbLocal);
        } catch {
          // Falhas da API costumam ser transitórias (timeout da busca web): uma segunda tentativa após breve pausa
          await new Promise(r => setTimeout(r, 2500));
          created = await createExerciseWithAI(ex.name, ctx, dbLocal);
        }
      } catch (e) {
        errors.push(`${ex.name}: ${e.message}`);
        // Fallback: registra o exercício com o nome do personal, sem descrição (pode enriquecer depois)
        created = { id: uniqueExerciseId(ex.name, dbLocal), data: { name: ex.name, category: "", equipment: "", muscles: [], description: "", steps: [], tips: [], images: [], userAdded: true, source: "personal-import", originalName: ex.name } };
      }
      dbLocal[created.id] = created.data;
      onAddExercise?.(created.id, created.data);
      createdIds[key] = created.id;
      done++;
    }
    setCreating(null);

    const treino = {
      label: importPreview.label,
      dia: importPreview.dia || "",
      color: getPColor(newKey),
      blocos: importPreview.blocos.map((bl, bi) => ({
        nome: bl.nome,
        exercises: (bl.exercises || []).map((ex, ei) => ({ id: createdIds[`${bi}-${ei}`] || resolutions[`${bi}-${ei}`].id, s: ex.s || "3", r: ex.r || "10-12" })),
      })),
    };
    updateWorkout(newKey, treino);
    if (errors.length) setImportError(`Treino salvo. ${errors.length} exercício(s) ficaram sem descrição (falha na IA): ${errors.join("; ")}`);
    setImportPreview(null);
    setResolutions({});
    if (goEdit) { setEditingKey(newKey); setView("edit"); }
    else { setView("list"); setNewKey(null); }
  }

  function addBlank() {
    const key = getNextKey(personalKeys);
    setWorkouts(p => ({ ...p, [key]: EMPTY_TREINO(key) }));
    setEditingKey(key);
    setView("edit");
  }

  function handleSave() {
    onSave(workouts, changed);
  }

  // ── Edit view ─────────────────────────────────────────────────────────────
  if (view === "edit" && editingKey) {
    return (
      <EditPersonalWorkoutModal
        tk={editingKey}
        treino={workouts[editingKey] || EMPTY_TREINO(editingKey)}
        exDb={exDb}
        onSave={(tk, data) => {
          updateWorkout(tk, data);
          setView("list");
          setEditingKey(null);
        }}
        onClose={() => { setView("list"); setEditingKey(null); }}
      />
    );
  }

  // ── Main overlay ──────────────────────────────────────────────────────────
  return (
    <div style={{ position:"fixed",inset:0,background:"rgba(0,0,0,.92)",zIndex:500,display:"flex",alignItems:"center",justifyContent:"center",backdropFilter:"blur(8px)",padding:16 }}
      onClick={view === "list" ? onClose : undefined}>
      <div style={{ background:"#13131a",border:"1px solid #2a2a3a",borderRadius:22,width:"100%",maxWidth:520,maxHeight:"92vh",overflowY:"auto",padding:22 }}
        onClick={e => e.stopPropagation()}>

        {/* Header */}
        <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:18 }}>
          <h2 style={{ fontFamily:"'Bebas Neue',sans-serif",fontSize:"1.25rem",letterSpacing:3,color:"#f0f0f8" }}>
            {view === "import"
              ? (personalKeys.includes(newKey) ? `Substituir ${newKey}` : "Adicionar Treino")
              : "Gerenciar Treinos do Personal"}
          </h2>
          <button onClick={onClose} style={{ background:"#1a1a24",border:"1px solid #2a2a3a",borderRadius:8,color:"#6b7280",padding:"4px 10px",cursor:"pointer",fontSize:".8rem" }}>✕</button>
        </div>

        {/* ── LIST VIEW ─────────────────────────────────────────────────── */}
        {view === "list" && (
          <>
            {importError && (
              <div style={{ background:"rgba(239,68,68,.06)",border:"1px solid rgba(239,68,68,.2)",borderRadius:9,padding:"9px 12px",color:"#fca5a5",fontSize:".74rem",marginBottom:10 }}>
                {importError}
              </div>
            )}
            {personalKeys.map(k => {
              const t = workouts[k];
              const color = getPColor(k);
              const isDefault = k === "PA" || k === "PB";
              return (
                <div key={k} style={{ background:"#111118",border:`1px solid ${color}22`,borderRadius:14,padding:12,marginBottom:10 }}>
                  <div style={{ display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:8 }}>
                    <div style={{ display:"flex",alignItems:"center",gap:8,flexWrap:"wrap" }}>
                      <span style={{ background:`${color}18`,color,border:`1px solid ${color}30`,borderRadius:20,padding:"3px 11px",fontSize:".62rem",fontWeight:900 }}>
                        {k}
                      </span>
                      <span style={{ color:"#c9ced6",fontSize:".78rem",fontWeight:700 }}>{t.label}</span>
                      {t.dia && <span style={{ color:"#4b5563",fontSize:".65rem" }}>{t.dia}</span>}
                    </div>
                    <div style={{ display:"flex",gap:5,flexShrink:0,marginLeft:8 }}>
                      <button onClick={() => startReplace(k)}
                        title="Substituir via foto ou texto"
                        style={{ background:"rgba(59,130,246,.08)",border:"1px solid rgba(59,130,246,.2)",borderRadius:8,color:"#60a5fa",padding:"4px 8px",cursor:"pointer",fontSize:".7rem" }}>
                        📷
                      </button>
                      <button onClick={() => { setEditingKey(k); setView("edit"); }}
                        style={{ background:`${color}12`,border:`1px solid ${color}30`,borderRadius:8,color,padding:"4px 10px",cursor:"pointer",fontSize:".62rem",fontWeight:800 }}>
                        Editar
                      </button>
                      {!isDefault && (
                        <button onClick={() => deleteWorkout(k)}
                          style={{ background:"rgba(239,68,68,.08)",border:"1px solid rgba(239,68,68,.2)",borderRadius:8,color:"#ef4444",padding:"4px 8px",cursor:"pointer",fontSize:".62rem",fontWeight:800 }}>
                          ✕
                        </button>
                      )}
                    </div>
                  </div>
                  <div style={{ paddingLeft:4 }}>
                    {t.blocos?.slice(0,2).map((bl, bi) => (
                      <div key={bi} style={{ fontSize:".65rem",color:"#4b5563",lineHeight:1.6 }}>
                        <span style={{ color:"#374151",fontWeight:700 }}>{bl.nome}: </span>
                        {bl.exercises?.slice(0,4).map(e => exDb[e.id]?.name || e.id).join(", ")}
                        {bl.exercises?.length > 4 ? "..." : ""}
                      </div>
                    ))}
                    {t.blocos?.length > 2 && (
                      <div style={{ fontSize:".6rem",color:"#374151" }}>+ {t.blocos.length - 2} bloco(s)</div>
                    )}
                  </div>
                </div>
              );
            })}

            {/* Add buttons */}
            <div style={{ display:"flex",gap:6,marginBottom:16 }}>
              <button onClick={startAdd}
                style={{ flex:2,background:"rgba(59,130,246,.06)",border:"1px dashed rgba(59,130,246,.3)",borderRadius:12,padding:"10px",cursor:"pointer",color:"#60a5fa",fontSize:".74rem",fontWeight:800 }}>
                + Via Foto / Texto
              </button>
              <button onClick={addBlank}
                style={{ flex:1,background:"#111118",border:"1px dashed #1e1e2c",borderRadius:12,padding:"10px",cursor:"pointer",color:"#4b5563",fontSize:".72rem",fontWeight:700 }}>
                + Em Branco
              </button>
            </div>

            {/* Footer */}
            <div style={{ display:"flex",gap:8 }}>
              <button onClick={onClose}
                style={{ flex:1,padding:11,borderRadius:11,border:"1px solid #2a2a3a",background:"#1a1a24",color:"#6b7280",fontWeight:800,cursor:"pointer",fontSize:".82rem" }}>
                Cancelar
              </button>
              <button onClick={handleSave}
                style={{ flex:2,padding:11,borderRadius:11,border:"none",background: changed ? "#a855f7" : "#1a1a24",color: changed ? "#fff" : "#4b5563",fontWeight:900,cursor: changed ? "pointer" : "default",fontSize:".82rem" }}
                disabled={!changed}>
                {changed ? "Salvar Alterações" : "Nenhuma alteração"}
              </button>
            </div>
          </>
        )}

        {/* ── IMPORT VIEW ───────────────────────────────────────────────── */}
        {view === "import" && (
          <>
            <div style={{ display:"flex",gap:6,marginBottom:14 }}>
              {[["text","📝 Via Texto"],["photo","📷 Via Foto"]].map(([m, l]) => (
                <button key={m} onClick={() => setImportMode(m)} style={{
                  flex:1,padding:"8px",borderRadius:9,cursor:"pointer",
                  background: importMode===m ? "rgba(59,130,246,.12)" : "#111118",
                  border: `1px solid ${importMode===m ? "#3b82f655" : "#1e1e2c"}`,
                  color: importMode===m ? "#60a5fa" : "#4b5563",fontWeight:800,fontSize:".72rem",
                }}>{l}</button>
              ))}
            </div>

            {importMode === "photo" && (
              <div>
                <label style={{ display:"flex",alignItems:"center",justifyContent:"center",gap:8,width:"100%",background:"#111118",border:"1px dashed #1e1e2c",borderRadius:10,padding:14,cursor:"pointer",fontSize:".78rem",color:"#4b5563",marginBottom:8 }}>
                  <input type="file" accept="image/*" ref={importFileRef}
                    onChange={e => { const f=e.target.files[0]; if(!f) return; const r=new FileReader(); r.onload=ev=>setImportImage(ev.target.result); r.readAsDataURL(f); }}
                    style={{ display:"none" }} />
                  📷 Escolher foto do treino
                </label>
                {importImage && <img src={importImage} style={{ width:"100%",borderRadius:10,marginBottom:8,maxHeight:200,objectFit:"cover" }} alt="treino" />}
              </div>
            )}

            <textarea value={importText} onChange={e => setImportText(e.target.value)}
              placeholder={importMode==="text"
                ? "Cole o treino aqui com exercícios, séries, reps e blocos..."
                : "Observações adicionais (opcional)..."}
              style={{ width:"100%",background:"#111118",border:"1px solid #1e1e2c",borderRadius:10,padding:"9px 12px",color:"#f0f0f8",fontSize:".78rem",resize:"vertical",minHeight: importMode==="text" ? 120 : 60,outline:"none",fontFamily:"DM Sans,sans-serif",marginBottom:8 }} />

            {importError && (
              <div style={{ background:"rgba(239,68,68,.06)",border:"1px solid rgba(239,68,68,.2)",borderRadius:9,padding:"9px 12px",color:"#fca5a5",fontSize:".74rem",marginBottom:8 }}>
                {importError}
              </div>
            )}

            {!importPreview ? (
              <div style={{ display:"flex",gap:8 }}>
                <button onClick={() => { setView("list"); setImportPreview(null); }}
                  style={{ flex:1,padding:11,borderRadius:11,border:"1px solid #2a2a3a",background:"#1a1a24",color:"#6b7280",fontWeight:800,cursor:"pointer",fontSize:".82rem" }}>
                  Voltar
                </button>
                <button onClick={parseFromMedia} disabled={importing}
                  style={{ flex:2,padding:11,borderRadius:11,border:"none",background:"#3b82f6",color:"#fff",fontWeight:900,cursor:"pointer",fontSize:".82rem",opacity:importing?0.7:1 }}>
                  {importing ? "Analisando com IA..." : "Analisar com IA"}
                </button>
              </div>
            ) : (
              <div>
                <div style={{ background:"rgba(34,197,94,.05)",border:"1px solid rgba(34,197,94,.2)",borderRadius:12,padding:14,marginBottom:12 }}>
                  <div style={{ fontSize:".58rem",fontWeight:900,letterSpacing:2,color:"#34d399",marginBottom:6 }}>TREINO IDENTIFICADO — CONFIRA OS EXERCÍCIOS</div>
                  <div style={{ color:"#f0f0f8",fontWeight:800,fontSize:".85rem",marginBottom:2 }}>{importPreview.label}</div>
                  {importPreview.dia && <div style={{ color:"#4b5563",fontSize:".7rem",marginBottom:6 }}>{importPreview.dia}</div>}
                  <div style={{ fontSize:".64rem",color:"#6b7280",lineHeight:1.5,marginBottom:10 }}>
                    <span style={{ color:"#34d399" }}>✓</span> no banco &nbsp;·&nbsp; <span style={{ color:"#fbbf24" }}>?</span> em dúvida — confirme &nbsp;·&nbsp; <span style={{ color:"#60a5fa" }}>+</span> novo — a IA pesquisa e inclui no banco
                  </div>

                  {importPreview.blocos?.map((bl, bi) => (
                    <div key={bi} style={{ marginBottom:10 }}>
                      <div style={{ fontSize:".66rem",fontWeight:800,color:"#9ca3af",marginBottom:4 }}>{bl.nome}</div>
                      {(bl.exercises || []).map((ex, ei) => {
                        const key = `${bi}-${ei}`;
                        const r = resolutions[key] || {};
                        const status = r.mode === "db" ? "db" : r.mode === "new" ? "new" : "doubt";
                        const sColor = status === "db" ? "#34d399" : status === "new" ? "#60a5fa" : "#fbbf24";
                        const isSearching = rowSearch?.key === key;
                        return (
                          <div key={key} style={{ background:"#111118",border:`1px solid ${sColor}33`,borderLeft:`3px solid ${sColor}`,borderRadius:9,padding:"8px 10px",marginBottom:5 }}>
                            <div style={{ display:"flex",justifyContent:"space-between",alignItems:"baseline",gap:8 }}>
                              <span style={{ color:"#f0f0f8",fontWeight:700,fontSize:".76rem" }}>{ex.name}</span>
                              <span style={{ color:"#4b5563",fontSize:".65rem",whiteSpace:"nowrap" }}>{ex.s}×{ex.r}</span>
                            </div>

                            {status === "db" && (
                              <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,marginTop:3 }}>
                                <span style={{ fontSize:".68rem",color:"#34d399" }}>✓ {exDb[r.id]?.name || r.id}{r.auto ? "" : " (escolhido)"}</span>
                                <button onClick={() => setRowSearch(isSearching ? null : { key, q: "" })}
                                  style={{ background:"none",border:"none",color:"#6b7280",cursor:"pointer",fontSize:".64rem",padding:0 }}>Trocar</button>
                              </div>
                            )}

                            {status === "doubt" && (
                              <div style={{ marginTop:5 }}>
                                <div style={{ fontSize:".66rem",color:"#fbbf24",marginBottom:5 }}>? É o mesmo exercício que algum destes?</div>
                                <div style={{ display:"flex",flexWrap:"wrap",gap:4 }}>
                                  {(r.match?.candidates || []).slice(0,3).map(c => (
                                    <button key={c.id} onClick={() => resolve(key, { mode:"db", id:c.id, auto:false })}
                                      style={{ background:"rgba(251,191,36,.08)",border:"1px solid rgba(251,191,36,.3)",borderRadius:7,color:"#fcd34d",padding:"4px 8px",cursor:"pointer",fontSize:".66rem",fontWeight:700 }}>
                                      Sim: {c.name}
                                    </button>
                                  ))}
                                  <button onClick={() => resolve(key, { mode:"new" })}
                                    style={{ background:"rgba(59,130,246,.08)",border:"1px solid rgba(59,130,246,.3)",borderRadius:7,color:"#60a5fa",padding:"4px 8px",cursor:"pointer",fontSize:".66rem",fontWeight:700 }}>
                                    + Não, é novo
                                  </button>
                                  <button onClick={() => setRowSearch(isSearching ? null : { key, q: "" })}
                                    style={{ background:"none",border:"1px solid #2a2a3a",borderRadius:7,color:"#6b7280",padding:"4px 8px",cursor:"pointer",fontSize:".66rem" }}>
                                    Buscar outro
                                  </button>
                                </div>
                              </div>
                            )}

                            {status === "new" && (
                              <div style={{ marginTop:3 }}>
                                <div style={{ display:"flex",justifyContent:"space-between",alignItems:"center",gap:8 }}>
                                  <span style={{ fontSize:".68rem",color:"#60a5fa" }}>+ Novo — será pesquisado pela IA e incluído no banco</span>
                                  <button onClick={() => setRowSearch(isSearching ? null : { key, q: "" })}
                                    style={{ background:"none",border:"none",color:"#6b7280",cursor:"pointer",fontSize:".64rem",padding:0,whiteSpace:"nowrap" }}>Já existe?</button>
                                </div>
                                <input value={r.note || ""} onChange={e => setResolutions(p => ({ ...p, [key]: { ...p[key], note: e.target.value } }))}
                                  placeholder="Esclarecer para a IA (opcional): como o exercício é feito?"
                                  style={{ width:"100%",marginTop:5,background:"#0b0b10",border:"1px solid #1e1e2c",borderRadius:7,padding:"5px 8px",color:"#f0f0f8",fontSize:".68rem",outline:"none",boxSizing:"border-box" }} />
                              </div>
                            )}

                            {isSearching && (
                              <div style={{ marginTop:6 }}>
                                <input autoFocus value={rowSearch.q} onChange={e => setRowSearch({ key, q: e.target.value })}
                                  placeholder="Buscar no banco de exercícios..."
                                  onKeyDown={e => { if (e.key === "Escape") setRowSearch(null); }}
                                  style={{ width:"100%",background:"#1a1a24",border:"1px solid #3b82f655",borderRadius:7,padding:"6px 9px",color:"#f0f0f8",fontSize:".74rem",outline:"none" }} />
                                {rowSearchResults.map(([id, dbEx]) => (
                                  <button key={id} onClick={() => resolve(key, { mode:"db", id, auto:false })}
                                    style={{ display:"block",width:"100%",background:"transparent",border:"none",borderBottom:"1px solid #1a1a24",padding:"5px 6px",cursor:"pointer",textAlign:"left",color:"#c9ced6",fontSize:".72rem" }}>
                                    <span style={{ fontWeight:700 }}>{dbEx.name}</span>
                                    {dbEx.muscles?.length > 0 && <span style={{ color:"#6b7280",marginLeft:6,fontSize:".62rem" }}>{dbEx.muscles.slice(0,3).join(", ")}</span>}
                                  </button>
                                ))}
                                {rowSearch.q.trim() && rowSearchResults.length === 0 && (
                                  <div style={{ padding:"6px",color:"#4b5563",fontSize:".68rem" }}>Nenhum encontrado</div>
                                )}
                                {status !== "new" && (
                                  <button onClick={() => resolve(key, { mode:"new", id: null, auto:false })}
                                    style={{ marginTop:5,background:"rgba(59,130,246,.08)",border:"1px solid rgba(59,130,246,.3)",borderRadius:7,color:"#60a5fa",padding:"4px 8px",cursor:"pointer",fontSize:".66rem",fontWeight:700 }}>
                                    + Não existe no banco: é novo
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>

                {creating && (
                  <div style={{ display:"flex",alignItems:"center",gap:10,color:"#60a5fa",fontSize:".74rem",padding:"6px 0 10px" }}>
                    <div style={{ width:16,height:16,border:"2px solid rgba(59,130,246,.3)",borderTopColor:"#3b82f6",borderRadius:"50%",animation:"spin .7s linear infinite",flexShrink:0 }} />
                    Pesquisando e incluindo no banco ({creating.done + 1}/{creating.total}): <b>{creating.name}</b>
                  </div>
                )}
                {!allResolved && !creating && (
                  <div style={{ fontSize:".68rem",color:"#fbbf24",marginBottom:8 }}>Resolva os itens em dúvida (?) para continuar.</div>
                )}

                <div style={{ display:"flex",gap:6 }}>
                  <button onClick={() => { setImportPreview(null); setResolutions({}); }} disabled={!!creating}
                    style={{ flex:1,padding:10,borderRadius:11,border:"1px solid #2a2a3a",background:"#1a1a24",color:"#6b7280",fontWeight:800,cursor:"pointer",fontSize:".74rem" }}>
                    Reanalisar
                  </button>
                  <button onClick={() => finalizeImport(true)} disabled={!allResolved || !!creating}
                    style={{ flex:1,padding:10,borderRadius:11,border:"1px solid #3b82f630",background:"rgba(59,130,246,.08)",color: allResolved ? "#60a5fa" : "#374151",fontWeight:800,cursor: allResolved ? "pointer" : "default",fontSize:".74rem" }}>
                    Editar
                  </button>
                  <button onClick={() => finalizeImport(false)} disabled={!allResolved || !!creating}
                    style={{ flex:1,padding:10,borderRadius:11,border:"none",background: allResolved ? "#22c55e" : "#1a1a24",color: allResolved ? "#fff" : "#4b5563",fontWeight:900,cursor: allResolved ? "pointer" : "default",fontSize:".74rem" }}>
                    {newCount ? `Confirmar (+${newCount} no banco)` : "Confirmar"}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
