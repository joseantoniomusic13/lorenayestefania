// Vercel Serverless Function: Proxy seguro hacia Google Apps Script (Google Sheets + Bot Telegram)
const crypto = require("crypto");

const MAX_BODY_BYTES = 32 * 1024; // 32 KB máx.
const ALLOWED_ACTIONS = new Set(["crear", "actualizar", "eliminar", "guardar"]);
const ADMIN_ONLY_ACTIONS = new Set(["actualizar", "eliminar", "guardar"]);
const DEFAULT_ADMIN_UIDS = ["qpTojkCOekVMzaOyNeJvbPeHQKu2"];
const GOOGLE_CERTS_URL = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

// Caché en memoria (best-effort en instancias calientes de Vercel)
let cachedCerts = null;
let cachedCertsExpiryMs = 0;

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_PUBLIC_PER_IP = 10;
const rateBuckets = new Map();

const DEDUP_WINDOW_MS = 10 * 60 * 1000;
const seenCreateKeys = new Map();

function limpiarCaches() {
    const now = Date.now();
    if (rateBuckets.size > 500) {
        for (const [ip, entry] of rateBuckets) {
            if (now > entry.resetAt) rateBuckets.delete(ip);
        }
    }
    if (seenCreateKeys.size > 500) {
        for (const [key, exp] of seenCreateKeys) {
            if (now > exp) seenCreateKeys.delete(key);
        }
    }
}

function getClientIp(req) {
    const xff = req.headers && req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
        return xff.split(",")[0].trim();
    }
    return (req.socket && req.socket.remoteAddress) || "unknown";
}

function checkRateLimit(ip) {
    limpiarCaches();
    const now = Date.now();
    const bucket = rateBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
        rateBuckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
        return true;
    }
    if (bucket.count >= RATE_MAX_PUBLIC_PER_IP) {
        return false;
    }
    bucket.count += 1;
    return true;
}

function isAllowedOrigin(req) {
    const origin = (req.headers && req.headers.origin) || "";
    const host = (req.headers && req.headers.host) || "";
    if (!origin) return true; // Peticiones same-origin o herramientas sin Origin (además se valida schema/rate)
    try {
        const originUrl = new URL(origin);
        if (host && originUrl.host === host) return true;
        if (originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1") return true;
        if (originUrl.hostname === "lorenayestefania.vercel.app") return true;
        return false;
    } catch (_) {
        return false;
    }
}

function getAdminUidAllowlist() {
    const extra = (process.env.FIREBASE_ADMIN_UIDS || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    return new Set(extra.length > 0 ? extra : DEFAULT_ADMIN_UIDS);
}

function base64UrlDecode(str) {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    return Buffer.from(padded + "=".repeat(padLen), "base64");
}

async function getGooglePublicCerts() {
    const now = Date.now();
    if (cachedCerts && now < cachedCertsExpiryMs) {
        return cachedCerts;
    }
    const resp = await fetch(GOOGLE_CERTS_URL);
    if (!resp.ok) {
        throw new Error("No se pudieron descargar los certificados públicos de Firebase Auth.");
    }
    const certs = await resp.json();
    const cacheControl = resp.headers.get("cache-control") || "";
    const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
    const maxAgeSec = maxAgeMatch ? Math.min(Math.max(parseInt(maxAgeMatch[1], 10), 60), 21600) : 3600;
    cachedCerts = certs;
    cachedCertsExpiryMs = now + maxAgeSec * 1000;
    return certs;
}

async function verifyFirebaseAdminToken(req, projectId) {
    const authHeader = (req.headers && req.headers.authorization) || "";
    if (!authHeader.startsWith("Bearer ")) {
        return { ok: false, status: 401, error: "Falta token de autorización." };
    }
    const token = authHeader.slice(7).trim();
    const parts = token.split(".");
    if (parts.length !== 3) {
        return { ok: false, status: 401, error: "Token inválido." };
    }

    let header;
    let payload;
    try {
        header = JSON.parse(base64UrlDecode(parts[0]).toString("utf8"));
        payload = JSON.parse(base64UrlDecode(parts[1]).toString("utf8"));
    } catch (_) {
        return { ok: false, status: 401, error: "Token malformado." };
    }

    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
        return { ok: false, status: 401, error: "Algoritmo o clave de token inválidos." };
    }

    const certs = await getGooglePublicCerts();
    const cert = certs[header.kid];
    if (!cert) {
        return { ok: false, status: 401, error: "Clave de firma no reconocida." };
    }

    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const signature = base64UrlDecode(parts[2]);
    if (!verifier.verify(cert, signature)) {
        return { ok: false, status: 401, error: "Firma del token inválida." };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const expectedIss = `https://securetoken.google.com/${projectId}`;
    if (
        payload.aud !== projectId ||
        payload.iss !== expectedIss ||
        typeof payload.sub !== "string" ||
        !payload.sub ||
        typeof payload.exp !== "number" ||
        payload.exp <= nowSec ||
        typeof payload.iat !== "number" ||
        payload.iat > nowSec + 60 ||
        typeof payload.auth_time !== "number" ||
        payload.auth_time > nowSec + 60
    ) {
        return { ok: false, status: 401, error: "Token caducado o no válido para este proyecto." };
    }

    if (!getAdminUidAllowlist().has(payload.sub)) {
        return { ok: false, status: 403, error: "No autorizado para realizar esta acción." };
    }

    return { ok: true, uid: payload.sub };
}

function neutralizeSheetFormula(value) {
    const str = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(str.trimStart())) {
        return "'" + str;
    }
    return str;
}

function clampString(value, maxLen) {
    return String(value ?? "").trim().slice(0, maxLen);
}

async function readJsonBody(req) {
    if (req.body !== undefined && req.body !== null) {
        if (typeof req.body === "string") {
            if (Buffer.byteLength(req.body, "utf8") > MAX_BODY_BYTES) {
                const err = new Error("Payload demasiado grande.");
                err.code = "PAYLOAD_TOO_LARGE";
                throw err;
            }
            return JSON.parse(req.body || "{}");
        }
        if (Buffer.byteLength(JSON.stringify(req.body), "utf8") > MAX_BODY_BYTES) {
            const err = new Error("Payload demasiado grande.");
            err.code = "PAYLOAD_TOO_LARGE";
            throw err;
        }
        return req.body;
    }

    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                const err = new Error("Payload demasiado grande.");
                err.code = "PAYLOAD_TOO_LARGE";
                req.destroy();
                reject(err);
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            try {
                const raw = Buffer.concat(chunks).toString("utf8");
                resolve(raw ? JSON.parse(raw) : {});
            } catch (err) {
                reject(err);
            }
        });
        req.on("error", reject);
    });
}

module.exports = async function handler(req, res) {
    if (req.method !== "POST") {
        res.setHeader("Allow", ["POST"]);
        return res.status(405).json({ ok: false, error: "Method Not Allowed" });
    }

    if (!isAllowedOrigin(req)) {
        return res.status(403).json({ ok: false, error: "Origen no permitido." });
    }

    const googleScriptUrl = (process.env.GOOGLE_SCRIPT_URL || "").trim();
    if (!googleScriptUrl) {
        return res.status(200).json({ ok: true, skipped: true });
    }

    let payload;
    try {
        payload = await readJsonBody(req);
    } catch (e) {
        if (e && e.code === "PAYLOAD_TOO_LARGE") {
            return res.status(413).json({ ok: false, error: "Petición demasiado grande." });
        }
        return res.status(400).json({ ok: false, error: "JSON inválido." });
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return res.status(400).json({ ok: false, error: "Formato inválido." });
    }

    const accion = clampString(payload.accion, 30).toLowerCase();
    if (!ALLOWED_ACTIONS.has(accion)) {
        return res.status(400).json({ ok: false, error: "Acción no permitida." });
    }

    const nombresRaw = clampString(payload.nombres, 1600);
    const nombresOriginalRaw = clampString(payload.nombres_original || payload.nombres, 1600);
    const esMarcadoAdmin = /^\[(MANUAL|EDITADO PANEL)\]/i.test(nombresRaw);
    const requiereAdmin = ADMIN_ONLY_ACTIONS.has(accion) || esMarcadoAdmin;

    const projectId = (process.env.FIREBASE_PROJECT_ID || "").trim();
    let esAdminVerificado = false;

    if (requiereAdmin) {
        if (!projectId) {
            return res.status(500).json({ ok: false, error: "Falta FIREBASE_PROJECT_ID en el servidor." });
        }
        try {
            const authCheck = await verifyFirebaseAdminToken(req, projectId);
            if (!authCheck.ok) {
                return res.status(authCheck.status).json({ ok: false, error: authCheck.error });
            }
            esAdminVerificado = true;
        } catch (err) {
            console.error("Error verificando token de Firebase Auth:", err);
            return res.status(503).json({ ok: false, error: "No se pudo verificar la sesión." });
        }
    }

    const id = clampString(payload.id, 80);
    if (!id || !/^[a-zA-Z0-9_-]{6,80}$/.test(id)) {
        return res.status(400).json({ ok: false, error: "Identificador de reserva inválido." });
    }

    let asistencia = clampString(payload.asistencia, 20);
    let numeroInvitados = parseInt(String(payload.numero_invitados ?? "0"), 10);
    const detallesRaw = clampString(payload.detalles, 6500);

    if (accion !== "eliminar") {
        if (asistencia !== "Sí asisten" && asistencia !== "No asisten") {
            return res.status(400).json({ ok: false, error: "Estado de asistencia inválido." });
        }
        if (!Number.isInteger(numeroInvitados) || numeroInvitados < 0 || numeroInvitados > 10) {
            return res.status(400).json({ ok: false, error: "Número de invitados inválido." });
        }
        if (!nombresRaw) {
            return res.status(400).json({ ok: false, error: "Faltan los nombres." });
        }
    } else {
        asistencia = "";
        numeroInvitados = 0;
    }

    // Limitación de tasa e idempotencia básica para llamadas públicas
    if (!esAdminVerificado && accion === "crear") {
        const ip = getClientIp(req);
        if (!checkRateLimit(ip)) {
            return res.status(429).json({ ok: false, error: "Demasiadas peticiones. Espera un minuto." });
        }
        const idempotencyKey = clampString(payload.idempotencyKey || id, 128);
        const now = Date.now();
        const existingExp = seenCreateKeys.get(idempotencyKey);
        if (existingExp && now < existingExp) {
            return res.status(200).json({ ok: true, duplicate: true });
        }
        seenCreateKeys.set(idempotencyKey, now + DEDUP_WINDOW_MS);
    }

    const forwardBody = {
        accion,
        id,
        asistencia,
        numero_invitados: String(numeroInvitados),
        nombres: neutralizeSheetFormula(nombresRaw),
        nombres_original: neutralizeSheetFormula(nombresOriginalRaw),
        detalles: neutralizeSheetFormula(detallesRaw)
    };

    // Si en el futuro se configura SHEETS_SHARED_SECRET en Vercel y Apps Script, se reenvía automáticamente
    const sharedSecret = (process.env.SHEETS_SHARED_SECRET || "").trim();
    if (sharedSecret) {
        forwardBody.token = sharedSecret;
    }

    try {
        const gsRes = await fetch(googleScriptUrl, {
            method: "POST",
            headers: {
                "Content-Type": "text/plain;charset=utf-8"
            },
            body: JSON.stringify(forwardBody),
            redirect: "follow"
        });

        await gsRes.text().catch(() => "");

        if (!gsRes.ok) {
            return res.status(502).json({ ok: false, error: "No se pudo sincronizar con Google Sheets." });
        }

        return res.status(200).json({ ok: true });
    } catch (err) {
        console.error("Error sincronizando con Google Apps Script:", err);
        return res.status(502).json({ ok: false, error: "No se pudo sincronizar con Google Sheets." });
    }
};
