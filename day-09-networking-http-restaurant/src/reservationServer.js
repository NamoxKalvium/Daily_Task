import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { URL } from "node:url";

export const DEFAULT_SLOTS = ["18:00", "19:30", "21:00"];
export const MAX_PARTY_SIZE = 8;
export const MIN_PARTY_SIZE = 1;
export const SLOT_CAPACITY = 12;
export const CANCELLATION_CUTOFF_MS = 2 * 60 * 60 * 1000; // 2 hours
export const ALLOWED_METHODS = ["GET", "POST", "DELETE", "OPTIONS"];
export const DEFAULT_ALLOWED_HEADERS = ["content-type", "x-idempotency-key"];

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function parseSlotDateTime(dateStr, slotStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !DEFAULT_SLOTS.includes(slotStr)) {
    return null;
  }
  const iso = `${dateStr}T${slotStr}:00Z`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function createReservationHandler(options = {}) {
  const allowedOrigins = new Set(
    options.allowedOrigins ??
      (process.env.ALLOWED_ORIGINS
        ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
        : ["https://reserve.bistro.local"])
  );
  const allowedHeaders = new Set(
    (options.allowedHeaders ?? DEFAULT_ALLOWED_HEADERS).map((h) => h.toLowerCase())
  );
  const nowProvider = options.nowProvider ?? (() => new Date());

  // State: reservations by id, idempotency cache, and booked seats per "date|slot"
  const reservations = new Map();
  const idempotencyCache = new Map();

  function getBookedSeats(date, slot) {
    let total = 0;
    for (const r of reservations.values()) {
      if (r.date === date && r.slot === slot && r.status === "confirmed") {
        total += r.partySize;
      }
    }
    return total;
  }

  function applyCors(req, res) {
    const origin = req.headers.origin;
    if (!origin) {
      return { handled: false, corsHeaders: {} };
    }

    const originAllowed = allowedOrigins.has(origin);
    const baseCorsHeaders = originAllowed
      ? {
          "Access-Control-Allow-Origin": origin,
          Vary: "Origin",
        }
      : { Vary: "Origin" };

    if (req.method === "OPTIONS") {
      if (!originAllowed) {
        sendJson(
          res,
          403,
          {
            error: "CORS_ORIGIN_DENIED",
            message: `Origin '${origin}' is not in ALLOWED_ORIGINS`,
          },
          baseCorsHeaders
        );
        return { handled: true, corsHeaders: baseCorsHeaders };
      }

      const reqMethod = (req.headers["access-control-request-method"] || "").toUpperCase();
      if (!ALLOWED_METHODS.includes(reqMethod)) {
        sendJson(
          res,
          403,
          {
            error: "CORS_METHOD_DENIED",
            message: `Method '${reqMethod}' is not allowed by CORS policy`,
          },
          baseCorsHeaders
        );
        return { handled: true, corsHeaders: baseCorsHeaders };
      }

      const rawReqHeaders = req.headers["access-control-request-headers"] || "";
      const requestedHeaders = rawReqHeaders
        .split(",")
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);

      const disallowed = requestedHeaders.filter((h) => !allowedHeaders.has(h));
      if (disallowed.length > 0) {
        sendJson(
          res,
          403,
          {
            error: "CORS_HEADER_DENIED",
            message: `Request header(s) not allowed: ${disallowed.join(", ")}`,
          },
          baseCorsHeaders
        );
        return { handled: true, corsHeaders: baseCorsHeaders };
      }

      res.writeHead(204, {
        ...baseCorsHeaders,
        "Access-Control-Allow-Methods": ALLOWED_METHODS.join(", "),
        "Access-Control-Allow-Headers": "Content-Type, X-Idempotency-Key",
        "Access-Control-Max-Age": "600",
      });
      res.end();
      return { handled: true, corsHeaders: baseCorsHeaders };
    }

    if (!originAllowed) {
      sendJson(
        res,
        403,
        {
          error: "CORS_ORIGIN_DENIED",
          message: `Origin '${origin}' is not in ALLOWED_ORIGINS`,
        },
        baseCorsHeaders
      );
      return { handled: true, corsHeaders: baseCorsHeaders };
    }

    return { handled: false, corsHeaders: baseCorsHeaders };
  }

  return async function handleRequest(req, res) {
    const { handled, corsHeaders } = applyCors(req, res);
    if (handled) return;

    const url = new URL(req.url, "https://localhost");
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(
        res,
        200,
        {
          status: "ok",
          service: "restaurant-reservation-api",
          rules: {
            minPartySize: MIN_PARTY_SIZE,
            maxPartySize: MAX_PARTY_SIZE,
            slotCapacity: SLOT_CAPACITY,
            cancellationCutoffHours: 2,
          },
        },
        corsHeaders
      );
    }

    if (req.method === "GET" && pathname === "/api/v1/availability") {
      const date = url.searchParams.get("date");
      const partySizeRaw = url.searchParams.get("partySize") ?? "2";
      const partySize = Number(partySizeRaw);

      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(
          res,
          400,
          { error: "INVALID_DATE", message: "Query param 'date' must be YYYY-MM-DD" },
          corsHeaders
        );
      }
      if (!Number.isInteger(partySize) || partySize < MIN_PARTY_SIZE || partySize > MAX_PARTY_SIZE) {
        return sendJson(
          res,
          400,
          {
            error: "INVALID_PARTY_SIZE",
            message: `partySize must be an integer between ${MIN_PARTY_SIZE} and ${MAX_PARTY_SIZE}`,
          },
          corsHeaders
        );
      }

      const slots = DEFAULT_SLOTS.map((slot) => {
        const bookedSeats = getBookedSeats(date, slot);
        const remainingSeats = SLOT_CAPACITY - bookedSeats;
        return {
          slot,
          capacity: SLOT_CAPACITY,
          bookedSeats,
          remainingSeats,
          available: remainingSeats >= partySize,
        };
      });

      return sendJson(res, 200, { date, partySize, slots }, corsHeaders);
    }

    if (req.method === "POST" && pathname === "/api/v1/reservations") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(
          res,
          err.statusCode || 400,
          { error: "INVALID_BODY", message: err.message },
          corsHeaders
        );
      }

      const idempotencyKey = req.headers["x-idempotency-key"];
      if (idempotencyKey && idempotencyCache.has(idempotencyKey)) {
        return sendJson(
          res,
          200,
          { outcome: "idempotent_replay", reservation: idempotencyCache.get(idempotencyKey) },
          corsHeaders
        );
      }

      const { guestName, date, slot, partySize } = body;
      if (typeof guestName !== "string" || guestName.trim().length === 0) {
        return sendJson(
          res,
          400,
          { error: "INVALID_GUEST_NAME", message: "guestName must be a non-empty string" },
          corsHeaders
        );
      }
      if (!Number.isInteger(partySize) || partySize < MIN_PARTY_SIZE || partySize > MAX_PARTY_SIZE) {
        return sendJson(
          res,
          400,
          {
            error: "INVALID_PARTY_SIZE",
            message: `partySize must be an integer between ${MIN_PARTY_SIZE} and ${MAX_PARTY_SIZE}`,
          },
          corsHeaders
        );
      }
      if (!parseSlotDateTime(date, slot)) {
        return sendJson(
          res,
          400,
          {
            error: "INVALID_SLOT",
            message: `date must be YYYY-MM-DD and slot must be one of ${DEFAULT_SLOTS.join(", ")}`,
          },
          corsHeaders
        );
      }

      const bookedSeats = getBookedSeats(date, slot);
      const remainingSeats = SLOT_CAPACITY - bookedSeats;
      if (partySize > remainingSeats) {
        return sendJson(
          res,
          409,
          {
            error: "SLOT_CAPACITY_EXCEEDED",
            message: `Requested ${partySize} seats for ${date} ${slot}, but only ${remainingSeats} remain`,
            remainingSeats,
          },
          corsHeaders
        );
      }

      const reservation = {
        id: `res_${crypto.randomBytes(4).toString("hex")}`,
        guestName: guestName.trim(),
        date,
        slot,
        partySize,
        status: "confirmed",
        createdAt: nowProvider().toISOString(),
      };
      reservations.set(reservation.id, reservation);
      if (idempotencyKey) {
        idempotencyCache.set(idempotencyKey, reservation);
      }

      return sendJson(
        res,
        201,
        { outcome: "created", reservation },
        {
          ...corsHeaders,
          Location: `/api/v1/reservations/${reservation.id}`,
        }
      );
    }

    const cancelMatch = pathname.match(/^\/api\/v1\/reservations\/([^/]+)$/);
    if (req.method === "DELETE" && cancelMatch) {
      const id = cancelMatch[1];
      const reservation = reservations.get(id);
      if (!reservation) {
        return sendJson(
          res,
          404,
          { error: "RESERVATION_NOT_FOUND", message: `No reservation found with id '${id}'` },
          corsHeaders
        );
      }
      if (reservation.status === "cancelled") {
        return sendJson(
          res,
          409,
          { error: "ALREADY_CANCELLED", message: `Reservation '${id}' is already cancelled` },
          corsHeaders
        );
      }

      const simNowHeader = req.headers["x-simulated-now"];
      const now = simNowHeader ? new Date(simNowHeader) : nowProvider();
      const slotTime = parseSlotDateTime(reservation.date, reservation.slot);
      const msUntilReservation = slotTime.getTime() - now.getTime();

      if (msUntilReservation < CANCELLATION_CUTOFF_MS) {
        return sendJson(
          res,
          409,
          {
            error: "CANCELLATION_WINDOW_CLOSED",
            message: "Reservations cannot be cancelled within 2 hours of the seating time",
            cutoffHours: 2,
          },
          corsHeaders
        );
      }

      reservation.status = "cancelled";
      reservation.cancelledAt = now.toISOString();
      return sendJson(res, 200, { outcome: "cancelled", reservation }, corsHeaders);
    }

    return sendJson(
      res,
      404,
      { error: "NOT_FOUND", message: `Route ${req.method} ${pathname} not found` },
      corsHeaders
    );
  };
}

export function createServer(options = {}) {
  const handler = createReservationHandler(options);
  if (options.cert && options.key) {
    return https.createServer({ cert: options.cert, key: options.key }, handler);
  }
  return http.createServer(handler);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const port = Number(process.env.PORT || 4443);
  const host = process.env.HOST || "127.0.0.1";
  const certPath = process.env.TLS_CERT_PATH;
  const keyPath = process.env.TLS_KEY_PATH;

  const tlsOpts =
    certPath && keyPath
      ? {
          cert: fs.readFileSync(certPath),
          key: fs.readFileSync(keyPath),
        }
      : {};

  const server = createServer(tlsOpts);
  server.listen(port, host, () => {
    const protocol = tlsOpts.cert ? "https" : "http";
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "info",
        event: "reservation_server_started",
        protocol,
        host,
        port,
        allowedOrigins: (process.env.ALLOWED_ORIGINS || "https://reserve.bistro.local").split(","),
      })
    );
  });
}
