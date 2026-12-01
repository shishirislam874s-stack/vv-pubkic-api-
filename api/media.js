
import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import crypto from "node:crypto";

export const config = {
  api: {
    bodyParser: false
  }
};

const MAX_SIZE = 4 * 1024 * 1024;

const ALLOWED_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "application/pdf",
  "text/plain"
];

let limiter;

function getLimiter() {
  if (limiter) return limiter;

  const redis = Redis.fromEnv();

  limiter = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(30, "1 h"),
    prefix: "vv-api-limit"
  });

  return limiter;
}

function safeCompare(a, b) {
  const first = Buffer.from(a || "");
  const second = Buffer.from(b || "");

  return first.length === second.length &&
    first.length > 0 &&
    crypto.timingSafeEqual(first, second);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;

    if (size > MAX_SIZE) {
      const error = new Error("File too large");
      error.status = 413;
      throw error;
    }

    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, X-API-Key"
  );
  res.setHeader(
    "Access-Control-Allow-Methods",
    "POST, OPTIONS"
  );

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      message: "POST method required"
    });
  }

  const expectedKey = process.env.API_KEY;
  const providedKey = req.headers["x-api-key"];

  if (!expectedKey || !safeCompare(providedKey, expectedKey)) {
    return res.status(401).json({
      success: false,
      message: "Invalid API key"
    });
  }

  try {
    if (
      !process.env.UPSTASH_REDIS_REST_URL ||
      !process.env.UPSTASH_REDIS_REST_TOKEN
    ) {
      return res.status(503).json({
        success: false,
        message: "Rate limit service not configured"
      });
    }

    const ip = String(
      req.headers["x-forwarded-for"] || "unknown"
    ).split(",")[0].trim();

    const { success, remaining } =
      await getLimiter().limit(ip);

    if (!success) {
      return res.status(429).json({
        success: false,
        message: "Rate limit exceeded",
        remaining
      });
    }

    const contentType = String(
      req.headers["content-type"] || ""
    ).split(";")[0].toLowerCase();

    if (!ALLOWED_TYPES.includes(contentType)) {
      return res.status(415).json({
        success: false,
        message: "Unsupported media type"
      });
    }

    const buffer = await readBody(req);

    if (!buffer.length) {
      return res.status(400).json({
        success: false,
        message: "Empty file"
      });
    }

    const filename = String(
      req.headers["x-file-name"] || "uploaded-file"
    ).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);

    return res.status(200).json({
      success: true,
      message: "Media received and validated",
      result: {
        filename,
        mimeType: contentType,
        size: buffer.length,
        sizeKB: Number(
          (buffer.length / 1024).toFixed(2)
        ),
        sha256: crypto
          .createHash("sha256")
          .update(buffer)
          .digest("hex")
      },
      rateLimit: {
        remaining
      }
    });

  } catch (error) {
    console.error("VV API Error:", error.message);

    return res.status(error.status || 500).json({
      success: false,
      message: error.status === 413
        ? "Maximum file size is 4 MB"
        : "Internal server error"
    });
  }
}
