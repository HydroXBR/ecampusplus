(function (root) {
  "use strict";

  var LIMIT_SAFE = 7.5;
  var LIMIT_EXEMPT = 8;
  var LIMIT_MF = 5;
  var EPS = 1e-9;

  function ceil1(n) {
    return Math.ceil(n * 10 - 1e-9) / 10;
  }
  function fmt(n, d) {
    if (n === null || n === undefined || isNaN(n)) return "—";
    return Number(n)
      .toFixed(d === undefined ? 2 : d)
      .replace(".", ",");
  }
  function parseNum(v) {
    if (v === null || v === undefined) return NaN;
    var s = String(v).trim().replace(",", ".");
    return s === "" ? NaN : parseFloat(s);
  }

  function mee(avs) {
    var sw = 0,
      sp = 0;
    (avs || []).forEach(function (a) {
      if (a.nota === null || a.nota === undefined || isNaN(a.nota)) return;
      var p = a.peso === null || a.peso === undefined || isNaN(a.peso) ? 1 : a.peso;
      if (p <= 0) return;
      sw += a.nota * p;
      sp += p;
    });
    return sp ? { mee: sw / sp, W: sp } : null;
  }

  function evaluate(m) {
    if (m >= LIMIT_EXEMPT - EPS) return { kind: "bonus", mf: m };
    if (m >= LIMIT_SAFE - EPS)
      return { kind: "pass", mf: (2 * m) / 3, mfMax: (2 * m + 10) / 3 };
    var pfRaw = 3 * LIMIT_MF - 2 * m;
    var pf = ceil1(pfRaw);
    if (pf > 10) return { kind: "fail", pfRaw: pfRaw, pf: pf, mf: (2 * m + 10) / 3 };
    return { kind: "pf", pfRaw: pfRaw, pf: pf, mf: (2 * m + pf) / 3 };
  }

  function notaNecessaria(m, W, w, alvo) {
    return (alvo * (W + w) - m * W) / w;
  }

  function mfDaDisciplina(d) {
    var temNotas = (d.avaliacoes || []).some(function (a) {
      return a.nota !== null && a.nota !== undefined;
    });
    var efetivada = !!(d.efetivacao && /efetiv/i.test(d.efetivacao));
    if (temNotas && d.MF !== null && d.MF !== undefined) {
      return { mf: d.MF, fonte: efetivada ? "efetivada" : "provisoria" };
    }
    var m = mee(d.avaliacoes);
    if (m) return { mf: m.mee, fonte: "projecao" };
    return { mf: null, fonte: "sem-nota" };
  }

  function peso(it, opts) {
    var w = opts.peso === "ch" ? it.ch : it.creditos;
    return w && w > 0 ? w : 0;
  }
  function entra(it, opts) {
    if (it.mf === null || it.mf === undefined || isNaN(it.mf)) return false;
    if (!opts.optativas && it.tipo === "OPTATIVA") return false;
    if (!opts.naoEfetivadas && (it.fonte === "provisoria" || it.fonte === "projecao"))
      return false;
    return peso(it, opts) > 0;
  }
  function somar(itens, opts) {
    var s = 0,
      w = 0,
      n = 0;
    itens.forEach(function (it) {
      if (!entra(it, opts)) return;
      var p = peso(it, opts);
      s += it.mf * p;
      w += p;
      n++;
    });
    return { soma: s, peso: w, n: n, cr: w ? s / w : null };
  }
  function ordenaPeriodos(chaves) {
    return chaves.slice().sort();
  }
  function calcCR(itens, opts) {
    var chaves = ordenaPeriodos(
      Object.keys(
        itens.reduce(function (acc, it) {
          acc[it.periodo] = 1;
          return acc;
        }, {}),
      ),
    );
    var acumulados = [];
    var semestres = chaves.map(function (p) {
      var doPeriodo = itens.filter(function (it) {
        return it.periodo === p;
      });
      var s = somar(doPeriodo, opts);
      acumulados = acumulados.concat(doPeriodo);
      var a = somar(acumulados, opts);
      return { periodo: p, cr: s.cr, peso: s.peso, n: s.n, crAcum: a.cr };
    });
    var total = somar(itens, opts);
    var semPeso = itens.filter(function (it) {
      return it.mf !== null && it.mf !== undefined && peso(it, opts) === 0;
    });
    return {
      cumulativo: total.cr,
      pesoTotal: total.peso,
      soma: total.soma,
      n: total.n,
      semestres: semestres,
      semPeso: semPeso,
    };
  }
  function mediaParaCR(soma, pesoTotal, w, alvo) {
    return w > 0 ? (alvo * (pesoTotal + w) - soma) / w : null;
  }

  function periodoLabel(chave) {
    var p = String(chave).split("/");
    var rot = { 1: "1º sem", 2: "2º sem", 3: "Férias 1", 4: "Férias 2", 5: "Especial" };
    return p[0] + " · " + (rot[p[1]] || p[1]);
  }
  function chaveDeTexto(txt) {
    var m = String(txt || "").match(/(\d{4})\D+(\d)\s*[°º]?\s*Semestre/i);
    if (m) return m[1] + "/" + m[2];
    var f = String(txt || "").match(/(\d{4}).*F[eé]rias\s*(\d)/i);
    if (f) return f[1] + "/" + (Number(f[2]) + 2);
    return null;
  }
  function chaveDeCodigo(ano, cod) {
    var m = { 201: 1, 202: 2, 203: 3, 204: 4, 401: 5 };
    return ano + "/" + (m[cod] || cod);
  }

  function parseHistorico(linhas) {
    var out = {
      aluno: {},
      disciplinas: [],
      aVencer: [],
    };
    var periodo = null,
      tipo = "OBRIGATORIA",
      modoVencer = false,
      periodoIdeal = null;
    var rowRe =
      /^([A-Z]{2,4}\d{3,4})\s+(.+?)\s+(\d{1,2})\s+(\d{1,3})\s+(\d{1,2}[.,]\d{1,2}|\*{3,})\s+(.+?)\s*$/;
    var vencerRe = /^([A-Z]{2,4}\d{3,4})\s+(.+?)\s+(\d{1,2})\s+(\d{1,3})\s*$/;
    var A = out.aluno;

    linhas.forEach(function (raw) {
      var l = raw.replace(/\s+/g, " ").trim();
      if (!l) return;
      var m;

      if ((m = l.match(/Aluno:\s*(\d+)\s*-\s*(.+?)(?:\s+Data de Nascimento:\s*(\d{2}\/\d{2}\/\d{4}))?(?:\s+Sexo:.*)?$/))) {
        A.matricula = m[1];
        A.nome = m[2].replace(/\s+Data de Nascimento.*/, "").trim();
        if (m[3]) A.nascimento = m[3];
      }
      if (!A.cpf && (m = l.match(/CPF:\s*([\d.\-]{11,14})/))) A.cpf = m[1].replace(/\D/g, "");
      if (!A.curso && (m = l.match(/Curso:\s*(.+?)\s+Turno:\s*(\S+)/))) {
        A.curso = m[1].trim();
        A.turno = m[2];
      }
      if (!A.ingresso && (m = l.match(/Ano\/Per[ií]odo Ingresso:\s*(.+)$/))) A.ingresso = m[1].trim();
      if (!A.curriculo && (m = l.match(/Vers[aã]o \(Curr[ií]culo\)\s*:\s*(\S+)/))) A.curriculo = m[1];
      if (!A.situacao && (m = l.match(/Situa[cç][aã]o do Aluno:\s*(.+?)(?:\s{2,}|\s+Ano\/Per|$)/))) A.situacao = m[1].trim();

      if (/^OBRIGAT[ÓO]RIAS$/i.test(l)) {
        tipo = "OBRIGATORIA";
        modoVencer = false;
        return;
      }
      if (/^OPTATIVAS$/i.test(l)) {
        tipo = "OPTATIVA";
        modoVencer = false;
        return;
      }
      if (/DISCIPLINAS A VENCER/i.test(l)) {
        modoVencer = true;
        return;
      }
      if ((m = l.match(/^Per[ií]odo Ideal:\s*(\d+)/i))) {
        periodoIdeal = Number(m[1]);
        return;
      }
      if ((m = l.match(/^Per[ií]odo:\s*(\d)\s*[°º]?\s*Semestre de (\d{4})/i))) {
        periodo = m[2] + "/" + m[1];
        modoVencer = false;
        return;
      }

      if (modoVencer) {
        if ((m = l.match(vencerRe)))
          out.aVencer.push({
            codigo: m[1],
            nome: m[2],
            creditos: Number(m[3]),
            ch: Number(m[4]),
            periodoIdeal: periodoIdeal,
          });
        return;
      }
      if (periodo && (m = l.match(rowRe))) {
        var media = /\*/.test(m[5]) ? null : parseFloat(m[5].replace(",", "."));
        out.disciplinas.push({
          codigo: m[1],
          nome: m[2],
          creditos: Number(m[3]),
          ch: Number(m[4]),
          media: media,
          situacao: m[6],
          periodo: periodo,
          tipo: tipo,
        });
      }
    });
    return out;
  }

  function montarItens(notasPorPeriodo, hist, manual) {
    manual = manual || {};
    var porChave = {};
    var meta = {};

    if (hist) {
      hist.disciplinas.forEach(function (h) {
        meta[h.codigo] = { creditos: h.creditos, ch: h.ch, tipo: h.tipo, nome: h.nome };
        var concluida = h.media !== null && h.media !== undefined;
        porChave[h.periodo + "|" + h.codigo] = {
          codigo: h.codigo,
          nome: h.nome,
          periodo: h.periodo,
          tipo: h.tipo,
          creditos: h.creditos,
          ch: h.ch,
          mf: concluida ? h.media : null,
          fonte: concluida ? "efetivada" : "sem-nota",
          situacao: h.situacao,
          avaliacoes: [],
          turma: null,
          faltas: null,
          origem: "historico",
        };
      });
    }

    Object.keys(notasPorPeriodo || {}).forEach(function (periodo) {
      var dados = notasPorPeriodo[periodo];
      (dados.disciplinas || []).forEach(function (d) {
        var k = periodo + "|" + d.codigo;
        var mat = root.EC_MATRIZ ? root.EC_MATRIZ.info(d.codigo, d.nome) : null;
        var m = meta[d.codigo] || mat || {};
        var man = manual[d.codigo] || {};
        var it =
          porChave[k] ||
          (porChave[k] = {
            codigo: d.codigo,
            periodo: periodo,
            tipo: m.tipo || "OBRIGATORIA",
            creditos: man.creditos || m.creditos || null,
            ch: man.ch || m.ch || null,
            mf: null,
            fonte: "sem-nota",
            origem: "notas",
          });
        it.nome = d.nome || it.nome || d.codigo;
        it.turma = d.turma;
        it.avaliacoes = d.avaliacoes || [];
        it.faltas = d.faltas;
        it.ME = d.ME;
        it.PF = d.PF;
        it.MFsite = d.MF;
        it.efetivacao = d.efetivacao;
        it.situacaoSite = d.situacao;
        var est = mfDaDisciplina(d);
        if (!(it.origem === "historico" && it.fonte === "efetivada" && it.mf !== null)) {
          it.mf = est.mf;
          it.fonte = est.fonte;
        }
        if (!it.creditos) it.creditos = man.creditos || m.creditos || null;
        if (!it.ch) it.ch = man.ch || m.ch || null;
        it.manual = !!(man.creditos || man.ch);
      });
    });

    return Object.keys(porChave)
      .map(function (k) {
        return porChave[k];
      })
      .sort(function (a, b) {
        return a.periodo === b.periodo
          ? a.codigo.localeCompare(b.codigo)
          : a.periodo.localeCompare(b.periodo);
      });
  }

  function situacaoFinal(it) {
    var efet = it.fonte === "efetivada";
    var st = String(it.situacaoSite || "").toUpperCase().trim();
    var txt = String(it.situacao || "");
    var cod = null;
    if (/^(AP|RN|RF)$/.test(st)) cod = st;
    else if (/aprov/i.test(txt)) cod = "AP";
    else if (/falta/i.test(txt)) cod = "RF";
    else if (/reprov|nota/i.test(txt)) cod = "RN";
    if (!cod && it.PF !== null && it.PF !== undefined && it.mf !== null && it.mf !== undefined) cod = it.mf >= LIMIT_MF ? "AP" : "RN";
    if (!cod && efet && it.mf !== null && it.mf !== undefined) cod = it.mf >= LIMIT_MF ? "AP" : "RN";
    return { cod: cod, efetivado: efet };
  }

  var api = {
    LIMIT_SAFE: LIMIT_SAFE,
    LIMIT_EXEMPT: LIMIT_EXEMPT,
    LIMIT_MF: LIMIT_MF,
    ceil1: ceil1,
    fmt: fmt,
    parseNum: parseNum,
    mee: mee,
    evaluate: evaluate,
    notaNecessaria: notaNecessaria,
    mfDaDisciplina: mfDaDisciplina,
    calcCR: calcCR,
    somar: somar,
    mediaParaCR: mediaParaCR,
    periodoLabel: periodoLabel,
    chaveDeTexto: chaveDeTexto,
    chaveDeCodigo: chaveDeCodigo,
    parseHistorico: parseHistorico,
    montarItens: montarItens,
    situacaoFinal: situacaoFinal,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.EC = api;
})(typeof window !== "undefined" ? window : globalThis);
