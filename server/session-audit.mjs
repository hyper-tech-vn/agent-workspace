const apiRoutes = new Set([
  "/api/approval",
  "/api/control",
  "/api/events",
  "/api/files",
  "/api/logout",
  "/api/native-follow-up",
  "/api/pair",
  "/api/provider-settings",
  "/api/runner/revoke",
  "/api/session",
  "/api/state",
  "/api/stop",
  "/api/task",
  "/api/task-events",
  "/api/tasks",
]);
const methods = new Set([
  "GET",
  "POST",
  "HEAD",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

export function auditSession(event, sessionId, details = {}) {
  console.log(
    JSON.stringify({
      type: "session_audit",
      at: new Date().toISOString(),
      event,
      sessionId,
      ...details,
    }),
  );
}

export function auditApiResponse(req, res, path, sessionId) {
  const route = apiRoutes.has(path)
    ? path
    : path.startsWith("/api/files/")
      ? "/api/files/:id"
      : "other";
  const method = methods.has(req.method) ? req.method : "other";
  let bodyBytes = 0;
  function count(chunk, encoding) {
    if (typeof chunk === "string") {
      bodyBytes += Buffer.byteLength(
        chunk,
        typeof encoding === "string" ? encoding : undefined,
      );
    } else if (ArrayBuffer.isView(chunk)) {
      bodyBytes += chunk.byteLength;
    }
  }

  const { write, end } = res;
  res.write = function (chunk, encoding, callback) {
    const result = write.call(this, chunk, encoding, callback);
    count(chunk, encoding);
    return result;
  };
  res.end = function (chunk, encoding, callback) {
    const result = end.call(this, chunk, encoding, callback);
    count(chunk, encoding);
    return result;
  };
  res.once("close", () => {
    const status = res.headersSent ? res.statusCode : null;
    auditSession("api_response", sessionId, {
      route,
      method,
      status,
      completed: res.writableFinished,
      bodyBytes:
        status !== null && req.method !== "HEAD" && ![204, 304].includes(status)
          ? bodyBytes
          : 0,
    });
  });
}
