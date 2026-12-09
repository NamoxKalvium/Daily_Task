import { PayloadTooLargeError, ValidationError } from "./errors.js";

/**
 * Reads a Node IncomingMessage stream up to maxBytes.
 * Immediately destroys the stream and throws PayloadTooLargeError if exceeded.
 */
export async function readBoundedBody(req, maxBytes) {
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.destroy();
      throw new PayloadTooLargeError(
        `Declared Content-Length (${declared} bytes) exceeds limit (${maxBytes} bytes)`
      );
    }
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
      reject(err);
    };

    const onData = (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        req.destroy();
        fail(
          new PayloadTooLargeError(
            `Upload stream exceeded maximum allowed size (${maxBytes} bytes)`
          )
        );
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
    };

    const onError = (err) => fail(err);
    const onAborted = () => fail(new ValidationError("Upload stream aborted by client"));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

/**
 * Parses a bounded multipart/form-data Buffer and extracts the uploaded `file` part
 * plus any string form fields.
 */
export function parseMultipartFormData(bodyBuffer, contentTypeHeader) {
  if (typeof contentTypeHeader !== "string" || !contentTypeHeader.includes("multipart/form-data")) {
    throw new ValidationError("Content-Type must be multipart/form-data");
  }

  const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    throw new ValidationError("Missing multipart boundary in Content-Type");
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const boundaryBuf = Buffer.from(`--${boundary}`, "utf8");

  const fields = {};
  let filePart = null;

  let pos = bodyBuffer.indexOf(boundaryBuf);
  if (pos === -1) {
    throw new ValidationError("Malformed multipart payload: boundary not found");
  }

  while (pos !== -1) {
    const partStart = pos + boundaryBuf.length;
    // Check for closing boundary "--"
    if (bodyBuffer.subarray(partStart, partStart + 2).toString("utf8") === "--") {
      break;
    }

    // Skip CRLF after boundary
    const headerStart =
      bodyBuffer[partStart] === 0x0d && bodyBuffer[partStart + 1] === 0x0a
        ? partStart + 2
        : partStart;

    const nextBoundary = bodyBuffer.indexOf(boundaryBuf, headerStart);
    if (nextBoundary === -1) {
      break;
    }

    const headerEnd = bodyBuffer.indexOf(Buffer.from("\r\n\r\n"), headerStart);
    if (headerEnd === -1 || headerEnd >= nextBoundary) {
      pos = nextBoundary;
      continue;
    }

    const rawHeaders = bodyBuffer.subarray(headerStart, headerEnd).toString("utf8");
    // Strip trailing \r\n before the next boundary
    let contentEnd = nextBoundary;
    if (bodyBuffer[contentEnd - 2] === 0x0d && bodyBuffer[contentEnd - 1] === 0x0a) {
      contentEnd -= 2;
    }
    const contentBuf = bodyBuffer.subarray(headerEnd + 4, contentEnd);

    const dispMatch = rawHeaders.match(/Content-Disposition:\s*form-data;\s*([^;\r\n]+(?:;\s*[^;\r\n]+)*)/i);
    if (dispMatch) {
      const nameMatch = rawHeaders.match(/name="([^"]+)"/i);
      const filenameMatch = rawHeaders.match(/filename="([^"]*)"/i);
      const partTypeMatch = rawHeaders.match(/Content-Type:\s*([^\r\n]+)/i);

      const fieldName = nameMatch ? nameMatch[1] : "";
      if (filenameMatch) {
        if (fieldName === "file" || !filePart) {
          filePart = {
            fieldName,
            filename: filenameMatch[1],
            contentType: partTypeMatch ? partTypeMatch[1].trim() : "application/octet-stream",
            data: contentBuf,
          };
        }
      } else if (fieldName) {
        fields[fieldName] = contentBuf.toString("utf8");
      }
    }

    pos = nextBoundary;
  }

  if (!filePart) {
    throw new ValidationError("Missing 'file' field in multipart/form-data payload");
  }

  return { file: filePart, fields };
}
