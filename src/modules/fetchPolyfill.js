const http = require("http");
const https = require("https");
const { URL } = require("url");

let ensured = false;

function bindAndAssignFetch(fetchImpl) {
  if (typeof fetchImpl !== "function") {
    return false;
  }
  const boundFetch = fetchImpl.bind(globalThis);
  globalThis.fetch = boundFetch;
  if (typeof global !== "undefined") {
    global.fetch = boundFetch;
  }
  return true;
}

function installSimpleFetch() {
  const MAX_REDIRECTS = 5;

  class SimpleHeaders {
    constructor(raw = {}) {
      this.map = new Map();
      if (raw instanceof SimpleHeaders) {
        raw.forEach((value, key) => this.map.set(key, value));
        return;
      }
      Object.entries(raw).forEach(([key, value]) => {
        if (Array.isArray(value)) {
          this.map.set(key.toLowerCase(), value.join(", "));
        } else if (typeof value !== "undefined") {
          this.map.set(key.toLowerCase(), String(value));
        }
      });
    }

    get(name) {
      return this.map.get(String(name).toLowerCase()) ?? null;
    }

    has(name) {
      return this.map.has(String(name).toLowerCase());
    }

    set(name, value) {
      this.map.set(String(name).toLowerCase(), String(value));
    }

    forEach(callback) {
      for (const [key, value] of this.map.entries()) {
        callback(value, key, this);
      }
    }

    entries() {
      return this.map.entries();
    }
  }

  class SimpleResponse {
    constructor(buffer, { statusCode, statusMessage, headers, url }) {
      this.ok = statusCode >= 200 && statusCode < 300;
      this.status = statusCode;
      this.statusText = statusMessage || "";
      this.url = url;
      this.headers = new SimpleHeaders(headers);
      this._buffer = buffer;
    }

    async arrayBuffer() {
      return this._buffer.buffer.slice(this._buffer.byteOffset, this._buffer.byteOffset + this._buffer.byteLength);
    }

    async text() {
      return this._buffer.toString("utf-8");
    }

    async json() {
      return JSON.parse(await this.text());
    }
  }

  const simpleFetch = async function fetchWithNode(resource, options = {}, redirectCount = 0) {
    if (redirectCount > MAX_REDIRECTS) {
      throw new Error("fetch: too many redirects");
    }

    const url = resource instanceof URL ? resource : new URL(String(resource), options?.baseURL || undefined);
    const isHttps = url.protocol === "https:";
    const transport = isHttps ? https : http;
    const requestOptions = {
      method: options.method || "GET",
      headers: {},
      timeout: options.timeout,
    };

    if (options.headers instanceof SimpleHeaders) {
      options.headers.forEach((value, key) => {
        requestOptions.headers[key] = value;
      });
    } else if (options.headers && typeof options.headers === "object") {
      requestOptions.headers = { ...options.headers };
    }

    return new Promise((resolve, reject) => {
      const req = transport.request(url, requestOptions, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", async () => {
          const buffer = Buffer.concat(chunks);
          const statusCode = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(statusCode) && res.headers.location && options.redirect !== "manual") {
            try {
              const nextUrl = new URL(res.headers.location, url);
              const nextOptions = {
                ...options,
                method: statusCode === 303 ? "GET" : options.method,
              };
              resolve(await simpleFetch(nextUrl.toString(), nextOptions, redirectCount + 1));
              return;
            } catch (redirectError) {
              reject(redirectError);
              return;
            }
          }

          resolve(new SimpleResponse(buffer, {
            statusCode,
            statusMessage: res.statusMessage,
            headers: res.headers,
            url: url.toString(),
          }));
        });
      });

      req.on("error", reject);

      if (options.signal) {
        if (options.signal.aborted) {
          req.destroy(options.signal.reason || new Error("The operation was aborted"));
          return;
        }
        options.signal.addEventListener("abort", () => {
          req.destroy(options.signal.reason || new Error("The operation was aborted"));
        }, { once: true });
      }

      if (options.body) {
        if (Buffer.isBuffer(options.body) || typeof options.body === "string") {
          req.write(options.body);
        } else if (typeof options.body === "object") {
          req.write(JSON.stringify(options.body));
        }
      }

      req.end();
    });
  };

  bindAndAssignFetch(simpleFetch);
  if (!globalThis.Headers) globalThis.Headers = SimpleHeaders;
  if (!globalThis.Response) globalThis.Response = SimpleResponse;
}

function ensureFetchPolyfill() {
  if (ensured && typeof globalThis.fetch === "function") {
    return;
  }

  if (typeof globalThis.fetch === "function" && typeof globalThis.Headers !== "undefined") {
    ensured = true;
    return;
  }

  const errors = [];

  try {
    require("undici/register");
  } catch (error) {
    errors.push(error);
  }

  if (typeof globalThis.fetch !== "function") {
    try {
      const { fetch, Headers, Request, Response, FormData, File, Blob } = require("undici");
      bindAndAssignFetch(fetch);
      if (Headers && !globalThis.Headers) globalThis.Headers = Headers;
      if (Request && !globalThis.Request) globalThis.Request = Request;
      if (Response && !globalThis.Response) globalThis.Response = Response;
      if (FormData && !globalThis.FormData) globalThis.FormData = FormData;
      if (File && !globalThis.File) globalThis.File = File;
      if (Blob && !globalThis.Blob) globalThis.Blob = Blob;
    } catch (error) {
      errors.push(error);
    }
  }

  if (typeof globalThis.fetch !== "function") {
    installSimpleFetch();
  }

  if (typeof globalThis.fetch !== "function") {
    const detail = errors.length
      ? ` Errors: ${errors.map(err => (err && err.message) ? err.message : String(err)).join("; ")}`
      : "";
    throw new Error(`Fetch API is not available and fallback polyfill could not be installed.${detail}`);
  }

  ensured = true;
}

module.exports = {
  ensureFetchPolyfill,
};
