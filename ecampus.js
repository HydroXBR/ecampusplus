(function () {
  "use strict";
  var EC = window.EC;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  var fmt = EC.fmt;
  var SID_KEY = "medtasks_ecampus_sid";
  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} },
  };

  var st = {
    sid: store.get(SID_KEY),
    perfil: null,
    notas: {},
    hist: null,
    manual: {},
    opts: { peso: "ch", optativas: true, naoEfetivadas: true },
    itens: [],
    cr: null,
    periodoSel: null,
    savedAt: null,
    rank: null,
    rankSent: null,
    rankLoading: false,
    rankErr: null,
    faltas: [],
    sim: [],
    hor: null,
    horLoaded: false,
  };

  function setMsg(el, t, type) { el.textContent = t || ""; el.className = "msg" + (type ? " " + type : ""); }
  function headers() { var h = { "Content-Type": "application/json" }; if (st.sid) h["x-ecampus-sid"] = st.sid; return h; }
  function api(path, opt) {
    opt = opt || {};
    opt.headers = Object.assign(headers(), opt.headers || {});
    return fetch(path, opt).then(function (r) {
      if (r.status === 401) { sessaoExpirou(); throw new Error("Sessão expirada. Entre de novo."); }
      return r;
    });
  }
  function cacheKey() { return "ec:v1:" + (st.perfil && st.perfil.matricula || "x"); }
  function salvar() {
    st.savedAt = Date.now();
    store.set(cacheKey(), JSON.stringify({ notas: st.notas, hist: st.hist, manual: st.manual, opts: st.opts, savedAt: st.savedAt }));
  }
  function carregarCache() {
    var raw = store.get(cacheKey()); if (!raw) return false;
    try {
      var d = JSON.parse(raw);
      st.notas = d.notas || {}; st.hist = d.hist || null; st.manual = d.manual || {};
      st.opts = Object.assign(st.opts, d.opts || {}); st.opts.peso = "ch"; st.savedAt = d.savedAt || null;
      return Object.keys(st.notas).length > 0 || !!st.hist;
    } catch (e) { return false; }
  }
  function nomeCompleto() { return (st.perfil && st.perfil.nome) || (st.hist && st.hist.aluno.nome) || ""; }
  function cursoNome() { return (st.hist && st.hist.aluno.curso) || ""; }
  function aprovada(it) { return EC.situacaoFinal(it).cod === "AP"; }
  function optsCheio() { return Object.assign({}, st.opts, { naoEfetivadas: true }); }

  var loginView = $("#loginView"), appView = $("#appView");
  function mostrarLogin() {
    loginView.hidden = false; appView.hidden = true;
    if (conn.ok) pintarConn("ok", "Conectado"); else rodarChecagem();
  }

  var conn = { ok: false, running: false, force: false };
  function pintarConn(estado, txt) {
    var el = $("#conn"); if (!el) return;
    el.dataset.state = estado; $("#connTxt").textContent = txt;
    $("#connRetry").hidden = !(estado === "slow" || estado === "fail");
    $("#connForce").hidden = estado !== "fail";
    $("#loginBtn").disabled = !(estado === "ok" || conn.force);
  }
  function rodarChecagem() {
    if (conn.running) return Promise.resolve();
    conn.running = true; conn.ok = false;
    pintarConn("check", "Verificando conexão com o servidor…");
    var tentativa = 0;
    var lento = setTimeout(function () {
      if (conn.running) pintarConn("slow", "Demorando mais que o normal. Aguarde um pouco ou recarregue a página.");
    }, 6000);
    function uma() {
      tentativa++;
      var ctl = new AbortController(), kill = setTimeout(function () { ctl.abort(); }, 10000);
      return fetch("/api/ecampus/saude", { cache: "no-store", signal: ctl.signal })
        .then(function (r) { return r.json(); })
        .catch(function () { return { ok: false }; })
        .then(function (j) { clearTimeout(kill); return j; });
    }
    function ciclo() {
      return uma().then(function (j) {
        if (j && j.ok) return true;
        if (tentativa >= 3) return false;
        return new Promise(function (r) { setTimeout(r, 1500); }).then(ciclo);
      });
    }
    return ciclo().then(function (ok) {
      clearTimeout(lento); conn.running = false; conn.ok = ok;
      if (ok) pintarConn("ok", "Conectado ao servidor e ao banco de dados.");
      else pintarConn("fail", "Não consegui conectar ao servidor. Recarregue a página para tentar de novo.");
    });
  }
  $("#connRetry").addEventListener("click", function () { location.reload(); });
  $("#connForce").addEventListener("click", function () { conn.force = true; pintarConn("fail", "Entrando sem garantia de ranking. O ranking tenta de novo depois."); });
  function sessaoExpirou() { st.sid = null; store.del(SID_KEY); mostrarLogin(); setMsg($("#loginMsg"), "Sessão expirada. Entre novamente.", "err"); }

  function formatCPF(v) {
    var d = v.replace(/\D/g, "").slice(0, 11);
    return d.replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d)/, "$1.$2").replace(/(\d{3})(\d{1,2})$/, "$1-$2");
  }
  $("#cpf").addEventListener("input", function (e) { e.target.value = formatCPF(e.target.value); });
  $("#togglePass").addEventListener("click", function () {
    var s = $("#senha"), mostra = s.type === "password"; s.type = mostra ? "text" : "password";
    this.innerHTML = '<i class="fas ' + (mostra ? "fa-eye-slash" : "fa-eye") + '"></i>';
  });
  $("#loginForm").addEventListener("submit", function (e) {
    e.preventDefault();
    if (!conn.ok && !conn.force) return setMsg($("#loginMsg"), "Aguarde a verificação da conexão terminar.", "err");
    var usuario = $("#cpf").value.replace(/\D/g, ""), senha = $("#senha").value, btn = $("#loginBtn");
    if (usuario.length !== 11) return setMsg($("#loginMsg"), "CPF precisa ter 11 dígitos.", "err");
    if (!senha) return setMsg($("#loginMsg"), "Informe a senha.", "err");
    btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Entrando...';
    setMsg($("#loginMsg"), "Contatando eCampus...");
    fetch("/api/ecampus/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ usuario: usuario, senha: senha }) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j.success) return setMsg($("#loginMsg"), j.reason || "Falha no login.", "err");
        st.sid = j.sid; store.set(SID_KEY, j.sid); $("#senha").value = "";
        setMsg($("#loginMsg"), "");
        entrar(j.usuario);
      })
      .catch(function (err) { setMsg($("#loginMsg"), "Erro de rede: " + err.message, "err"); })
      .then(function () { btn.disabled = false; btn.innerHTML = '<i class="fas fa-unlock"></i> Entrar'; });
  });
  $("#logoutBtn").addEventListener("click", function () {
    fetch("/api/ecampus/logout", { method: "POST", headers: headers(), body: JSON.stringify({ sid: st.sid }) }).catch(function () {});
    st.sid = null; store.del(SID_KEY); st.perfil = null; mostrarLogin(); setMsg($("#loginMsg"), "Sessão encerrada.");
  });
  $("#wipeBtn").addEventListener("click", function () {
    if (!confirm("Apagar notas, histórico e ajustes salvos neste navegador?")) return;
    store.del(cacheKey()); st.notas = {}; st.hist = null; st.manual = {}; recompute();
    setMsg($("#syncMsg"), "Dados locais apagados.", "ok");
  });

  function entrar(usuario) {
    loginView.hidden = true; appView.hidden = false;
    st.perfil = { nome: null, matricula: null, cpf: usuario };
    st.rank = null; st.rankSent = null; st.rankErr = null; st.faltas = []; st.hor = null; st.horLoaded = false;
    pintarQuem();
    api("/api/ecampus/perfil").then(function (r) { return r.json(); }).then(function (j) {
      if (j.success) st.perfil = { nome: j.nome, matricula: j.matricula, cpf: j.cpf || usuario };
    }).catch(function () {}).then(function () {
      var tinha = carregarCache();
      pintarQuem(); syncOptsUI(); recompute();
      carregarFaltas(); iniciarAvisos();
      if (tinha) atualizarRanking();
      if (!tinha) syncAll(); else setMsg($("#syncMsg"), "Dados do cache" + (st.savedAt ? " de " + new Date(st.savedAt).toLocaleString("pt-BR") : "") + ". Toque em “Sincronizar tudo” para atualizar.");
    });
  }
  function pintarQuem() {
    var n = nomeCompleto() || "Estudante";
    $("#whoNome").textContent = n;
    $("#avatar").textContent = n.trim().charAt(0).toUpperCase();
    $("#whoSub").textContent = [st.perfil && st.perfil.matricula, cursoNome()].filter(Boolean).join(" · ") || "eCampus conectado";
  }
  function checarSessao() {
    if (!st.sid) return mostrarLogin();
    fetch("/api/ecampus/status", { headers: headers() }).then(function (r) { return r.json(); }).then(function (j) {
      if (j.logged) entrar(j.usuario); else { st.sid = null; store.del(SID_KEY); mostrarLogin(); }
    }).catch(mostrarLogin);
  }

  function buscarPeriodo(ano, cod) {
    return api("/api/ecampus/notas?ano=" + ano + "&periodo=" + cod).then(function (r) { return r.json(); });
  }
  var syncing = false, MAX_ANOS = 8;
  function syncAll() {
    if (syncing) return; syncing = true;
    var fim = new Date().getFullYear(), ini = fim - MAX_ANOS + 1;
    var m = st.hist && st.hist.aluno.ingresso && st.hist.aluno.ingresso.match(/(\d{4})/);
    if (m) ini = Math.max(ini, Number(m[1]));
    var bar = $("#syncBar"), fill = $("i", bar), btn = $("#syncBtn"), feitos = 0, falhas = 0, total = (fim - ini + 1) * 2;
    bar.hidden = false; fill.style.width = "0"; btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Sincronizando';
    var achou = false;
    return (async function () {
      for (var a = fim; a >= ini; a--) {
        var vazioAno = true, falhouAno = false;
        for (var c = 202; c >= 201; c--) {
          setMsg($("#syncMsg"), "Buscando " + a + " · " + (c === 201 ? "1º" : "2º") + " semestre...");
          try {
            var j = await buscarPeriodo(a, c);
            if (j.success && j.data.disciplinas.length) { st.notas[EC.chaveDeCodigo(a, c)] = j.data; vazioAno = false; achou = true; }
            else if (!j.success) { falhas++; falhouAno = true; }
          } catch (e) { falhas++; falhouAno = true; if (!st.sid) return; }
          feitos++; fill.style.width = Math.min(100, feitos / total * 100) + "%";
        }
        if (achou && vazioAno && !falhouAno) break;
      }
    })().then(function () {
      salvar(); recompute(); atualizarRanking();
      var n = Object.keys(st.notas).length;
      setMsg($("#syncMsg"), n + " período(s) com notas." + (falhas ? " " + falhas + " consulta(s) falharam (o eCampus oscila, tente de novo)." : ""), falhas ? "err" : "ok");
    }).catch(function (e) { setMsg($("#syncMsg"), e.message, "err"); }).then(function () {
      syncing = false; btn.disabled = false; btn.innerHTML = '<i class="fas fa-rotate"></i> Sincronizar tudo';
      setTimeout(function () { bar.hidden = true; }, 600);
    });
  }
  $("#syncBtn").addEventListener("click", syncAll);

  function recompute() {
    st.itens = EC.montarItens(st.notas, st.hist, st.manual);
    st.cr = EC.calcCR(st.itens, st.opts);
    pintarQuem(); renderGeral(); renderNotas(); renderCR(); renderDocs(); renderRank();
  }

  $$("#tabs button").forEach(function (b) {
    b.addEventListener("click", function () {
      $$("#tabs button").forEach(function (x) { x.classList.toggle("on", x === b); });
      $$(".pane").forEach(function (p) { p.hidden = p.id !== "pane-" + b.dataset.tab; });
      if (b.dataset.tab === "docs") renderDocs();
      if (b.dataset.tab === "horarios") carregarHorarios(false);
    });
  });

  function tile(label, valor, extra, delay) {
    return '<div class="tile" style="animation-delay:' + delay + 'ms"><small>' + label + "</small><b>" + valor + "</b>" + (extra || "") + "</div>";
  }
  function totaisCurso() {
    var tot = window.EC_MATRIZ ? window.EC_MATRIZ.totalObrigatoriasCH : 0, cur = 0;
    st.itens.forEach(function (it) { if (it.tipo === "OBRIGATORIA" && aprovada(it) && it.ch) cur += it.ch; });
    return tot ? { total: tot, cursados: cur } : null;
  }
  function renderGeral() {
    var cr = st.cr, v = cr.cumulativo;
    $("#crBig").textContent = v == null ? "—" : fmt(v);
    $("#crSub").textContent = v == null ? "" : cr.pesoTotal + " h · " + cr.n + " disc.";
    var prov = st.itens.filter(function (i) { return (i.fonte === "provisoria" || i.fonte === "projecao") && i.mf != null; }).length;
    var chip = $("#crChip");
    if (v == null) { chip.className = "chip"; chip.textContent = "Sincronize para calcular"; }
    else { chip.className = "chip " + (v >= 8 ? "ok" : v >= 5 ? "pf" : "bad"); chip.textContent = v >= 9 ? "Nível ranking" : v >= 8 ? "Muito bom" : v >= 7 ? "Bom" : v >= 5 ? "Dá pra subir" : "Atenção"; }
    var nota = "CR = Σ(média × carga horária) ÷ Σ carga horária, todos os períodos.";
    if (prov && st.opts.naoEfetivadas) nota += " Inclui " + prov + " nota(s) ainda não efetivada(s): é uma estimativa.";
    if (cr.semPeso.length) nota += " " + cr.semPeso.length + " disciplina(s) sem carga horária ficaram de fora (veja a aba CR).";
    $("#crNote").textContent = nota;

    var sems = cr.semestres, ult = sems.length ? sems[sems.length - 1] : null;
    var t = totaisCurso(), apr = st.itens.filter(aprovada).length, chOk = st.itens.reduce(function (s, i) { return s + (aprovada(i) && i.ch ? i.ch : 0); }, 0);
    var pct = t && t.total ? Math.round(t.cursados / t.total * 100) : null;
    $("#tiles").innerHTML =
      tile("CR do último semestre", ult && ult.cr != null ? fmt(ult.cr) : "—", ult ? '<small>' + EC.periodoLabel(ult.periodo) + "</small>" : "", 0) +
      tile("Carga horária aprovada", chOk ? chOk + " h" : "—", "", 60) +
      tile("Disciplinas aprovadas", apr, "", 120) +
      tile("Progresso do curso", pct == null ? "—" : pct + "%", pct == null ? "<small>sincronize para calcular</small>" : '<div class="bar"><i style="width:' + pct + '%"></i></div><small>' + t.cursados + " de " + t.total + " h obrigatórias</small>", 180) +
      '<div class="tile wide" id="rankTile" role="button" tabindex="0" style="animation-delay:240ms">' + rankTileInner() + "</div>";

    $("#chartSem").innerHTML = sems.length ? chartSem(sems) : '<div class="empty">Sem dados ainda.</div>';
    renderPainel();
  }
  function chartSem(sems) {
    var W = 560, H = 230, pl = 30, pr = 10, pt = 18, pb = 34, n = sems.length;
    var slot = (W - pl - pr) / n, bw = Math.min(58, slot * 0.55);
    var y = function (v) { return pt + (H - pt - pb) * (1 - v / 10); };
    var g = "";
    [0, 2.5, 5, 7.5, 10].forEach(function (v) {
      g += '<line x1="' + pl + '" x2="' + (W - pr) + '" y1="' + y(v) + '" y2="' + y(v) + '" stroke="#0b120e" stroke-opacity="' + (v === 5 ? ".5" : ".12") + '" ' + (v === 5 ? 'stroke-dasharray="4 3"' : "") + "/>" +
        '<text x="' + (pl - 5) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + v + "</text>";
    });
    var bars = "", pts = [], dots = "";
    sems.forEach(function (s, i) {
      var cx = pl + slot * i + slot / 2;
      if (s.cr != null) {
        bars += '<rect x="' + (cx - bw / 2) + '" y="' + y(s.cr) + '" width="' + bw + '" height="' + (y(0) - y(s.cr)) + '" style="fill:var(--green)" stroke="#0b120e" stroke-width="2"><animate attributeName="height" from="0" to="' + (y(0) - y(s.cr)) + '" dur=".7s" fill="freeze"/><animate attributeName="y" from="' + y(0) + '" to="' + y(s.cr) + '" dur=".7s" fill="freeze"/></rect>' +
          '<text x="' + cx + '" y="' + (y(s.cr) - 6) + '" text-anchor="middle" style="fill:#0b120e;font-weight:700">' + fmt(s.cr) + "</text>";
      }
      if (s.crAcum != null) { pts.push(cx + "," + y(s.crAcum)); dots += '<circle cx="' + cx + '" cy="' + y(s.crAcum) + '" r="5" style="fill:var(--lime)" stroke="#0b120e" stroke-width="2"/>'; }
      var p = s.periodo.split("/");
      bars += '<text x="' + cx + '" y="' + (H - 12) + '" text-anchor="middle">' + p[0].slice(2) + "." + p[1] + "</text>";
    });
    return '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="CR por semestre">' + g + bars +
      (pts.length > 1 ? '<polyline points="' + pts.join(" ") + '" fill="none" stroke="#0b120e" stroke-width="2.5"/>' : "") + dots +
      '<text x="' + (W - pr) + '" y="12" text-anchor="end">barra = semestre · ponto = acumulado</text></svg>';
  }
  var SELO = { AP: "Aprovado", RN: "Reprovado por nota", RF: "Reprovado por falta" };
  function ultimoSemestre() { var s = st.cr && st.cr.semestres; return s && s.length ? s[s.length - 1].periodo : null; }
  function svgBarrasH(linhas, max, marcas) {
    var W = 560, rh = 30, pl = 150, pr = 60, H = linhas.length * rh + 16;
    var x = function (v) { return pl + (W - pl - pr) * Math.min(1, v / max); };
    var g = "";
    (marcas || []).forEach(function (m) {
      g += '<line x1="' + x(m.v) + '" x2="' + x(m.v) + '" y1="2" y2="' + (H - 14) + '" stroke="#0b120e" stroke-opacity=".35" stroke-dasharray="3 3"/><text x="' + x(m.v) + '" y="' + (H - 2) + '" text-anchor="middle">' + m.t + "</text>";
    });
    linhas.forEach(function (l, i) {
      var y = 6 + i * rh, w = Math.max(3, x(l.v) - pl), nome = l.label.length > 22 ? l.label.slice(0, 21) + "…" : l.label;
      g += '<text x="' + (pl - 8) + '" y="' + (y + 15) + '" text-anchor="end">' + esc(nome) + '</text><rect x="' + pl + '" y="' + y + '" width="' + w + '" height="20" style="fill:' + l.cor + '" stroke="#0b120e" stroke-width="2"/><text x="' + (pl + w + 6) + '" y="' + (y + 15) + '" style="fill:#0b120e;font-weight:700">' + esc(l.txt) + "</text>";
    });
    return '<svg viewBox="0 0 ' + W + " " + H + '" role="img">' + g + "</svg>";
  }
  function svgDist(itens) {
    var b = [["< 5", 0, "var(--coral)"], ["5–6,9", 0, "var(--amber)"], ["7–7,9", 0, "#8a9a3a"], ["8–8,9", 0, "var(--green)"], ["9–10", 0, "#0b120e"]];
    itens.forEach(function (i) { if (i.mf == null) return; b[i.mf < 5 ? 0 : i.mf < 7 ? 1 : i.mf < 8 ? 2 : i.mf < 9 ? 3 : 4][1]++; });
    var mx = Math.max.apply(null, b.map(function (x) { return x[1]; }).concat([1]));
    var W = 560, H = 210, pl = 14, pr = 14, pt = 26, pb = 34, slot = (W - pl - pr) / 5, bw = slot * 0.6, g = "";
    b.forEach(function (x, i) {
      var cx = pl + slot * i + slot / 2, h = (H - pt - pb) * (x[1] / mx), y = H - pb - h;
      g += '<rect x="' + (cx - bw / 2) + '" y="' + y + '" width="' + bw + '" height="' + Math.max(h, 2) + '" style="fill:' + x[2] + '" stroke="#0b120e" stroke-width="2"/><text x="' + cx + '" y="' + (y - 6) + '" text-anchor="middle" style="fill:#0b120e;font-weight:700">' + x[1] + '</text><text x="' + cx + '" y="' + (H - 12) + '" text-anchor="middle">' + x[0] + "</text>";
    });
    return '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Distribuição das notas">' + g + "</svg>";
  }
  function renderPainel() {
    var cr = st.cr, ult = ultimoSemestre(), doSem = st.itens.filter(function (i) { return i.periodo === ult; });
    var res = $("#resumo"), al = $("#alertas");
    if (!st.itens.length) {
      res.innerHTML = '<li class="empty">Sincronize para ver o resumo.</li>'; al.innerHTML = '<div class="empty">Nada por aqui ainda.</div>';
      $("#chartDist").innerHTML = '<div class="empty">Sem dados ainda.</div>'; $("#chartDisc").innerHTML = '<div class="empty">Sem dados ainda.</div>'; $("#chartFaltas").innerHTML = '<div class="empty">Sem dados ainda.</div>';
      return;
    }
    var stat = doSem.map(function (it) { return { it: it, s: statusDisciplina(it), f: infoFaltas(it) }; });
    var aprov = stat.filter(function (x) { return x.s.final && x.s.kind === "AP"; }).length;
    var reprov = stat.filter(function (x) { return x.s.final && x.s.kind !== "AP"; }).length;
    var precisaPF = stat.filter(function (x) { return !x.s.final && x.s.kind === "pf"; });
    var risco = stat.filter(function (x) { return !x.s.final && x.s.kind === "fail"; });
    var semNota = stat.filter(function (x) { return x.it.mf == null; }).length;
    var totFalt = stat.reduce(function (a, x) { return a + x.f.usado; }, 0);
    var b = "carga horária";
    var li = function (ic, t) { return '<li><i class="fas ' + ic + '"></i><span>' + t + "</span></li>"; };
    res.innerHTML =
      li("fa-gauge-high", "<b>CR acumulado " + fmt(cr.cumulativo) + "</b> (por " + b + "), em " + cr.semestres.length + " semestre(s) e " + cr.n + " disciplina(s) com nota.") +
      (ult ? li("fa-calendar", "<b>" + EC.periodoLabel(ult) + ":</b> " + doSem.length + " disciplina(s). " + aprov + " aprovada(s), " + precisaPF.length + " precisando de PF, " + risco.length + " em risco" + (reprov ? ", " + reprov + " reprovada(s)" : "") + (semNota ? ", " + semNota + " sem nota" : "") + ".") : "") +
      li("fa-user-clock", totFalt ? "<b>" + totFalt + " falta(s)</b> contadas neste semestre." : "Nenhuma falta contada neste semestre.");
    var itens = [];
    precisaPF.forEach(function (x) { itens.push(["pf", x.it, x.it.nome + ": precisa de <b>" + fmt(x.s.pf, 1) + "</b> na PF"]); });
    risco.forEach(function (x) { itens.push(["bad", x.it, x.it.nome + ": mesmo com 10 na PF não fecha MF 5"]); });
    stat.forEach(function (x) { if (x.f.pct != null && x.f.pct >= 75) itens.push([x.f.pct >= 100 ? "bad" : "pf", x.it, x.it.nome + ": faltas em <b>" + Math.round(x.f.pct) + "%</b> do limite (" + x.f.usado + " de " + x.f.lim + ")"]); });
    var provis = stat.filter(function (x) { return x.it.fonte === "provisoria" || x.it.fonte === "projecao"; }).length;
    if (provis) itens.push(["", null, provis + " nota(s) ainda não efetivada(s): o CR é uma estimativa"]);
    if (cr.semPeso.length) itens.push(["", null, cr.semPeso.length + " disciplina(s) sem " + b + " (veja a aba CR)"]);
    al.innerHTML = itens.length ? itens.map(function (x) {
      return '<' + (x[1] ? 'button' : 'div') + ' class="al ' + x[0] + '"' + (x[1] ? ' data-key="' + esc(x[1].periodo + "|" + x[1].codigo) + '"' : "") + '><i class="fas ' + (x[0] === "bad" ? "fa-circle-exclamation" : x[0] === "pf" ? "fa-triangle-exclamation" : "fa-circle-info") + '"></i><span>' + x[2] + "</span></" + (x[1] ? "button" : "div") + ">";
    }).join("") : '<div class="al ok"><i class="fas fa-circle-check"></i><span>Tudo em dia por enquanto 🎉</span></div>';
    $("#chartDist").innerHTML = svgDist(st.itens);
    var comMf = doSem.filter(function (i) { var m = EC.mee(i.avaliacoes); return i.mf != null || m; });
    $("#chartDisc").innerHTML = comMf.length ? svgBarrasH(comMf.map(function (i) {
      var m = EC.mee(i.avaliacoes), v = i.mf != null ? i.mf : m.mee;
      return { label: i.nome || i.codigo, v: v, txt: fmt(v, 1), cor: v < 5 ? "var(--coral)" : v < 7.5 ? "var(--amber)" : "var(--green)" };
    }), 10, [{ v: 5, t: "5" }, { v: 7.5, t: "7,5" }]) : '<div class="empty">Sem notas neste semestre.</div>';
    var fl = stat.filter(function (x) { return x.f.lim; });
    $("#chartFaltas").innerHTML = fl.length ? svgBarrasH(fl.map(function (x) {
      return { label: x.it.nome || x.it.codigo, v: Math.max(x.f.pct, 1), txt: x.f.usado + "/" + x.f.lim, cor: x.f.pct >= 100 ? "var(--coral)" : x.f.pct > 75 ? "var(--amber)" : "var(--green)" };
    }), 100, [{ v: 100, t: "limite" }]) : '<div class="empty">Sem carga horária para estimar o limite de faltas.</div>';
  }
  $("#alertas").addEventListener("click", function (e) { var b = e.target.closest("button.al"); if (b) abrirModal(b.dataset.key); });

  function statusDisciplina(it) {
    var m = EC.mee(it.avaliacoes), f = EC.situacaoFinal(it);
    if (f.cod) return { cls: f.cod === "AP" ? "ok" : "bad", txt: SELO[f.cod] + (f.efetivado ? " · efetivado" : " · aguarda efetivação"), kind: f.cod, m: m ? m.mee : null, final: true };
    if (!m) return { cls: "", txt: it.mf != null ? "MF " + fmt(it.mf) : "Sem notas", kind: null };
    var ev = EC.evaluate(m.mee);
    if (ev.kind === "bonus") return { cls: "bonus", txt: "Sem PF 🎉", kind: ev.kind, m: m.mee };
    if (ev.kind === "pass") return { cls: "ok", txt: "Aprovado", kind: ev.kind, m: m.mee };
    if (ev.kind === "
