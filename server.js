import express from "express";
import { exec } from "child_process";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import Anthropic from "@anthropic-ai/sdk";
import dotenv from "dotenv";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());
app.use(express.static("public"));
app.use("/output", express.static("output"));

if (!fs.existsSync("output")) fs.mkdirSync("output");

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ---------- STEP 1: Ambil subtitle & minta AI cari segmen terbaik ----------
app.post("/api/analyze", (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: "Link YouTube wajib diisi" });

  const id = Date.now();
  const subPrefix = path.join("output", `sub_${id}`);

  // Hanya ambil subtitle Bahasa Indonesia, dan jangan berhenti total kalau ada error kecil
  const subCmd = `yt-dlp --write-auto-sub --sub-lang "id" --skip-download --ignore-errors -o "${subPrefix}" "${url}"`;

  exec(subCmd, async (err, stdout, stderr) => {
    // Cek dulu apakah file subtitle berhasil dibuat, meski ada error di tempat lain
    const files = fs.readdirSync("output").filter(f => f.startsWith(`sub_${id}`) && f.endsWith(".vtt"));

    if (files.length === 0) {
      console.error("YT-DLP STDERR:", stderr);
      return res.status(500).json({ error: "Video ini tidak punya subtitle otomatis, atau gagal diambil. Coba video lain." });
    }

    const vttContent = fs.readFileSync(path.join("output", files[0]), "utf-8");
    const transcript = parseVTT(vttContent);

    // Bersihkan file subtitle setelah dibaca
    files.forEach(f => fs.unlink(path.join("output", f), () => {}));

    if (transcript.length === 0) {
      return res.status(500).json({ error: "Subtitle kosong atau tidak bisa dibaca." });
    }

    try {
      const aiResult = await askAIForBestSegment(transcript);
      res.json({ success: true, ...aiResult });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "Gagal menganalisis dengan AI: " + e.message });
    }
  });
});

// Parse file .vtt jadi array {time, text}
function parseVTT(vtt) {
  const lines = vtt.split("\n");
  const result = [];
  let currentTime = null;

  for (const line of lines) {
    const timeMatch = line.match(/(\d{2}:\d{2}:\d{2})\.\d{3} --> /);
    if (timeMatch) {
      currentTime = timeMatch[1];
    } else if (currentTime && line.trim() && !line.includes("WEBVTT") && !line.match(/^\d+$/)) {
      result.push({ time: currentTime, text: line.trim() });
    }
  }
  return result;
}

// Tanya Claude: cari segmen paling menarik untuk klip 60 detik
async function askAIForBestSegment(transcript) {
  const transcriptText = transcript
    .map(t => `[${t.time}] ${t.text}`)
    .join("\n")
    .slice(0, 15000); // batasi biar tidak kepanjangan

  const message = await anthropic.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 300,
    messages: [{
      role: "user",
      content: `Berikut transkrip video dengan timestamp (format HH:MM:SS):

${transcriptText}

Tugas kamu: cari SATU momen paling menarik/klimaks/informatif yang cocok jadi klip pendek berdurasi 60 detik.
Balas HANYA dalam format JSON, tanpa teks lain:
{"startTime": "HH:MM:SS", "reason": "alasan singkat kenapa momen ini menarik"}`
    }]
  });

  const text = message.content[0].text.trim();
  const clean = text.replace(/```json|```/g, "").trim();
  return JSON.parse(clean);
}

// ---------- STEP 2: Download & potong video berdasarkan startTime ----------
app.post("/api/clip", (req, res) => {
  const { url, startTime } = req.body;
  if (!url) return res.status(400).json({ error: "Link YouTube wajib diisi" });

  const id = Date.now();
  const rawFile = path.join("output", `raw_${id}.mp4`);
  const clipFile = path.join("output", `clip_${id}.mp4`);

  const dlCmd = `yt-dlp -f "bestvideo[height<=720]+bestaudio/best[height<=720]" -o "${rawFile}" "${url}"`;

  exec(dlCmd, (err) => {
    if (err) {
      console.error(err);
      return res.status(500).json({ error: "Gagal download video" });
    }

    const start = startTime || "00:00:00";
    const cutCmd = `ffmpeg -y -i "${rawFile}" -ss ${start} -t 60 -c:v libx264 -c:a aac "${clipFile}"`;

    exec(cutCmd, (err2) => {
      fs.unlink(rawFile, () => {});
      if (err2) {
        console.error(err2);
        return res.status(500).json({ error: "Gagal memotong video" });
      }
      res.json({ success: true, url: `/output/clip_${id}.mp4` });
    });
  });
});

app.listen(3000, () => console.log("Server jalan di http://localhost:3000"));