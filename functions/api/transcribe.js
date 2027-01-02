import { json, checkUser, takeQuota, withQuota } from "../../lib/util.js";

// Speech-to-text with Whisper on Cloudflare Workers AI (AI binding in wrangler.toml).
const MODEL = "@cf/openai/whisper-large-v3-turbo";
const MAX_BYTES = 25 * 1024 * 1024;

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export async function onRequestPost(ctx) {
  const res = await handle(ctx);
  return withQuota(res, ctx.quota);
}

async function handle(ctx) {
  const { request, env } = ctx;
  const denied = await checkUser(request, env);
  if (denied) return denied;

  if (!env.AI) {
    return json({ code: "not_configured", error: "Trascrizione non configurata sul server." }, 503);
  }

  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BYTES) {
    return json({ code: "too_large", error: "File troppo grande (massimo 25 MB)." }, 413);
  }

  const audio = await request.arrayBuffer();
  if (!audio.byteLength) {
    return json({ code: "empty", error: "Nessun audio ricevuto." }, 400);
  }
  if (audio.byteLength > MAX_BYTES) {
    return json({ code: "too_large", error: "File troppo grande (massimo 25 MB)." }, 413);
  }

  const lang = (new URL(request.url).searchParams.get("lang") || "it").slice(0, 5);

  // Monthly allowance: one piece of audio (up to 8 minutes) = 1.
  const { deny, q } = await takeQuota(request, env, "tr", 1);
  if (deny) return deny;
  ctx.quota = q;

  try {
    const result = await env.AI.run(MODEL, {
      audio: toBase64(audio),
      task: "transcribe",
      language: lang,
    });
    if (new URL(request.url).searchParams.get("ts")) {
      // Sottotitoli: servono i tempi (segmenti e parole) oltre al testo.
      const segs = (result?.segments || []).map((g) => ({
        start: g.start, end: g.end, text: g.text,
        words: (g.words || []).map((w) => ({ w: w.word, s: w.start, e: w.end })),
      }));
      return json({ text: result?.text || "", segments: segs, vtt: segs.length ? "" : (result?.vtt || "") });
    }
    return json({ text: result?.text || "" });
  } catch (err) {
    console.error("transcribe failed", err);
    return json({ code: "upstream_error", error: "Trascrizione non riuscita." }, 502);
  }
}
