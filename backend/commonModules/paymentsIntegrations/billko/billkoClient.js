const axios = require("axios");

const BILLKO_ERROR_INVALID_KEY = "E01001";

function getBillkoBaseUrl() {
  return String(process.env.BILLKO_BASE_URL || "https://billko.eu").replace(/\/$/, "");
}

function isBillkoTest() {
  const raw = String(process.env.BILLKO_TEST ?? "true").trim().toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "no";
}

function getCallbackUrl() {
  const base = (process.env.API_BASE_URL || "").replace(/\/?$/, "/");
  return `${base}webhooks/billko/callback`;
}

function createClient(apiKey) {
  if (!apiKey) {
    const error = new Error("billko_api_key_missing");
    error.code = BILLKO_ERROR_INVALID_KEY;
    error.statusCode = 400;
    throw error;
  }

  const client = axios.create({
    baseURL: `${getBillkoBaseUrl()}/api-client`,
    headers: {
      Accept: "application/json",
      "x-api-key": apiKey,
    },
    timeout: 30000,
  });

  client.interceptors.request.use((config) => {
    const method = String(config.method || "get").toLowerCase();
    const hasBody = ["post", "put", "patch"].includes(method);
    const headers = config.headers || {};

    if (hasBody) {
      headers["Content-Type"] = "application/json";
    } else {
      // GET with Content-Type: application/json and an empty body makes
      // Billko's ASP.NET JSON serializer return 400 "no JSON tokens".
      if (typeof headers.delete === "function") {
        headers.delete("Content-Type");
      } else {
        delete headers["Content-Type"];
        delete headers["content-type"];
      }
      config.data = undefined;
    }

    if (isBillkoTest()) {
      config.params = { ...(config.params || {}), test: true };
    }

    config.headers = headers;
    return config;
  });

  return client;
}

function sanitizeHeaders(headers) {
  if (!headers) return null;
  const plain = typeof headers.toJSON === "function" ? headers.toJSON() : { ...headers };
  const out = {};
  for (const [key, value] of Object.entries(plain)) {
    out[key] = ["x-api-key", "authorization", "cookie"].includes(String(key).toLowerCase())
      ? "[redacted]"
      : value;
  }
  return out;
}

function attachBillkoError(error, details) {
  error.code = details.code;
  error.statusCode = details.httpStatus || error.statusCode || 502;
  error.billkoHttpStatus = details.httpStatus;
  error.billkoResponse = details.responseData;
  error.billkoError = details;
  return error;
}

function billkoErrorDetails(error) {
  if (error?.billkoError) return error.billkoError;
  const response = error?.response;
  return {
    message: error?.message || String(error),
    code: error?.code || null,
    httpStatus: error?.billkoHttpStatus || error?.statusCode || response?.status || null,
    statusText: response?.statusText || null,
    method: error?.config?.method || response?.config?.method || null,
    url: error?.config?.url || response?.config?.url || null,
    baseURL: error?.config?.baseURL || response?.config?.baseURL || null,
    responseData: error?.billkoResponse ?? response?.data ?? null,
    responseHeaders: sanitizeHeaders(response?.headers),
  };
}

function unwrapResult(response, context) {
  const data = response?.data;
  if (!data || data.hasErrors === true || !data.result) {
    const error = new Error(
      data?.errorMessage ||
        data?.errors?.[0]?.message ||
        `billko_${context}_failed`,
    );
    attachBillkoError(error, {
      context,
      message: error.message,
      code: data?.errorCode || data?.errors?.[0]?.code || "BILLKO_ERROR",
      httpStatus: response?.status || 502,
      statusText: response?.statusText || null,
      method: response?.config?.method || null,
      url: response?.config?.url || null,
      baseURL: response?.config?.baseURL || null,
      responseData: data ?? null,
      responseHeaders: sanitizeHeaders(response?.headers),
    });
    throw error;
  }
  return data.result;
}

function wrapAxiosError(error, context) {
  if (error?.billkoError) {
    console.error(`[billko] ${context} error:`, JSON.stringify(error.billkoError));
    return error;
  }
  const response = error?.response;
  const status = response?.status;
  const data = response?.data;
  const message =
    data?.errorMessage ||
    data?.errors?.[0]?.message ||
    data?.title ||
    error?.message ||
    `billko_${context}_failed`;
  const details = {
    context,
    message,
    code:
      data?.errorCode ||
      data?.errors?.[0]?.code ||
      error?.code ||
      (status === 401 || status === 403 ? BILLKO_ERROR_INVALID_KEY : "BILLKO_ERROR"),
    httpStatus: status || null,
    statusText: response?.statusText || null,
    method: error?.config?.method || response?.config?.method || null,
    url: error?.config?.url || response?.config?.url || null,
    baseURL: error?.config?.baseURL || response?.config?.baseURL || null,
    responseData: data ?? null,
    responseHeaders: sanitizeHeaders(response?.headers),
  };
  console.error(`[billko] ${context} error:`, JSON.stringify(details));
  return attachBillkoError(new Error(message), details);
}

async function createInvoice(apiKey, payload) {
  try {
    const client = createClient(apiKey);
    const response = await client.post("/invoices", payload);
    return unwrapResult(response, "create_invoice");
  } catch (error) {
    throw wrapAxiosError(error, "create_invoice");
  }
}

async function listInvoices(apiKey, params = {}) {
  try {
    const client = createClient(apiKey);
    const response = await client.get("/invoices", { params });
    return unwrapResult(response, "list_invoices");
  } catch (error) {
    throw wrapAxiosError(error, "list_invoices");
  }
}

async function getInvoiceById(apiKey, invoiceId) {
  try {
    const client = createClient(apiKey);
    const response = await client.get(`/invoices/${invoiceId}`);
    return unwrapResult(response, "get_invoice");
  } catch (error) {
    throw wrapAxiosError(error, "get_invoice");
  }
}

async function findInvoicesByOrderNumber(apiKey, orderNumber) {
  const result = await listInvoices(apiKey, { orderNumber });
  if (Array.isArray(result)) return result;
  if (Array.isArray(result?.items)) return result.items;
  if (result) return [result];
  return [];
}

/**
 * Full invoice storno (Billko §4.5). Partial refunds must use createInvoice
 * with transactionType 1 + referentDocumentNumber/referentDocumentDT instead.
 *
 * Accepts either a Billko id string or a body with invoiceId / id.
 */
async function refundInvoice(apiKey, payload) {
  try {
    const client = createClient(apiKey);
    const invoiceId =
      typeof payload === "string"
        ? payload
        : payload?.invoiceId || payload?.id || payload?.billkoId;
    const body = {
      invoiceId,
      invoiceFormat:
        payload?.invoiceFormat != null ? payload.invoiceFormat : 3,
      fiscalizeInvoice:
        payload?.fiscalizeInvoice != null ? payload.fiscalizeInvoice : true,
    };
    const response = await client.post("/invoices/refund", body);
    return unwrapResult(response, "refund_invoice");
  } catch (error) {
    throw wrapAxiosError(error, "refund_invoice");
  }
}

function isBillkoStornoEnabled() {
  return process.env.BILLKO_STORNO_ENABLED === "true";
}

/** Live Billko fiscal writes (ticketing invoices, subscription e-invoices, commission eRačun). Exact `"true"` only. */
function isBillkoFiscalizeEnabled() {
  return process.env.BILLKO_FISCALIZE_ENABLED === "true";
}

function isInvalidApiKeyError(error) {
  const status = error?.billkoHttpStatus || error?.statusCode;
  return (
    error?.code === BILLKO_ERROR_INVALID_KEY ||
    status === 401 ||
    status === 403 ||
    String(error?.billkoResponse?.errorCode || "").includes(BILLKO_ERROR_INVALID_KEY)
  );
}

/**
 * Billko v3.5 §13.1 failure classes.
 *   unreachable      timeout, network, 5xx, 429      retry with backoff (queue / sweeper)
 *   invalid_key      E01001, 401, 403                 no retry; alert operations, block the seller
 *   unknown_product  product code without name / tax  no blind retry: the payload must be fixed
 *   invalid_payload  other 4xx / validation errors     no retry until fixed
 *   not_fiscalized   created without a fiscal number  never create a second invoice; alert
 */
function classifyBillkoError(error) {
  if (!error) return { class: "unknown", retry: false };
  if (error.message === "invoice_created_but_not_fiscalized") return { class: "not_fiscalized", retry: false };
  if (isInvalidApiKeyError(error)) return { class: "invalid_key", retry: false };
  const status = Number(error.billkoHttpStatus || error.response?.status || 0);
  const text = `${error.message || ""} ${JSON.stringify(error.billkoResponse || "")}`.toLowerCase();
  if (/unknown[_ ]tax|tax ?rate|uniquecode|unique code|product.*(not found|unknown|does not exist)|unknown product/.test(text)) {
    return { class: "unknown_product", retry: false };
  }
  const network = ["ECONNABORTED", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EAI_AGAIN"].includes(error.code);
  if (network || !status || status >= 500 || status === 429 || status === 408) return { class: "unreachable", retry: true };
  return { class: "invalid_payload", retry: false };
}

module.exports = {
  BILLKO_ERROR_INVALID_KEY,
  classifyBillkoError,
  getBillkoBaseUrl,
  isBillkoTest,
  getCallbackUrl,
  createInvoice,
  listInvoices,
  getInvoiceById,
  findInvoicesByOrderNumber,
  refundInvoice,
  isBillkoStornoEnabled,
  isBillkoFiscalizeEnabled,
  isInvalidApiKeyError,
  billkoErrorDetails,
};
