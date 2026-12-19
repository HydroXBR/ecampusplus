import axios from "axios";
import path from "path";
import { dirname } from "path";
import { fileURLToPath } from "url";
import { randomUUID, createHmac } from "crypto";
import { wrapper } from "axios-cookiejar-support";
import { CookieJar } from "tough-cookie";
import { Redis } from "@upstash/redis";
import Ranking from "../database/ranking.js";
import Falta from "../database/faltas.js";
import pkg from "mongoose";
import im from "../db_connect.js";
const mongoose = pkg;

const __dirname = dirname(fileURLToPath(import.meta.url));

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
const comTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
let reconectando = null;

export async function garantirMongo(limiteMs = 8000) {
  const t0 = Date.now();
  const rs = () => mongoose.connection.readyState;
  try {
    if (rs() === 0 || rs() === 3) {
      if (!reconectando) {
        reconectando = Promise.resolve()
          .then(() => im())
          .catch((e) => console.error("[mongo] reconexão falhou:", e.message))
          .finally(() => { reconectando = null; });
      }
      await comTimeout(reconectando, limiteMs).catch(() => {});
    }
    while (rs() !== 1 && Date.now() - t0 < limiteMs) await dormir(200);
    if (rs() !== 1) return false;
    await comTimeout(mongoose.connection.db.admin().ping(), Math.max(1500, limiteMs - (Date.now() - t0)));
    return true;
  } catch (e) {
    console.error("[mongo] verificação falhou:", e.message);
    return false;
  }
}

export default function registrarEcampus(app) {
const ECAMPUS = "https://ecampus.ufam.edu.br/ecampus";

const redis = new Redis({
  url:
    process.env.MEDUFAM116_KV_REST_API_URL ||
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL,
  token:
    process.env.MEDUFAM116_KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN,
});
const SESSION_TTL_S = 30 * 60;

async function salvarSessao(s) {
  await redis.set(
    "ec:" + s.sid,
    { jar: s.jar.toJSON(), usuario: s.usuario, moduloAluno: !!s.moduloAluno, matricula: s.matricula || null },
    { ex: SESSION_TTL_S },
  );
}

function novoClient(jar) {
  return wrapper(
    axios.create({
      jar,
      withCredentials: true,
      maxRedirects: 0,
      validateStatus: () => true,
      timeout: 15000,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
      },
    }),
  );
}

app.post("/api/ecampus/login", async (req, res) => {
  const { usuario, senha } = req.body || {};
  if (!usuario || !senha) {
    return res
      .status(400)
      .json({ success: false, reason: "Informe usuário e senha." });
  }

  const jar = new CookieJar();
  const client = novoClient(jar);

  try {
    await client.get(`${ECAMPUS}/home/login`);

    const body = new URLSearchParams({ usuario, senha, enviar: "Entrar" });
    const resp = await client.post(`${ECAMPUS}/home/loginValida`, body, {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${ECAMPUS}/home/login`,
        Origin: "https://ecampus.ufam.edu.br",
      },
    });

    const location = resp.headers.location || "";
    const sucesso = resp.status === 302 && location.includes("/home/index");

    if (!sucesso) {
      return res.json({
        success: false,
        reason: "Login recusado. Verifique CPF e senha.",
        status: resp.status,
        location,
      });
    }

    const sid = randomUUID();
    await salvarSessao({ sid, jar, usuario, moduloAluno: false });

    res.json({ success: true, sid, usuario });
  } catch (e) {
    console.error("Erro login eCampus:", e.message);
    res.status(500).json({ success: false, reason: e.message });
  }
});

async function getSession(req) {
  const sid = req.headers["x-ecampus-sid"] || req.query.sid;
  if (!sid) return null;
  const d = await redis.get("ec:" + sid);
  if (!d || !d.jar) return null;
  await redis.expire("ec:" + sid, SESSION_TTL_S);
  return {
    sid,
    jar: CookieJar.fromJSON(d.jar),
    usuario: d.usuario,
    moduloAluno: !!d.moduloAluno,
    matricula: d.matricula || null,
  };
}

app.get("/api/ecampus/status", async (req, res) => {
  const s = await getSession(req);
  res.json({ logged: !!s, usuario: s?.usuario || null });
});

app.get("/api/ecampus/proxy", async (req, res) => {
  const s = await getSession(req);
  if (!s)
    return res.status(401).json({ success: false, reason: "Sessão expirada." });

  const path = req.query.path;
  if (!path || !path.startsWith("/")) {
    return res.status(400).json({ success: false, reason: "path inválido" });
  }

  try {
    const client = novoClient(s.jar);
    const r = await client.get(`${ECAMPUS}${path}`);
    await salvarSessao(s);
    res.status(r.status).send(r.data);
  } catch (e) {
    res.status(500).json({ success: false, reason: e.message });
  }
});

app.post("/api/ecampus/logout", async (req, res) => {
  const sid = req.headers["x-ecampus-sid"] || req.body?.sid;
  if (sid) await redis.del("ec:" + sid);
  res.json({ success: true });
});

app.get("/ecampus", function (req, res) {
  console.log("Access ECAMPUS: " + new Date());
  res.sendFile(path.join(__dirname, "..", "interface", "ecampus.html"));
});

function cleanText(s) {
  s = (s || "").replace(/<html>[\s\S]*?<\/html>/gi, " ");
  s = s.replace(/Grails Runtime Exception[\s\S]*?<\/body>/gi, " ");
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&deg;/g, "°")
    .replace(/&aacute;/g, "á")
    .replace(/&eacute;/g, "é")
    .replace(/&iacute;/g, "í")
    .replace(/&oacute;/g, "ó")
    .replace(/&uacute;/g, "ú")
    .replace(/&atilde;/g, "ã")
    .replace(/&ccedil;/g, "ç")
    .replace(/&ecirc;/g, "ê")
    .replace(/&ocirc;/g, "ô")
    .replace(/\s+/g, " ")
    .trim();
}

function extractRows(html) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = trRe.exec(html)) !== null) {
    rows.push(m[1]);
  }
  return rows;
}

function extractCells(trHtml) {
  const cells = [];
  const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
  let m;
  while ((m = tdRe.exec(trHtml)) !== null) {
    cells.push(cleanText(m[1]));
  }
  return cells;
}

function num(v) {
  if (v === null || v === undefined) return null;
  const m = String(v).replace(",", ".").trim().match(/^-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : null;
}

function parseNotas(html) {
  const out = {
    matricula: null,
    curso: null,
    ano: null,
    periodo: null,
    periodoAtual: null,
    disciplinas: [],
  };

  const matMatch = html.match(
    /Matr[íi]cula:[\s\S]*?class="value"[^>]*>\s*([^<]+?)\s*</i,
  );
  if (matMatch) out.matricula = cleanText(matMatch[1]);

  const cursoMatch = html.match(
    /Curso:[\s\S]*?class="value"[^>]*>\s*([^<]+?)\s*</i,
  );
  if (cursoMatch) out.curso = cleanText(cursoMatch[1]);

  const perMatch = html.match(
    /Per[íi]odo:[\s\S]*?class="value"[^>]*>\s*([^<]+?)\s*</i,
  );
  if (perMatch) out.periodo = cleanText(perMatch[1]);

  const perAtualMatch = html.match(
    /Per[íi]odo Atual:[\s\S]*?class="value"[^>]*>\s*([^<]+?)\s*</i,
  );
  if (perAtualMatch) out.periodoAtual = cleanText(perAtualMatch[1]);

  const gridRe =
    /<table[^>]*class="[^"]*grid-notas[^"]*"[^>]*>([\s\S]*?)<\/table>/gi;
  const grids = [];
  let gm;
  while ((gm = gridRe.exec(html)) !== null) {
    grids.push(gm[1]);
  }

  if (grids.length === 0) return out;

  const notasHtml = grids[0];

  let headers = [];
  const theadMatch = notasHtml.match(/<thead[^>]*>([\s\S]*?)<\/thead>/i);
  const headerSource = theadMatch ? theadMatch[1] : notasHtml;
  const thRe = /<th[^>]*>([\s\S]*?)<\/th>/gi;
  let thm;
  while ((thm = thRe.exec(headerSource)) !== null) {
    headers.push(cleanText(thm[1]).toUpperCase());
  }

  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trm;
  while ((trm = trRe.exec(notasHtml)) !== null) {
    const trHtml = trm[1];
    if (!/<td/i.test(trHtml)) continue;

    const cells = extractCells(trHtml);
    if (!cells.length) continue;

    const cod = cells[0];
    if (!cod || cod.length > 12 || !/^[A-Z]{2,4}\d{3,4}$/.test(cod)) continue;

    const d = {
      codigo: cod,
      nome: null,
      turma: null,
      avaliacoes: [],
      ME: null,
      PF: null,
      MF: null,
      faltas: null,
      situacao: null,
      efetivacao: null,
    };

    for (let i = 1; i < headers.length; i++) {
      const h = headers[i];
      const val = cells[i];
      if (/^P\d+$/.test(h)) {
        const peso = num(val);
        const nota = num(cells[i + 1]);
        d.avaliacoes.push({ nome: h, peso, nota });
        i++;
      } else if (h === "ME") {
        d.ME = num(val);
      } else if (h === "PF") {
        d.PF = num(val);
      } else if (h === "MF") {
        d.MF = num(val);
      } else if (h === "FT") {
        d.faltas = num(val);
      } else if (h === "ST") {
        d.situacao = val || null;
      } else if (h === "EF") {
        const altMatch = trHtml.match(/alt="([^"]+)"/i);
        d.efetivacao = altMatch ? cleanText(altMatch[1]) : null;
      }
    }

    out.disciplinas.push(d);
  }

  if (grids.length >= 2) {
    const nomesHtml = grids[1];
    const trRe2 = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let trm2;
    while ((trm2 = trRe2.exec(nomesHtml)) !== null) {
      const trHtml = trm2[1];
      if (!/<td/i.test(trHtml)) continue;
      const cells = extractCells(trHtml);
      if (cells.length < 3) continue;
      const cod = cells[0];
      const nome = cells[1];
      const turma = cells[2];
      const d = out.disciplinas.find((x) => x.codigo === cod);
      if (d) {
        d.nome = nome;
        d.turma = turma;
      }
    }
  }

  return out;
}

async function ensureAluno(s, client) {
  if (s.moduloAluno) return null;
  const homeResp = await client.get(`${ECAMPUS}/home/index`);
  const homeHtml = String(homeResp.data || "");
  if (
    homeResp.status === 302 ||
    /loginValida|home\/login/i.test(homeHtml.slice(0, 3000))
  ) {
    return { sessaoCaiu: true };
  }
  const modMatch = homeHtml.match(
    /href="[^"]*\/home\/setModulo\/(\d+)"[^>]*title="Aluno"/i,
  );
  const moduloId = modMatch ? modMatch[1] : "22";
  await client.get(`${ECAMPUS}/home/setModulo/${moduloId}`, {
    headers: { Referer: `${ECAMPUS}/home/index` },
  });
  await client.get(`${ECAMPUS}/home/index`, {
    headers: { Referer: `${ECAMPUS}/home/index` },
  });
  s.moduloAluno = true;
  return null;
}

app.get("/api/ecampus/perfil", async (req, res) => {
  const s = await getSession(req);
  if (!s) return res.status(401).json({ success: false, reason: "Sessão expirada." });
  try {
    const client = novoClient(s.jar);
    const pre = await ensureAluno(s, client);
    if (pre && pre.sessaoCaiu) {
      await redis.del("ec:" + s.sid);
      return res.status(401).json({ success: false, reason: "Sessão expirada no eCampus." });
    }
    const r = await client.get(`${ECAMPUS}/notasEFrequencia/index`, {
      headers: { Referer: `${ECAMPUS}/home/index` },
    });
    await salvarSessao(s);
    const html = String(r.data || "");
    const nome = (html.match(/Bem-vindo\(a\),\s*<strong>\s*([^<]+?)\s*</i) || [])[1] || null;
    const matricula = (html.match(/Aluno\s*-\s*(\d{5,})/i) || [])[1] || null;
    if (matricula && !s.matricula) {
      s.matricula = matricula;
      await salvarSessao(s);
    }
    res.json({ success: true, nome, matricula, cpf: s.usuario });
  } catch (e) {
    res.status(500).json({ success: false, reason: e.message });
  }
});

const REPORTS_OK = new Set([
  "reportHistoricoEscolarAnalitico",
  "reportComprovanteMatricula",
  "reportRegularmenteMatriculadoCodBarras",
]);
app.get("/api/ecampus/report", async (req, res) => {
  const s = await getSession(req);
  if (!s) return res.status(401).json({ success: false, reason: "Sessão expirada." });
  const nome = String(req.query.nome || "");
  if (!REPORTS_OK.has(nome)) return res.status(400).json({ success: false, reason: "relatório não permitido" });
  try {
    const client = novoClient(s.jar);
    const pre = await ensureAluno(s, client);
    if (pre && pre.sessaoCaiu) return res.status(401).json({ success: false, reason: "Sessão expirada no eCampus." });
    const url0 = `${ECAMPUS}/${nome}/index`;
    const opts = {
      responseType: "arraybuffer",
      headers: { Referer: `${ECAMPUS}/home/index`, Accept: "application/pdf,text/html,*/*;q=0.8" },
    };
    let r = await pegarComRedirect(client, url0, opts);
    if (r.sessaoCaiu) return res.status(401).json({ success: false, reason: "Sessão expirada no eCampus." });
    let tipo = String(r.headers["content-type"] || "");
    let html = "";
    if (!/pdf/i.test(tipo)) {
      html = Buffer.from(r.data).toString("utf8");
      for (const alvo of candidatosPdf(html, url0).slice(0, 4)) {
        const r2 = await pegarComRedirect(client, alvo, opts);
        if (r2.sessaoCaiu) continue;
        if (/pdf/i.test(String(r2.headers["content-type"] || ""))) { r = r2; tipo = "application/pdf"; break; }
      }
    }
    if (!/pdf/i.test(tipo)) {
      const fm = html.match(/<form[^>]*formReport[^>]*>/i) || html.match(/<form[^>]*>(?=[\s\S]*?_action_report)/i);
      let alvo = url0;
      const act = fm && (fm[0].match(/action="([^"]+)"/i) || [])[1];
      if (act) {
        try {
          const u = new URL(act.replace(/&amp;/g, "&"), url0);
          if (u.origin === "https://ecampus.ufam.edu.br") alvo = u.href;
        } catch (_) {}
      }
      const valBtn = (html.match(/name=["']_action_report["'][^>]*value=["']([^"']+)["']/i) || [])[1] || "Emitir Documento";
      const campos = {};
      if (/^\d{4}$/.test(String(req.query.ano || "")) && /^\d{3}$/.test(String(req.query.periodo || ""))) {
        campos.ano = String(req.query.ano);
        campos.periodo = String(req.query.periodo);
      }
      campos._action_report = valBtn;
      const body = new URLSearchParams(campos).toString();
      let r3 = await client.post(alvo, body, {
        responseType: "arraybuffer",
        maxRedirects: 0,
        validateStatus: (st) => st < 500,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "https://ecampus.ufam.edu.br",
          Referer: url0,
          Accept: "application/pdf,text/html,*/*;q=0.8",
        },
      });
      const loc = r3.headers && r3.headers.location;
      if (r3.status >= 300 && r3.status < 400 && loc) {
        try {
          const u = new URL(loc, alvo);
          if (u.origin === "https://ecampus.ufam.edu.br") r3 = await pegarComRedirect(client, u.href, opts);
        } catch (_) {}
      }
      const t3 = String((r3.headers && r3.headers["content-type"]) || "");
      if (/pdf/i.test(t3)) { r = r3; tipo = t3; }
      else {
        html = Buffer.from(r3.data).toString("utf8");
        for (const a2 of candidatosPdf(html, alvo).slice(0, 4)) {
          const r4 = await pegarComRedirect(client, a2, opts);
          if (!r4.sessaoCaiu && /pdf/i.test(String(r4.headers["content-type"] || ""))) { r = r4; tipo = "application/pdf"; break; }
        }
        if (!/pdf/i.test(tipo)) tipo = t3;
      }
    }
    await salvarSessao(s);
    if (/pdf/i.test(tipo)) {
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `inline; filename="${nome}.pdf"`);
      return res.send(Buffer.from(r.data));
    }
    res.status(200).json({
      success: false,
      precisaAjuste: true,
      status: r.status,
      contentType: tipo,
      forms: html.match(/<form[\s\S]*?<\/form>/gi) || [],
      links: html.match(/<a[^>]*href="[^"]*(report|pdf|gerar)[^"]*"[^>]*>/gi) || [],
      scripts: (html.match(/<script(?![^>]*src=)[^>]*>[\s\S]*?<\/script>/gi) || [])
        .filter((x) => /ajax|submit|window\.open|location/i.test(x))
        .map((x) => x.slice(0, 2500)),
    });
  } catch (e) {
    res.status(500).json({ success: false, reason: e.message });
  }
});

app.get("/api/ecampus/notas", async (req, res) => {
  const s = await getSession(req);
  if (!s) {
    return res
      .status(401)
      .json({ success: false, reason: "Sessão expirada. Faça login." });
  }

  const ano = req.query.ano || new Date().getFullYear();
  const periodo = req.query.periodo || "201";

  const client = novoClient(s.jar);

  async function tentarUmaVez() {
    const pre = await ensureAluno(s, client);
    if (pre && pre.sessaoCaiu) return pre;
    const idx = await client.get(`${ECAMPUS}/notasEFrequencia/index`, {
      headers: { Referer: `${ECAMPUS}/home/index` },
    });

    if (
      idx.status === 302 ||
      /loginValida|home\/login/i.test(String(idx.data || "").slice(0, 3000))
    ) {
      return { sessaoCaiu: true };
    }

    const body = new URLSearchParams({
      ano: String(ano),
      periodo: String(periodo),
    });

    const r = await client.post(`${ECAMPUS}/notasEFrequencia/getNotas`, body, {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${ECAMPUS}/notasEFrequencia/index`,
        Origin: "https://ecampus.ufam.edu.br",
        "X-Requested-With": "XMLHttpRequest",
        Accept: "*/*",
      },
    });

    const html = String(r.data || "");
    const temTabela = /<table[^>]*class="[^"]*grid-notas[^"]*"/i.test(html);

    return { status: r.status, html, temTabela };
  }

  try {
    let resultado = null;

    for (let tentativa = 0; tentativa < 2; tentativa++) {
      resultado = await tentarUmaVez();

      if (resultado.sessaoCaiu) {
        await redis.del("ec:" + s.sid);
        return res
          .status(401)
          .json({ success: false, reason: "Sessão expirada no eCampus." });
      }

      if (resultado.temTabela) break;

      if (resultado.status === 200) break;

      console.log(
        `[notas] tentativa ${tentativa + 1}: status ${resultado.status} sem grid-notas, retry...`,
      );
      await new Promise((r) => setTimeout(r, 1200));
    }

    await salvarSessao(s);
    if (resultado.temTabela) {
      const parsed = parseNotas(resultado.html);
      parsed.anoPedido = ano;
      parsed.periodoPedido = periodo;
      parsed.aviso =
        resultado.status === 500
          ? "O eCampus retornou erro 500 no meio da renderização, mas as notas vieram. Matrícula/curso podem estar vazios."
          : null;
      return res.json({ success: true, data: parsed });
    }

    if (resultado.status === 200) {
      const parsed = parseNotas(resultado.html);
      parsed.anoPedido = ano;
      parsed.periodoPedido = periodo;
      return res.json({ success: true, data: parsed });
    }

    console.log(
      "[notas] 500 sem grid-notas. Body (primeiros 800):",
      resultado.html.slice(0, 800),
    );
    return res.status(502).json({
      success: false,
      reason:
        "O eCampus retornou erro interno (500) e não enviou as notas. Tente novamente em alguns minutos.",
    });
  } catch (e) {
    console.error("Erro /api/ecampus/notas:", e.message);
    return res.status(500).json({ success: false, reason: e.message });
  }
});

app.get("/api/ecampus/saude", async (_req, res) => {
  const t0 = Date.now();
  const out = { ok: false, redis: false, mongo: false };
  try {
    await comTimeout(redis.ping(), 4000);
    out.redis = true;
  } catch (e) {
    console.error("[saude] redis:", e.message);
  }
  out.mongo = await garantirMongo(7000);
  out.ok = out.redis && out.mongo;
  out.ms = Date.now() - t0;
  res.set("Cache-Control", "no-store");
  res.status(out.ok ? 200 : 503).json(out);
});

const RANK_SALT = process.env.RANKING_SALT || "medtasks-ecampus-ranking";
if (!process.env.RANKING_SALT) console.warn("[ranking] defina RANKING_SALT nas variáveis de ambiente.");
const hashMatricula = (m) => createHmac("sha256", RANK_SALT).update(String(m)).digest("hex");
const grupoDaMatricula = (_m) => "geral";

async function obterMatricula(s) {
  if (s.matricula) return s.matricula;
  const client = novoClient(s.jar);
  const pre = await ensureAluno(s, client);
  if (pre && pre.sessaoCaiu) return null;
  const r = await client.get(`${ECAMPUS}/notasEFrequencia/index`, {
    headers: { Referer: `${ECAMPUS}/home/index` },
  });
  const m = String(r.data || "").match(/Aluno\s*-\s*(\d{5,})/i);
  if (m) s.matricula = m[1];
  await salvarSessao(s);
  return s.matricula || null;
}

const posicaoDe = async (grupo, cr) =>
  1 + (await Ranking.countDocuments({ grupo, cr: { $gt: cr } }));

async function visaoRanking(doc) {
  const g = doc.grupo;
  const antes = { $or: [{ cr: { $gt: doc.cr } }, { cr: doc.cr, _id: { $lt: doc._id } }] };
  const depois = { $or: [{ cr: { $lt: doc.cr } }, { cr: doc.cr, _id: { $gt: doc._id } }] };
  const [total, posicao, acimaRaw, abaixoRaw] = await Promise.all([
    Ranking.countDocuments({ grupo: g }),
    posicaoDe(g, doc.cr),
    Ranking.find({ grupo: g, ...antes }).sort({ cr: 1, _id: -1 }).limit(2).lean(),
    Ranking.find({ grupo: g, ...depois }).sort({ cr: -1, _id: 1 }).limit(2).lean(),
  ]);
  const vizinho = async (d) => ({ cr: d.cr, posicao: await posicaoDe(g, d.cr) });
  const acima = await Promise.all(acimaRaw.reverse().map(vizinho));
  const abaixo = await Promise.all(abaixoRaw.map(vizinho));
  return {
    success: true,
    participando: true,
    total,
    posicao,
    topPct: Math.max(1, Math.round((posicao / total) * 100)),
    voce: { cr: doc.cr },
    acima,
    abaixo,
    atualizadoEm: doc.updatedAt,
  };
}

app.post("/api/ecampus/ranking", async (req, res) => {
  const s = await getSession(req);
  if (!s) return res.status(401).json({ success: false, reason: "Sessão expirada." });
  try {
    const cr = Number(req.body?.cr);
    if (!Number.isFinite(cr) || cr < 0 || cr > 10) {
      return res.status(400).json({ success: false, reason: "CR inválido." });
    }
    if (!(await garantirMongo(8000))) {
      return res.status(503).json({ success: false, retry: true, reason: "Banco de dados indisponível no momento." });
    }
    const matricula = await obterMatricula(s);
    if (!matricula) {
      return res.status(502).json({ success: false, reason: "Não consegui identificar sua matrícula no eCampus." });
    }
    const hash = hashMatricula(matricula);
    const doc = await Ranking.findOneAndUpdate(
      { hash },
      {
        $set: {
          grupo: grupoDaMatricula(matricula),
          cr: Math.round(cr * 1000) / 1000,
          creditos: Math.max(0, Math.min(2000, parseInt(req.body?.creditos, 10) || 0)),
          semestres: Math.max(0, Math.min(30, parseInt(req.body?.semestres, 10) || 0)),
          updatedAt: new Date(),
        },
      },
      { upsert: true, new: true },
    );
    res.json(await visaoRanking(doc));
  } catch (e) {
    console.error("Erro /api/ecampus/ranking:", e.message);
    res.status(500).json({ success: false, reason: "Erro ao calcular o ranking." });
  }
});

app.post("/api/ecampus/ranking/remover", async (req, res) => {
  const s = await getSession(req);
  if (!s) return res.status(401).json({ success: false, reason: "Sessão expirada." });
  try {
    if (!(await garantirMongo(8000))) {
      return res.status(503).json({ success: false, retry: true, reason: "Banco de dados indisponível no momento." });
    }
    const matricula = await obterMatricula(s);
    if (matricula) await Ranking.deleteOne({ hash: hashMatricula(matricula) });
    res.json({ success: true });
  } catch (e) {
    console.error("Erro remover ranking:", e.message);
    res.status(500).json({ success: false, reason: "Erro ao remover." });
  }
});

const ORIGEM_ECAMPUS = new URL(ECAMPUS).origin;

async function pegarComRedirect(client, url, opts, max = 4) {
  let atual = url;
  let r = await client.get(atual, opts);
  for (let i = 0; i < max && r.status >= 300 && r.status < 400 && r.headers.location; i++) {
    const prox = new URL(r.headers.location, atual).toString();
    if (/\/home\/login/i.test(prox)) return { sessaoCaiu: true };
    if (new URL(prox).origin !== ORIGEM_ECAMPUS) break;
    atual = prox;
    r = await client.get(atual, opts);
  }
  return r;
}

function candidatosPdf(html, base) {
  const achados = [];
  const regs = [
    /(?:iframe|embed|object)[^>]+(?:src|data)=["']([^"']+)["']/gi,
    /window\.open\(\s*["']([^"']+)["']/gi,
    /location(?:\.href)?\s*=\s*["']([^"']+)["']/gi,
    /href=["']([^"']*(?:\.pdf|report|pdf|gerar|imprimir)[^"']*)["']/gi,
    /src=["']([^"']+\.pdf[^"']*)["']/gi,
  ];
  for (const re of regs) {
    let m;
    while ((m = re.exec(html)) !== null) {
      try {
        const u = new URL(m[1].replace(/&amp;/g, "&"), base).toString();
        if (new URL(u).origin === ORIGEM_ECAMPUS && !/\.(css|js|png|jpe?g|gif|ico)(\?|$)/i.test(u) && !achados.includes(u)) achados.push(u);
      } catch (_) {}
    }
  }
  return achados;
}

function extrairTabelas(html) {
  const out = [];
  const tRe = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let m;
  while ((m = tRe.exec(html)) !== null) {
    const linhas = [];
    const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let t;
    while ((t = trRe.exec(m[1])) !== null) {
      const cells = [];
      const cRe = /<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/gi;
      let c;
      while ((c = cRe.exec(t[1])) !== null) {
        const span = parseInt((c[1].match(/colspan=["']?(\d+)/i) || [])[1] || "1", 10);
        cells.push(cleanText(c[2].replace(/<br\s*\/?>/gi, " / ")));
        for (let k = 1; k < Math.min(span, 12); k++) cells.push("");
      }
      if (cells.some(Boolean)) linhas.push(cells);
    }
    if (linhas.length) out.push({ linhas });
  }
  return out;
}

function extrairEventos(html) {
  const out = [], vistos = new Set();
  const DIAS = { seg: 1, ter: 2, qua: 3, qui: 4, sex: 5, sab: 6, sáb: 6, dom: 7 };
  const reTit = /([A-Z]{2,4}\d{3,4})\s*-\s*T?(\d{1,3})/g;
  let m;
  while ((m = reTit.exec(html)) !== null) {
    let a = html.lastIndexOf("{", m.index), b = html.indexOf("}", m.index);
    if (a < 0 || b < 0 || b - a > 900) { a = Math.max(0, m.index - 300); b = Math.min(html.length, m.index + 300); }
    const obj = html.slice(a, b + 1);
    let dia = null, hs = [];
    const dts = [...obj.matchAll(/new\s+Date\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,\s*(\d{1,2})(?:\s*,\s*(\d{1,2})\s*,\s*(\d{1,2}))?/g)];
    const iso = [...obj.matchAll(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/g)];
    if (dts.length) {
      dts.forEach((d) => hs.push(`${String(d[4] || 0).padStart(2, "0")}:${String(d[5] || 0).padStart(2, "0")}`));
      dia = new Date(+dts[0][1], +dts[0][2], +dts[0][3]).getDay() || 7;
    } else if (iso.length) {
      iso.forEach((d) => hs.push(`${d[4]}:${d[5]}`));
      dia = new Date(+iso[0][1], +iso[0][2] - 1, +iso[0][3]).getDay() || 7;
    } else {
      hs = [...obj.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g)].map((x) => `${x[1].padStart(2, "0")}:${x[2]}`);
      const dm = obj.match(/(?:dia\w*|day|weekday|semana)["']?\s*[:=]\s*["']?(\d)\b/i);
      if (dm) { dia = +dm[1]; if (dia === 0) dia = 7; }
      else {
        const nm = obj.match(/\b(seg|ter|qua|qui|sex|s[aá]b|dom)\w*/i);
        if (nm) dia = DIAS[nm[1].toLowerCase().slice(0, 3)] || null;
      }
    }
    hs = [...new Set(hs)];
    if (!dia || hs.length < 2) continue;
    const ev = { dia, ini: hs[0], fim: hs[1], cod: m[1], turma: m[2] };
    const k = [ev.dia, ev.ini, ev.fim, ev.cod, ev.turma].join("|");
    if (!vistos.has(k)) { vistos.add(k); out.push(ev); }
  }
  if (!out.length) {
    const cols = html.split(/class="wc-day-column day-(\d)/).slice(1);
    for (let i = 0; i < cols.length; i += 2) {
      const dia = +cols[i];
      for (const e of (cols[i + 1] || "").matchAll(/wc-time[^>]*>\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})[\s\S]*?wc-title[^>]*>\s*([A-Z]{2,4}\d{3,4})\s*-\s*T?(\d+)/g))
        out.push({ dia, ini: e[1].padStart(5, "0"), fim: e[2].padStart(5, "0"), cod: e[3], turma: e[4] });
    }
  }
  return out;
}

function infoQuadro(html) {
  const txt = cleanText(html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " "));
  const g = (re) => (txt.match(re) || [])[1] || null;
  return {
    periodo: g(/Per[ií]odo:\s*(\d{4}\s*\/\s*\d.{0,3}\s*Semestre|[^:]{3,30}?)\s+Curso:/i),
    curso: g(/Curso:\s*(.+?)\s+Per[ií]odo Atual:/i),
  };
}

function diagnosticoHtml(html) {
  return {
    tamanho: html.length,
    titulo: (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || null,
    forms: (html.match(/<form[\s\S]*?<\/form>/gi) || []).slice(0, 3).map((x) => x.slice(0, 1800)),
    selects: (html.match(/<select[\s\S]*?<\/select>/gi) || []).slice(0, 4).map((x) => x.slice(0, 900)),
    scripts: (html.match(/<script(?![^>]*src=)[^>]*>[\s\S]*?<\/script>/gi) || [])
      .filter((x) => /ajax|\$\.(post|get)|url\s*:|fetch\(/i.test(x))
      .slice(0, 4)
      .map((x) => x.slice(0, 2200)),
  };
}

app.get("/api/ecampus/horarios", async (req, res) => {
  const s = await getSession(req);
  if (!s) return res.status(401).json({ success: false, reason: "Sessão expirada." });
  try {
    const client = novoClient(s.jar);
    const pre = await ensureAluno(s, client);
    if (pre && pre.sessaoCaiu) {
      await redis.del("ec:" + s.sid);
      return res.status(401).json({ success: false, reason: "Sessão expirada no eCampus." });
    }
    const r0 = await pegarComRedirect(client, `${ECAMPUS}/quadroHorarioGraduacaoRegular/index`, {
      responseType: "arraybuffer",
      headers: { Referer: `${ECAMPUS}/home/index` },
    });
    if (r0.sessaoCaiu) {
      await salvarSessao(s);
      return res.status(401).json({ success: false, reason: "Sessão expirada no eCampus." });
    }
    const r = await client.post(`${ECAMPUS}/quadroHorarioGraduacaoRegular/getHorarios`, "", {
      responseType: "arraybuffer",
      validateStatus: (st) => st < 500,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        Accept: "*/*",
        Origin: "https://ecampus.ufam.edu.br",
        Referer: `${ECAMPUS}/quadroHorarioGraduacaoRegular/index`,
      },
    });
    await salvarSessao(s);
    if (r.status === 401 || r.status === 302) return res.status(401).json({ success: false, reason: "Sessão expirada no eCampus." });
    const html = Buffer.from(r.data).toString("utf8");
    const tabelas = extrairTabelas(html);
    const eventos = extrairEventos(html);
    const semEv = !eventos.length;
    res.json({
      success: true,
      status: r.status,
      tabelas,
      eventos,
      info: infoQuadro(html),
      diag: semEv || req.query.debug
        ? Object.assign(diagnosticoHtml(html), {
            tamanho: html.length,
            fragmento: html.replace(/\s{2,}/g, " ").slice(0, 9000),
          })
        : null,
    });
  } catch (e) {
    console.error("Erro /api/ecampus/horarios:", e.message);
    res.status(500).json({ success: false, reason: e.message });
  }
});

const FALTA_OK = (f) =>
  /^\d{4}\/\d$/.test(f.periodo || "") &&
  /^[A-Z]{2,4}\d{0,4}$/.test(f.codigo || "") &&
  /^\d{4}-\d{2}-\d{2}$/.test(f.data || "");
const faltaJson = (d) => ({ id: String(d._id), periodo: d.periodo, codigo: d.codigo, data: d.data, qtd: d.qtd });

async function contexto(req, res) {
  const s = await getSession(req);
  if (!s) { res.status(401).json({ success: false, reason: "Sessão expirada." }); return null; }
  if (!(await garantirMongo(8000))) {
    res.status(503).json({ success: false, retry: true, reason: "Banco de dados indisponível no momento." });
    return null;
  }
  const matricula = await obterMatricula(s);
  if (!matricula) { res.status(502).json({ success: false, reason: "Não consegui identificar sua matrícula." }); return null; }
  return { s, hash: hashMatricula(matricula) };
}

app.get("/api/ecampus/faltas", async (req, res) => {
  try {
    const c = await contexto(req, res); if (!c) return;
    const docs = await Falta.find({ hash: c.hash }).sort({ data: -1 }).limit(3000).lean();
    res.json({ success: true, faltas: docs.map(faltaJson) });
  } catch (e) {
    console.error("faltas GET:", e.message);
    res.status(500).json({ success: false, reason: "Erro ao carregar faltas." });
  }
});

app.post("/api/ecampus/faltas", async (req, res) => {
  try {
    const c = await contexto(req, res); if (!c) return;
    const f = { periodo: String(req.body?.periodo || ""), codigo: String(req.body?.codigo || ""), data: String(req.body?.data || "") };
    const qtd = parseInt(req.body?.qtd, 10);
    if (!FALTA_OK(f) || !(qtd >= 1 && qtd <= 20)) return res.status(400).json({ success: false, reason: "Dados da falta inválidos." });
    if ((await Falta.countDocuments({ hash: c.hash })) >= 3000) return res.status(400).json({ success: false, reason: "Limite de faltas atingido." });
    const doc = await Falta.findOneAndUpdate({ hash: c.hash, ...f }, { $set: { qtd } }, { upsert: true, new: true });
    res.json({ success: true, falta: faltaJson(doc) });
  } catch (e) {
    console.error("faltas POST:", e.message);
    res.status(500).json({ success: false, reason: "Erro ao salvar a falta." });
  }
});

app.post("/api/ecampus/faltas/remover", async (req, res) => {
  try {
    const c = await contexto(req, res); if (!c) return;
    const id = String(req.body?.id || "");
    if (!/^[a-f0-9]{24}$/i.test(id)) return res.status(400).json({ success: false, reason: "Id inválido." });
    await Falta.deleteOne({ _id: id, hash: c.hash });
    res.json({ success: true });
  } catch (e) {
    console.error("faltas DEL:", e.message);
    res.status(500).json({ success: false, reason: "Erro ao remover." });
  }
});
}
