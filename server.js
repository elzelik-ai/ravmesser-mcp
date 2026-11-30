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

async function cardcom(endpoint, body = {}, { withPassword = false } = {}) {
  if (!TERMINAL || !API_NAME) throw new Error("CARDCOM_TERMINAL / CARDCOM_API_NAME are not configured on the server.");
  const payload = { TerminalNumber: Number(TERMINAL), ApiName: API_NAME, ...body };
  if (withPassword) {
    if (!API_PASSWORD) throw new Error("CARDCOM_API_PASSWORD is not configured on the server.");
    payload.ApiPassword = API_PASSWORD;
  }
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
      const body = {
        Amount: a.amount,
        ProductName: a.product_name,
        SuccessRedirectUrl: a.success_url,
        FailedRedirectUrl: a.failed_url,
        Language: a.language,
        ISOCoinId: a.currency_iso,
        ...(a.webhook_url && { WebHookUrl: a.webhook_url }),
        ...(a.return_value && { ReturnValue: a.return_value }),
        ...(a.max_payments && { UIDefinition: { MaxNumOfPayments: a.max_payments } }),
        ...(a.document && { Document: a.document }),
        ...(a.extra || {}),
      };
      return result(await cardcom("LowProfile/Create", body));
    }
  );

  server.tool(
    "get_payment_page_result",
    "Get the result of a hosted payment page (LowProfile/GetLpResult).",
    { low_profile_id: z.string() },
    async ({ low_profile_id }) => result(await cardcom("LowProfile/GetLpResult", { LowProfileId: low_profile_id }))
  );

  server.tool(
    "list_transactions",
    "List transactions in a date range (Transactions/ListTransactions).",
    {
      from_date: z.string().describe("Start date, e.g. 2026-11-01"),
      to_date: z.string().describe("End date, e.g. 2026-11-30"),
      page: z.number().int().min(1).default(1),
      page_size: z.number().int().min(1).max(500).default(100),
      extra: z.record(z.any()).optional(),
    },
    async (a) =>
      result(
        await cardcom(
          "Transactions/ListTransactions",
          { FromDate: a.from_date, ToDate: a.to_date, Page: a.page, PageSize: a.page_size, ...(a.extra || {}) },
          { withPassword: true }
        )
      )
  );

  server.tool(
    "get_transaction",
    "Get one transaction by its CardCom transaction id (Transactions/GetTransactionInfoById).",
    { transaction_id: z.number().int() },
    async ({ transaction_id }) =>
      result(await cardcom("Transactions/GetTransactionInfoById", { TransactionId: transaction_id }, { withPassword: true }))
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
          { DocumentTypeToCreate: a.document_type, Document: a.document, ...(a.extra || {}) },
          { withPassword: true }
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
          { withPassword: true }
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
      with_password: z.boolean().default(true),
      money_moving: z.boolean().default(false).describe("true if this call charges, cancels or refunds money (requires user approval)"),
    },
    async (a) => result(await cardcom(a.endpoint, a.body, { withPassword: a.with_password }))
  );

  return server;
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => res.send("ok"));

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
