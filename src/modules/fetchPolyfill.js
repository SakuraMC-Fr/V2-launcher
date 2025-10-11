"use strict";

const {
  enableUndiciDebugLogging,
  shouldEnableUndiciDebug,
  wrapFetchWithDebug,
} = require("./undiciDebug");

let ensured = false;

function bindGlobal(name, value) {
  if (typeof value === "undefined" || value === null) {
    return;
  }
  if (typeof globalThis !== "undefined" && typeof globalThis[name] === "undefined") {
    globalThis[name] = value;
  }
  if (typeof global !== "undefined" && typeof global[name] === "undefined") {
    global[name] = value;
  }
}

function ensureWebStreams() {
  if (
    typeof globalThis.ReadableStream !== "undefined" &&
    typeof globalThis.WritableStream !== "undefined" &&
    typeof globalThis.TransformStream !== "undefined"
  ) {
    return { ensured: true };
  }

  try {
    // "stream/web" is available in Node.js v16.5+ and Electron builds based on it.
    const streamWeb = require("stream/web");
    const {
      ReadableStream,
      WritableStream,
      TransformStream,
      ByteLengthQueuingStrategy,
      CountQueuingStrategy,
      CompressionStream,
      DecompressionStream,
      TextDecoderStream,
      TextEncoderStream,
    } = streamWeb;

    bindGlobal("ReadableStream", ReadableStream);
    bindGlobal("WritableStream", WritableStream);
    bindGlobal("TransformStream", TransformStream);
    bindGlobal("ByteLengthQueuingStrategy", ByteLengthQueuingStrategy);
    bindGlobal("CountQueuingStrategy", CountQueuingStrategy);
    bindGlobal("CompressionStream", CompressionStream);
    bindGlobal("DecompressionStream", DecompressionStream);
    bindGlobal("TextDecoderStream", TextDecoderStream);
    bindGlobal("TextEncoderStream", TextEncoderStream);

    return { ensured: true };
  } catch (error) {
    return { ensured: false, error };
  }
}

function ensureFetchPolyfill() {
  if (ensured && typeof globalThis.fetch === "function") {
    return;
  }

  if (typeof globalThis.fetch === "function") {
    ensured = true;
    return;
  }

  const streamResult = ensureWebStreams();

  let undici;
  try {
    undici = require("undici");
  } catch (error) {
    const details = [];
    if (error && error.message) {
      details.push(error.message);
    }
    if (!streamResult.ensured && streamResult.error) {
      details.push(`Failed to polyfill Web Streams: ${streamResult.error.message}`);
    }
    const detail = details.length > 0 ? `: ${details.join("; ")}` : "";
    throw new Error(`Unable to install Fetch polyfill from 'undici'${detail}`);
  }

  const { fetch, Headers, Request, Response, FormData, File, Blob } = undici;

  if (typeof fetch !== "function") {
    throw new Error("'undici' did not provide a fetch implementation");
  }

  const boundFetch = fetch.bind(globalThis);
  const finalFetch = wrapFetchWithDebug(boundFetch);
  globalThis.fetch = finalFetch;
  if (typeof global !== "undefined") {
    global.fetch = finalFetch;
  }

  bindGlobal("Headers", Headers);
  bindGlobal("Request", Request);
  bindGlobal("Response", Response);
  bindGlobal("FormData", FormData);
  bindGlobal("File", File);
  bindGlobal("Blob", Blob);

  ensured = true;

  if (shouldEnableUndiciDebug()) {
    enableUndiciDebugLogging();
  }
}

ensureFetchPolyfill();

module.exports = {
  ensureFetchPolyfill,
};

