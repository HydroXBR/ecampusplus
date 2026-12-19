import pkg from "mongoose";
const { Schema, model } = pkg;

const schema = Schema({
  hash: { type: String, required: true, unique: true },
  grupo: { type: String, default: "geral", index: true },
  cr: { type: Number, required: true },
  creditos: { type: Number, default: 0 },
  semestres: { type: Number, default: 0 },
  updatedAt: { type: Date, default: Date.now },
});
schema.index({ grupo: 1, cr: -1 });

const Ranking = model("ranking_ecampus", schema);
export default Ranking;
