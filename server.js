// CardCom MCP connector (CardCom API v11).
// Credentials live only in environment variables on the host (Render):
//   CARDCOM_TERMINAL      - terminal number
//   CARDCOM_API_NAME      - API name (user name)
//   CARDCOM_API_PASSWORD  - API password (needed for refunds / reports)
//   MCP_SECRET            - long random string; the connector URL is https://<host>/mcp/<MCP_SECRET>
//   CARDCOM_BASE_URL      - optional, defaults to https://secure.cardcom.solutions/api/v11
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const BASE = (process.env.CARDCOM_BASE_URL || "https://secure.cardcom.solutions/api/v11").replace(/\/$/, "");
const TERMINAL = process.env.CARDCOM_TERMINAL;
const API_NAME = process.env.CARDCOM_API_NAME;
const API_PASSWORD = process.env.CARDCOM_API_PASSWORD;
const SECRET = process.env.MCP_SECRET;
const PORT = process.env.PORT || 3000;

if (!SECRET || SECRET.length < 24) {
  console.error("MCP_SECRET must be set (at least 24 characters).");
  process.exit(1);
}

// Values that must never be echoed back to the model.
const SENSITIVE = [API_NAME, API_PASSWORD].filter(Boolean);
function redact(text) {
  let out = text;
  for (const s of SENSITIVE) out = out.split(s).join("***");
  return out;
}

// Public URL of this service (Render sets RENDER_EXTERNAL_URL automatically).
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || "").replace(/\/$/, "");

// CardCom v11 uses different credential field names per endpoint (checked against the official swagger):
//   "lp"       -> TerminalNumber + ApiName                         (LowProfile/*)
//   "password" -> ApiName + ApiPassword                            (Transactions/ListTransactions, Refund, Documents/*)
//   "user"     -> TerminalNumber + UserName + UserPassword         (Transactions/GetTransactionInfoById)
//   "all"      -> TerminalNumber + ApiName + ApiPassword           (generic fallback)
function authFields(auth) {
  if (!API_NAME) throw new Error("CARDCOM_API_NAME is not configured on the server.");
  const needTerminal = auth === "lp" || auth === "user" || auth === "all";
  const needPassword = auth !== "lp";
  if (needTerminal && !TERMINAL) throw new Error("CARDCOM_TERMINAL is not configured on the server.");
  if (needPassword && !API_PASSWORD) throw new Error("CARDCOM_API_PASSWORD is not configured on the server.");
  switch (auth) {
    case "lp":
      return { TerminalNumber: Number(TERMINAL), ApiName: API_NAME };
    case "password":
      return { ApiName: API_NAME, ApiPassword: API_PASSWORD };
    case "user":
      return { TerminalNumber: Number(TERMINAL), UserName: API_NAME, UserPassword: API_PASSWORD };
    default:
      return { TerminalNumber: Number(TERMINAL), ApiName: API_NAME, ApiPassword: API_PASSWORD };
  }
}

// "2026-11-30" or "30/11/2026" -> "30112026" (CardCom DDMMYYYY)
function toDDMMYYYY(s) {
  const t = String(s).trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return m[3].padStart(2, "0") + m[2].padStart(2, "0") + m[1];
  m = t.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) return m[1].padStart(2, "0") + m[2].padStart(2, "0") + m[3];
  if (/^\d{8}$/.test(t)) return t;
  throw new Error(`Unrecognized date '${s}'. Use YYYY-MM-DD.`);
}

async function cardcom(endpoint, body = {}, { auth = "lp" } = {}) {
  const payload = { ...body, ...authFields(auth) };
  const path = endpoint.replace(/^\/+/, "");
  if (!/^[A-Za-z]+\/[A-Za-z]+$/.test(path)) throw new Error("endpoint must look like 'Controller/Action'.");
  const res = await fetch(`${BASE}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, text: redact(text) };
}

function result(r) {
  return { content: [{ type: "text", text: `HTTP ${r.status}\n${r.text}` }], isError: r.status >= 400 };
}

const confirmField = z
  .literal(true)
  .describe("Must be true. Only set after the user explicitly approved this exact money-moving action in chat.");

function buildServer() {
  const server = new McpServer({ name: "cardcom", version: "1.0.0" });

  server.tool(
    "create_payment_page",
    "Create a CardCom hosted payment page (LowProfile/Create) and return its URL.",
    {
      amount: z.number().positive().describe("Amount in the chosen currency"),
      product_name: z.string().describe("What is being paid for"),
      success_url: z.string().url(),
      failed_url: z.string().url(),
      webhook_url: z.string().url().optional(),
      return_value: z.string().optional().describe("Your own reference, returned in the result"),
      language: z.enum(["he", "en"]).default("he"),
      currency_iso: z.number().int().default(1).describe("1 = ILS, 2 = USD"),
      max_payments: z.number().int().min(1).max(36).optional().describe("Max installments to offer"),
      document: z
        .record(z.any())
        .optional()
        .describe("Optional CardCom 'Document' object to issue an invoice/receipt automatically (Name, Email, Products...)"),
      extra: z.record(z.any()).optional().describe("Any other LowProfile/Create fields, passed as-is"),
    },
    async (a) => {
      // WebHookUrl is required by CardCom; fall back to this service's own /webhook endpoint.
      const webhook = a.webhook_url || (PUBLIC_URL ? `${PUBLIC_URL}/webhook` : a.success_url);
      const body = {
        Amount: a.amount,
        ProductName: a.product_name,
        SuccessRedirectUrl: a.success_url,
        FailedRedirectUrl: a.failed_url,
        WebHookUrl: webhook,
        Language: a.language,
        ISOCoinId: a.currency_iso,
        ...(a.return_value && { ReturnValue: a.return_value }),
        ...(a.max_payments && { AdvancedDefinition: { MaxNumOfPayments: a.max_payments } }),
        ...(a.document && { Document: a.document }),
        ...(a.extra || {}),
      };
      return result(await cardcom("LowProfile/Create", body, { auth: "lp" }));
    }
  );

  server.tool(
    "get_payment_page_result",
    "Get the result of a hosted payment page (LowProfile/GetLpResult).",
    { low_profile_id: z.string() },
    async ({ low_profile_id }) =>
      result(await cardcom("LowProfile/GetLpResult", { LowProfileId: low_profile_id }, { auth: "lp" }))
  );

  server.tool(
    "list_transactions",
    "List transactions in a date range (Transactions/ListTransactions). By default returns ALL terminals in the company " +
      "(the account has several terminals); pass `terminal` to limit to one. If the result has as many rows as page_size, fetch the next page.",
    {
      terminal: z.number().int().optional().describe("Limit to one terminal number. Omit for all terminals."),
      from_date: z.string().describe("Start date, e.g. 2026-11-01"),
      to_date: z.string().describe("End date, e.g. 2026-11-30"),
      page: z.number().int().min(1).default(1),
      page_size: z.number().int().min(10).max(2000).default(1000),
      extra: z.record(z.any()).optional().describe("Other ListTransactions fields, e.g. { TranStatus: ... }"),
    },
    async (a) =>
      result(
        await cardcom(
          "Transactions/ListTransactions",
          {
            FromDate: toDDMMYYYY(a.from_date),
            ToDate: toDDMMYYYY(a.to_date),
            Page: a.page,
            Page_size: a.page_size,
            ...(a.terminal && { LimitForTerminal: a.terminal }),
            ...(a.extra || {}),
          },
          { auth: "password" }
        )
      )
  );

  server.tool(
    "get_transaction",
    "Get one transaction by its CardCom internal deal number (Transactions/GetTransactionInfoById).",
    {
      transaction_id: z.number().int().describe("CardCom InternalDealNumber (the transaction id)"),
      terminal: z.number().int().optional().describe("Terminal the transaction belongs to (TerminalNumber from list_transactions)"),
    },
    async ({ transaction_id, terminal }) =>
      result(
        await cardcom(
          "Transactions/GetTransactionInfoById",
          { InternalDealNumber: transaction_id, ...(terminal && { TerminalNumber: terminal }) },
          { auth: "user" }
        )
      )
  );

  server.tool(
    "create_document",
    "Issue an accounting document - invoice, receipt, invoice-receipt (Documents/CreateDocument).",
    {
      document_type: z.string().describe("CardCom DocumentTypeToCreate, e.g. 'TaxInvoiceAndReceipt', 'Receipt', 'TaxInvoice'"),
      document: z.record(z.any()).describe("CardCom 'Document' object: Name, Email, Products[{Description, UnitCost, Quantity}], etc."),
      extra: z.record(z.any()).optional(),
    },
    async (a) =>
      result(
        await cardcom(
          "Documents/CreateDocument",
          { Document: { ...a.document, DocumentTypeToCreate: a.document_type }, ...(a.extra || {}) },
          { auth: "password" }
        )
      )
  );

  server.tool(
    "refund_transaction",
    "MONEY-MOVING: refund a transaction fully or partially (Transactions/RefundByTransactionId). Ask the user to confirm first.",
    {
      transaction_id: z.number().int(),
      partial_amount: z.number().positive().optional().describe("Omit for a full refund"),
      confirm: confirmField,
    },
    async (a) =>
      result(
        await cardcom(
          "Transactions/RefundByTransactionId",
          { TransactionId: a.transaction_id, ...(a.partial_amount && { PartialSum: a.partial_amount }) },
          { auth: "password" }
        )
      )
  );

  server.tool(
    "cardcom_api_call",
    "Call any other CardCom API v11 endpoint. Terminal number and credentials are added automatically. " +
      "Use only for endpoints not covered by the other tools. If the call cancels, refunds or charges money, ask the user first and set money_moving=true.",
    {
      endpoint: z.string().describe("e.g. 'Documents/GetReport'"),
      body: z.record(z.any()).default({}),
      auth: z
        .enum(["lp", "password", "user", "all"])
        .default("password")
        .describe(
          "Which credential fields this endpoint expects: lp = TerminalNumber+ApiName, password = ApiName+ApiPassword, " +
            "user = TerminalNumber+UserName+UserPassword, all = TerminalNumber+ApiName+ApiPassword"
        ),
      money_moving: z.boolean().default(false).describe("true if this call charges, cancels or refunds money (requires user approval)"),
    },
    async (a) => result(await cardcom(a.endpoint, a.body, { auth: a.auth }))
  );

  return server;
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => res.send("ok"));

// Default WebHookUrl for payment pages: CardCom requires one. Just acknowledge;
// payment status is read with get_payment_page_result.
app.post("/webhook", (req, res) => {
  console.log("cardcom webhook", JSON.stringify({ LowProfileId: req.body?.LowProfileId, ResponseCode: req.body?.ResponseCode }));
  res.send("ok");
});

// Stateless Streamable HTTP: a fresh server+transport per request.
app.all(`/mcp/${SECRET}`, async (req, res) => {
  if (req.method !== "POST") return res.status(405).set("Allow", "POST").send("Method Not Allowed");
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});

app.use((_req, res) => res.status(404).send("Not found"));

app.listen(PORT, () => console.log(`cardcom-mcp listening on ${PORT}`));
