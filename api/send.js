import { checkRateLimit, getClientIp, sanitizeText } from "../lib/guard.js";

export const config = {
  api: {
    bodyParser: false,
  },
};

async function readRawBody(req, maxBytes = 6 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error("PAYLOAD_TOO_LARGE");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const rate = checkRateLimit(getClientIp(req), 25);
  if (!rate.allowed) {
    return res.status(429).json({ ok: false, error: "Too many requests" });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    return res.status(500).json({ ok: false, error: "Service unavailable" });
  }

  const contentType = String(req.headers["content-type"] || "");

  try {
    // 1. Handle JSON requests (message & location)
    if (contentType.toLowerCase().includes("application/json")) {
      const raw = await readRawBody(req, 64 * 1024);
      const body = JSON.parse(raw.toString("utf8") || "{}");

      // Location pin
      if (body?.location && typeof body.location === "object") {
        const lat = Number(body.location.lat);
        const lon = Number(body.location.lon);
        if (
          !Number.isFinite(lat) || !Number.isFinite(lon) ||
          lat < -90 || lat > 90 || lon < -180 || lon > 180
        ) {
          return res.status(400).json({ ok: false, error: "Invalid coordinates" });
        }

        const tgRes = await fetch(`https://api.telegram.org/bot${token}/sendLocation`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, latitude: lat, longitude: lon }),
        });

        if (!tgRes.ok) {
          return res.status(502).json({ ok: false, error: "Location delivery failed" });
        }
        return res.status(200).json({ ok: true });
      }

      // Text message
      const cleanMsg = sanitizeText(body?.message, 2000);
      if (!cleanMsg) {
        return res.status(400).json({ ok: false, error: "Invalid input" });
      }

      const tgRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: cleanMsg }),
      });

      if (!tgRes.ok) {
        return res.status(502).json({ ok: false, error: "Message delivery failed" });
      }
      return res.status(200).json({ ok: true });
    }

    // 2. Handle multipart/form-data (photo, video, voice)
    if (contentType.toLowerCase().includes("multipart/form-data")) {
      const raw = await readRawBody(req, 6 * 1024 * 1024);
      const webReq = new Request("http://localhost/api/send", {
        method: "POST",
        headers: { "content-type": contentType },
        body: raw,
      });
      const form = await webReq.formData();
      const kind = String(form.get("kind") || "photo");
      const caption = sanitizeText(String(form.get("caption") || ""), 500) || "";
      const file = form.get("file");

      if (!file || typeof file === "string") {
        return res.status(400).json({ ok: false, error: "Missing file" });
      }

      const endpointMap = {
        photo: ["sendPhoto", "photo"],
        video: ["sendVideo", "video"],
        audio: ["sendVoice", "voice"],
      };
      const [tgMethod, fieldName] = endpointMap[kind] || ["sendDocument", "document"];

      const tgForm = new FormData();
      tgForm.append("chat_id", chatId);
      if (caption) tgForm.append("caption", caption);
      tgForm.append(fieldName, file, file.name || "upload.bin");

      const tgRes = await fetch(`https://api.telegram.org/bot${token}/${tgMethod}`, {
        method: "POST",
        body: tgForm,
      });

      if (!tgRes.ok) {
        return res.status(502).json({ ok: false, error: "Media delivery failed" });
      }
      return res.status(200).json({ ok: true });
    }

    return res.status(415).json({ ok: false, error: "Unsupported media type" });
  } catch (err) {
    if (err?.message === "PAYLOAD_TOO_LARGE") {
      return res.status(413).json({ ok: false, error: "File too large" });
    }
    return res.status(500).json({ ok: false, error: "Internal error" });
  }
}
