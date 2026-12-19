import { timingSafeEqual } from "crypto";
import { Aviso, PushSub } from "../database/avisos.js";
import { garantirMongo } from "./ecampus.js";

const TIPOS = new Set(["nota", "pf", "efetivada"]);
const igual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

let webpush = null, pushPronto = false;
async function prepararPush() {
  if (pushPronto) return webpush;
  pushPronto = true;
  const { VAPID_PUBLIC_KEY: pub, VAPID_PRIVATE_KEY: priv } = process.env;
  if (!pub || !priv) return null;
  try {
    const mod = await import("web-push");
    webpush = mod.default || mod;
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:contato@medufam116.vercel.app", pub, priv);
  } catch (e) {
    console.warn("[avisos] web-push indisponível (npm i web-push):", e.message);
    webpush = null;
  }
  return webpush;
}

async function enviarPush(avisos) {
  const wp = await prepararPush();
  if (!wp) return { enviados: 0 };
  const subs = await PushSub.find({}).limit(5000).lean();
  const corpo = JSON.stringify({
    titulo: avisos.length === 1 ? "eCampus+" : `eCampus+ · ${avisos.length} novidades`,
    texto: avisos.map((a) => a.texto).slice(0, 3).join("\n"),
    url: "/ecampus.html",
  });
  let enviados = 0;
  await Promise.all(
    subs.map(async (s) => {
      try {
        await wp.sendNotification({ endpoint: s.endpoint, keys: s.keys }, corpo, { TTL: 6 * 3600 });
        enviados++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) await PushSub.deleteOne({ endpoint: s.endpoint }).catch(() => {});
      }
    })
  );
  return { enviados };
}

export default function registrarAvisos(app) {
  app.post("/api/avisos/webhook", async (req, res) => {
    const tk = process.env.AVISO_TOKEN;
    const recebido = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!tk || !igual(recebido, tk)) return res.status(401).json({ success: false });
    const lista = Array.isArray(req.body && req.body.eventos) ? req.body.eventos.slice(0, 30) : [];
    const docs = lista
      .filter((e) => e && TIPOS.has(e.tipo) && /^[A-Z]{2,4}\d{3,4}$/.test(String(e.codigo || "")))
      .map((e) => ({
        tipo: e.tipo,
        codigo: e.codigo,
        nome: String(e.nome || "").slice(0, 80),
        periodo: /^\d{4}\/\d$/.test(String(e.periodo || "")) ? e.periodo : "",
        texto: String(e.texto || "").slice(0, 160) || `${e.codigo}: novidade no eCampus`,
      }));
    if (!docs.length) return res.json({ success: true, criados: 0 });
    if (!(await garantirMongo())) return res.status(503).json({ success: false, reason: "banco indisponível" });
    const criados = await Aviso.insertMany(docs);
    const push = await enviarPush(docs).catch((e) => ({ erro: e.message }));
    res.json({ success: true, criados: criados.length, push });
  });

  app.get("/api/avisos", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!(await garantirMongo(5000))) return res.json({ success: true, avisos: [] });
    const desde = new Date(Number(req.query.desde) || Date.now() - 3 * 86400000);
    const avisos = await Aviso.find({ criadoEm: { $gt: desde } }).sort({ criadoEm: -1 }).limit(20).lean();
    res.json({
      success: true,
      avisos: avisos.map((a) => ({ id: String(a._id), tipo: a.tipo, codigo: a.codigo, nome: a.nome, texto: a.texto, t: new Date(a.criadoEm).getTime() })),
    });
  });

  app.get("/api/avisos/vapid", (_req, res) => res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || null }));

  app.post("/api/avisos/subscribe", async (req, res) => {
    const sub = req.body && req.body.subscription;
    const ok = sub && typeof sub.endpoint === "string" && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 600 &&
      sub.keys && typeof sub.keys.p256dh === "string" && typeof sub.keys.auth === "string";
    if (!ok) return res.status(400).json({ success: false });
    if (!(await garantirMongo())) return res.status(503).json({ success: false });
    await PushSub.updateOne({ endpoint: sub.endpoint }, { $set: { keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } } }, { upsert: true });
    res.json({ success: true });
  });

  app.post("/api/avisos/unsubscribe", async (req, res) => {
    const ep = req.body && req.body.endpoint;
    if (typeof ep !== "string") return res.status(400).json({ success: false });
    if (await garantirMongo()) await PushSub.deleteOne({ endpoint: ep });
    res.json({ success: true });
  });
}
