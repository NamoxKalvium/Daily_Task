import {
  PayloadTooLargeError,
  UnprocessableEntityError,
  UnsupportedMediaTypeError,
  ValidationError,
} from "./errors.js";

export const PURPOSE_POLICIES = {
  receipt: {
    maxBytes: 5 * 1024 * 1024, // 5 MiB
    allowedTypes: new Set(["jpeg", "png", "webp", "pdf"]),
  },
  statement: {
    maxBytes: 2 * 1024 * 1024, // 2 MiB
    allowedTypes: new Set(["csv"]),
  },
};

export const TYPE_METADATA = {
  jpeg: { mime: "image/jpeg", ext: "jpg" },
  png: { mime: "image/png", ext: "png" },
  webp: { mime: "image/webp", ext: "webp" },
  pdf: { mime: "application/pdf", ext: "pdf" },
  csv: { mime: "text/csv; charset=utf-8", ext: "csv" },
};

/**
 * Returns the upload policy for a given purpose or throws ValidationError.
 */
export function getPolicyForPurpose(purpose) {
  if (typeof purpose !== "string" || !Object.hasOwn(PURPOSE_POLICIES, purpose)) {
    throw new ValidationError(
      "Invalid upload purpose. Allowed values: receipt, statement"
    );
  }
  return PURPOSE_POLICIES[purpose];
}

/**
 * Detects file type from magic bytes (file signature), never trusting filename or headers.
 * Returns one of: "jpeg" | "png" | "webp" | "pdf" | null
 */
export function detectMagicType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "png";
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }

  // PDF: "%PDF-"
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "pdf";
  }

  return null;
}

/**
 * Validates that a buffer is a safe, well-formed UTF-8 CSV statement
 * with required columns: date, description, category, amount.
 * Returns parsed transaction rows.
 */
export function validateAndParseCsv(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ValidationError("Uploaded CSV file is empty");
  }

  // Reject binary / NUL bytes or disallowed control characters (allow \t, \n, \r)
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    if (byte === 0x00 || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)) {
      throw new UnsupportedMediaTypeError("Statement file contains binary or control bytes");
    }
  }

  const text = buffer.toString("utf8");
  // Check for UTF-8 replacement character indicating invalid UTF-8 sequences
  if (text.includes("\uFFFD")) {
    throw new UnsupportedMediaTypeError("Statement file is not valid UTF-8 text");
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw new UnprocessableEntityError(
      "CSV statement must include a header row and at least one transaction row"
    );
  }

  const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const required = ["date", "description", "category", "amount"];
  const missing = required.filter((col) => !headers.includes(col));
  if (missing.length > 0) {
    throw new UnprocessableEntityError("CSV statement is missing required columns", {
      missingColumns: missing,
    });
  }

  const idx = {
    date: headers.indexOf("date"),
    description: headers.indexOf("description"),
    category: headers.indexOf("category"),
    amount: headers.indexOf("amount"),
  };

  const rows = [];
  const rowErrors = [];

  for (let i = 1; i < lines.length; i += 1) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length !== headers.length) {
      rowErrors.push({ row: i + 1, error: "Column count does not match header" });
      continue;
    }

    const date = cols[idx.date].trim();
    const description = cols[idx.description].trim();
    const category = cols[idx.category].trim().toLowerCase();
    const amountRaw = cols[idx.amount].trim();
    const amount = Number(amountRaw);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      rowErrors.push({ row: i + 1, error: "Invalid date format (expected YYYY-MM-DD)" });
      continue;
    }
    if (!description) {
      rowErrors.push({ row: i + 1, error: "Description cannot be empty" });
      continue;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      rowErrors.push({ row: i + 1, error: "Amount must be a positive number" });
      continue;
    }

    rows.push({
      date,
      description,
      category: category || "uncategorized",
      amount: Math.round(amount * 100) / 100,
    });
  }

  if (rowErrors.length > 0) {
    throw new UnprocessableEntityError("CSV statement contains invalid transaction rows", {
      rowErrors: rowErrors.slice(0, 10),
    });
  }

  return rows;
}

/**
 * Simple RFC-4180-compatible single-line CSV parser supporting quoted fields.
 */
function parseCsvLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

/**
 * Validates file size, magic bytes / CSV structure against the purpose policy.
 * Returns { typeKey, mime, ext, parsedRows }.
 */
export function validateUploadedFile(buffer, purpose) {
  const policy = getPolicyForPurpose(purpose);

  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new ValidationError("Uploaded file is empty");
  }

  if (buffer.length > policy.maxBytes) {
    throw new PayloadTooLargeError(
      `File size ${buffer.length} bytes exceeds ${policy.maxBytes} byte limit for ${purpose}`
    );
  }

  const magicType = detectMagicType(buffer);

  if (purpose === "receipt") {
    if (!magicType || !policy.allowedTypes.has(magicType)) {
      throw new UnsupportedMediaTypeError(
        "Receipt must be a valid JPEG, PNG, WebP, or PDF file"
      );
    }
    return {
      typeKey: magicType,
      ...TYPE_METADATA[magicType],
      parsedRows: null,
    };
  }

  // purpose === "statement"
  if (magicType !== null) {
    // Binary image/PDF disguised as CSV
    throw new UnsupportedMediaTypeError(
      "Statement must be a valid UTF-8 CSV file, not a binary document"
    );
  }

  const parsedRows = validateAndParseCsv(buffer);
  return {
    typeKey: "csv",
    ...TYPE_METADATA.csv,
    parsedRows,
  };
}

/**
 * Sanitizes a user-provided filename for display metadata and Content-Disposition ONLY.
 * Never used for filesystem paths or storage keys.
 */
export function sanitizeOriginalName(rawName, fallbackExt = "bin") {
  if (typeof rawName !== "string" || !rawName.trim()) {
    return `upload.${fallbackExt}`;
  }
  // Strip directory components and unsafe characters
  const base = rawName.split(/[\\/]/).pop() || "";
  const cleaned = base
    .replace(/[\x00-\x1f\x7f"';<>|`$]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 100);

  return cleaned || `upload.${fallbackExt}`;
}
