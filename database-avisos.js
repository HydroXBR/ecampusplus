import pkg from "mongoose";
const { Schema, model } = pkg;

const avisoSchema = Schema({
  tipo: { type: String, enum: ["nota", "pf", "efetivada"], required: true },
  codigo: { type: String, required: true },
  nome: { type: String, default: "" },
  periodo: { type: String, default: "" }, // "2026/2"
  texto: { type: String, required: true },
  criadoEm: { type: Date, default: Date.now, index: true },
});

const subSchema = Schema({
  endpoint: { type: String, required: true, unique: true },
  keys: { p256dh: String, auth: String },
  criadoEm: { type: Date, default: Date.now },
});

export const Aviso = model("aviso_ecampus", avisoSchema);
export const PushSub = model("pushsub_ecampus", subSchema);
