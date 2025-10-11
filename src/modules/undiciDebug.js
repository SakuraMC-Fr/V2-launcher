"use strict";

const { URL } = require("url");

const WRAPPED_SYMBOL = Symbol("undiciDebugWrapped");

let diagnosticsChannelModule;
let subscriptions = [];
let diagnosticsEnabled = false;
let cachedShouldEnable;
let activeLogger = null;

function loadDiagnosticsChannel() {
  if (diagnosticsChannelModule !== undefined) {
    return diagnosticsChannelModule;
  }

  try {
    diagnosticsChannelModule = require("node:diagnostics_channel");
  } catch (primaryError) {
    try {
      diagnosticsChannelModule = require("diagnostics_channel");
    } catch (fallbackError) {
      diagnosticsChannelModule = null;
    }
  }

  return diagnosticsChannelModule;
}

function isTruthyFlag(value) {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    const normalised = value.trim().toLowerCase();
    return ["1", "true", "yes", "on", "y", "enable", "enabled"].includes(normalised);
  }
  return false;
}

function shouldEnableUndiciDebug() {
  if (typeof cachedShouldEnable === "boolean") {
    return cachedShouldEnable;
  }

  cachedShouldEnable = isTruthyFlag(process.env.V2_LAUNCHER_DEBUG_FETCH)
    || isTruthyFlag(process.env.DEBUG_FETCH)
    || isTruthyFlag(process.env.V2_LAUNCHER_DEBUG)
    || isTruthyFlag(process.env.DEBUG);

  return cachedShouldEnable;
}

function setDebugLogger(logger) {
  if (logger && typeof logger === "object") {
    activeLogger = logger;
  }
}

function getLogger() {
  if (activeLogger) {
    return activeLogger;
  }
  return console;
}

function emitLog(level, message) {
  const logger = getLogger();
  const text = `[undici] ${message}`;

  if (level === "error") {
    if (logger && typeof logger.error === "function") {
      logger.error(text);
      return;
    }
    console.error(text);
    return;
  }

  if (logger) {
    if (typeof logger.debug === "function") {
      logger.debug(text);
      return;
    }
    if (typeof logger.log === "function") {
      logger.log(text);
      return;
    }
  }

  console.log(text);
}

function formatHeaders(headers, limit = 6) {
  if (!Array.isArray(headers) || headers.length === 0) {
    return "[]";
  }

  const pairs = [];
  for (let index = 0; index < headers.length; index += 2) {
    const key = headers[index];
    const value = headers[index + 1];
    pairs.push(`${String(key)}: ${String(value)}`);
    if (pairs.length >= limit) {
      break;
    }
  }
  if (headers.length / 2 > limit) {
    pairs.push("…");
  }
  return `[${pairs.join(", " )}]`;
}

function describeRequest(request) {
  if (!request || typeof request !== "object") {
    return "<unknown request>";
  }

  const id = typeof request.id !== "undefined" ? `#${request.id}` : "";
  const method = request.method || "GET";
  const origin = request.origin || "";
  const path = request.path || "";
  return `${id} ${method} ${origin}${path}`.trim();
}

function describeConnectParams(connectParams) {
  if (!connectParams || typeof connectParams !== "object") {
    return "<unknown connection>";
  }
  const protocol = connectParams.protocol ? `${connectParams.protocol}//` : "";
  const host = connectParams.hostname || connectParams.host || "localhost";
  const port = connectParams.port ? `:${connectParams.port}` : "";
  return `${protocol}${host}${port}`;
}

const CHANNEL_DEFINITIONS = [
  {
    name: "undici:client:beforeConnect",
    format: ({ connectParams }) => `beforeConnect ${describeConnectParams(connectParams)}`,
  },
  {
    name: "undici:client:connected",
    format: ({ connectParams }) => `connected ${describeConnectParams(connectParams)}`,
  },
  {
    name: "undici:client:connectError",
    level: "error",
    format: ({ connectParams, error }) => {
      const location = describeConnectParams(connectParams);
      const reason = error?.stack || error?.message || String(error);
      return `connectError ${location} -> ${reason}`;
    },
  },
  {
    name: "undici:client:sendHeaders",
    format: ({ request, headers }) => {
      const requestLabel = describeRequest(request);
      const lines = typeof headers === "string" ? headers.split("\r\n").filter(Boolean) : [];
      const preview = lines.slice(0, 5);
      if (lines.length > preview.length) {
        preview.push("…");
      }
      return `sendHeaders ${requestLabel} -> ${preview.join(" | ")}`;
    },
  },
  {
    name: "undici:request:create",
    format: ({ request }) => `request#create ${describeRequest(request)} headers=${formatHeaders(request?.headers || [])}`,
  },
  {
    name: "undici:request:bodySent",
    format: ({ request }) => `request#bodySent ${describeRequest(request)}`,
  },
  {
    name: "undici:request:headers",
    format: ({ request, response }) => {
      const requestLabel = describeRequest(request);
      const status = response?.statusCode;
      const statusText = response?.statusText || "";
      const headerPreview = Array.isArray(response?.headers)
        ? formatHeaders(response.headers.map((header) => header.toString()))
        : "[]";
      return `request#headers ${requestLabel} -> ${status} ${statusText} headers=${headerPreview}`;
    },
  },
  {
    name: "undici:request:trailers",
    format: ({ request, trailers }) => {
      const requestLabel = describeRequest(request);
      const preview = Array.isArray(trailers)
        ? trailers.map((entry) => entry.toString()).slice(0, 4)
        : [];
      if (Array.isArray(trailers) && trailers.length > preview.length) {
        preview.push("…");
      }
      return `request#trailers ${requestLabel} -> [${preview.join(", ")}]`;
    },
  },
  {
    name: "undici:request:error",
    level: "error",
    format: ({ request, error }) => {
      const requestLabel = describeRequest(request);
      const reason = error?.stack || error?.message || String(error);
      return `request#error ${requestLabel} -> ${reason}`;
    },
  },
];

function enableUndiciDebugLogging(logger) {
  if (!shouldEnableUndiciDebug()) {
    return false;
  }

  if (logger) {
    setDebugLogger(logger);
  }

  if (diagnosticsEnabled) {
    return true;
  }

  const diagnosticsChannel = loadDiagnosticsChannel();
  if (!diagnosticsChannel || typeof diagnosticsChannel.channel !== "function") {
    emitLog("error", "Diagnostics channel API is not available; unable to subscribe to undici events.");
    return false;
  }

  CHANNEL_DEFINITIONS.forEach((definition) => {
    const channel = diagnosticsChannel.channel(definition.name);
    if (!channel || typeof channel.subscribe !== "function") {
      return;
    }

    const handler = (message) => {
      try {
        const payload = definition.format(message);
        if (!payload) {
          return;
        }
        emitLog(definition.level === "error" ? "error" : "debug", payload);
      } catch (error) {
        emitLog("error", `Failed to format diagnostics payload for ${definition.name}: ${error?.message || error}`);
      }
    };

    channel.subscribe(handler);
    subscriptions.push({ channel, handler });
  });

  diagnosticsEnabled = true;
  emitLog("debug", `Diagnostics channel logging enabled (${subscriptions.length} subscriptions).`);
  return true;
}

function wrapFetchWithDebug(fetchImpl, logger) {
  if (typeof fetchImpl !== "function") {
    return fetchImpl;
  }

  if (!shouldEnableUndiciDebug()) {
    return fetchImpl;
  }

  if (fetchImpl[WRAPPED_SYMBOL]) {
    return fetchImpl;
  }

  if (logger) {
    setDebugLogger(logger);
  }

  const debugFetch = async function debugFetch(input, init) {
    const method = (init && init.method) || (typeof input === "object" && input !== null && input.method) || "GET";
    let targetUrl = "";
    try {
      if (typeof input === "string") {
        targetUrl = input;
      } else if (input && typeof input.url === "string") {
        targetUrl = input.url;
      } else if (input instanceof URL) {
        targetUrl = input.toString();
      }
    } catch (error) {
      targetUrl = "<unable to resolve url>";
    }

    const label = `${method} ${targetUrl || "<unknown>"}`;
    emitLog("debug", `fetch:start ${label}`);

    try {
      const response = await fetchImpl(input, init);
      emitLog("debug", `fetch:response ${label} -> ${response?.status} ${response?.statusText || ""}`);
      return response;
    } catch (error) {
      emitLog("error", `fetch:error ${label} -> ${error?.stack || error}`);
      throw error;
    }
  };

  debugFetch[WRAPPED_SYMBOL] = true;
  return debugFetch;
}

module.exports = {
  enableUndiciDebugLogging,
  wrapFetchWithDebug,
  shouldEnableUndiciDebug,
  setDebugLogger,
};

