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
function authFields(auth, terminal) {
  const TERMINAL_USED = terminal || TERMINAL;
  if (!API_NAME) throw new Error("CARDCOM_API_NAME is not configured on the server.");
  const needTerminal = auth === "lp" || auth === "user" || auth === "all";
  const needPassword = auth !== "lp";
  if (needTerminal && !TERMINAL_USED) throw new Error("CARDCOM_TERMINAL is not configured on the server.");
  if (needPassword && !API_PASSWORD) throw new Error("CARDCOM_API_PASSWORD is not configured on the server.");
  const T = Number(TERMINAL_USED);
  switch (auth) {
    case "lp":
      return { TerminalNumber: T, ApiName: API_NAME };
    case "password":
      return { ApiName: API_NAME, ApiPassword: API_PASSWORD };
    case "user":
      return { TerminalNumber: T, UserName: API_NAME, UserPassword: API_PASSWORD };
    default:
      return { TerminalNumber: T, ApiName: API_NAME, ApiPassword: API_PASSWORD };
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

async function cardcom(endpoint, body = {}, { auth = "lp", terminal } = {}) {
  const payload = { ...body, ...authFields(auth, terminal || body.TerminalNumber) };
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

// Friendly terminal names, set on the host as JSON. Value is a name, or {name, about}:
//   TERMINAL_NAMES={"169627":{"name":"לחשב מחדש","about":"..."},"44196":"מסוף ילד - אשראי"}
let TERMINAL_INFO = {};
let TERMINAL_NAMES = {};
try {
  const raw = JSON.parse(process.env.TERMINAL_NAMES || "{}");
  for (const [n, v] of Object.entries(raw)) {
    const info = typeof v === "string" ? { name: v } : v;
    TERMINAL_INFO[n] = info;
    TERMINAL_NAMES[n] = info.name;
  }
} catch {
  console.error("TERMINAL_NAMES is not valid JSON; ignoring.");
}
const terminalName = (n) => TERMINAL_NAMES[String(n)] || `מסוף ${n}`;
// Terminal used for new payment pages unless another is asked for.
const PAYMENT_TERMINAL = process.env.PAYMENT_TERMINAL || TERMINAL;
const TERMINALS_NOTE = Object.keys(TERMINAL_INFO).length
  ? " Terminals in this account: " +
    Object.entries(TERMINAL_INFO)
      .map(([n, i]) => `"${i.name}" (${n})${i.about ? ` - ${i.about}` : ""}`)
      .join("; ") +
    `. Default terminal for new payment pages: "${terminalName(PAYMENT_TERMINAL)}".` +
    " When talking to the user ALWAYS call terminals by these names, never by number."
  : "";

// Accept a terminal number or its friendly name.
function resolveTerminal(v) {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number" || /^\d+$/.test(String(v).trim())) return Number(v);
  const want = String(v).trim();
  const hit = Object.entries(TERMINAL_NAMES).find(([, name]) => name === want || name.includes(want) || want.includes(name));
  if (!hit) throw new Error(`Unknown terminal '${v}'. Known: ${Object.values(TERMINAL_NAMES).join(", ") || "none"}`);
  return Number(hit[0]);
}
const terminalField = z
  .union([z.number().int(), z.string()])
  .optional();

// Add TerminalName to every transaction and a per-terminal summary on top.
function withTerminalNames(r) {
  let data;
  try {
    data = JSON.parse(r.text);
  } catch {
    return r;
  }
  const list = Array.isArray(data?.Tranzactions) ? data.Tranzactions : null;
  if (!list) return r;
  const summary = {};
  for (const t of list) {
    t.TerminalName = terminalName(t.TerminalNumber);
    const s = (summary[t.TerminalName] ||= { count: 0, total: 0, refunds: 0 });
    s.count++;
    if (t.IsRefund) s.refunds += t.Amount;
    else s.total += t.Amount;
  }
  for (const s of Object.values(summary)) {
    s.total = Math.round(s.total * 100) / 100;
    s.refunds = Math.round(s.refunds * 100) / 100;
  }
  return { status: r.status, text: JSON.stringify({ SummaryByTerminal: summary, ...data }) };
}

const confirmField = z
  .literal(true)
  .describe("Must be true. Only set after the user explicitly approved this exact money-moving action in chat.");

function buildServer() {
  const server = new McpServer(
    { name: "cardcom", version: "1.1.0" },
    { instructions: "CardCom (Israeli payment processor) for this business." + TERMINALS_NOTE }
  );

  server.tool(
    "list_terminals",
    "List the account's terminals with their friendly names." + TERMINALS_NOTE,
    {},
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(
            Object.entries(TERMINAL_INFO).map(([n, i]) => ({
              name: i.name,
              about: i.about,
              number: Number(n),
              default_for_payment_pages: String(n) === String(PAYMENT_TERMINAL),
            })),
            null,
            2
          ),
        },
      ],
    })
  );

  server.tool(
    "create_payment_page",
    "Create a CardCom hosted payment page (LowProfile/Create) and return its URL." + TERMINALS_NOTE,
    {
      terminal: terminalField.describe("Terminal to charge on: name or number. Omit for the default payment terminal."),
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
      const t = resolveTerminal(a.terminal) || Number(PAYMENT_TERMINAL);
      return result(await cardcom("LowProfile/Create", { ...body, TerminalNumber: t }, { auth: "lp", terminal: t }));
    }
  );

  server.tool(
    "get_payment_page_result",
    "Get the result of a hosted payment page (LowProfile/GetLpResult).",
    {
      low_profile_id: z.string(),
      terminal: terminalField.describe("Terminal the page was created on (name or number). Omit for the default payment terminal."),
    },
    async ({ low_profile_id, terminal }) => {
      const t = resolveTerminal(terminal) || Number(PAYMENT_TERMINAL);
      return result(await cardcom("LowProfile/GetLpResult", { LowProfileId: low_profile_id }, { auth: "lp", terminal: t }));
    }
  );

  server.tool(
    "list_transactions",
    "List transactions in a date range (Transactions/ListTransactions). By default returns ALL terminals in the company " +
      "(the account has several terminals); pass `terminal` to limit to one. Each row gets TerminalName, and SummaryByTerminal " +
      "gives count and total per terminal name. If the result has as many rows as page_size, fetch the next page." +
      TERMINALS_NOTE,
    {
      terminal: terminalField.describe("Limit to one terminal: its name or number. Omit for all terminals."),
      from_date: z.string().describe("Start date, e.g. 2026-11-01"),
      to_date: z.string().describe("End date, e.g. 2026-11-30"),
      page: z.number().int().min(1).default(1),
      page_size: z.number().int().min(10).max(2000).default(1000),
      extra: z.record(z.any()).optional().describe("Other ListTransactions fields, e.g. { TranStatus: ... }"),
    },
    async (a) => {
      const t = resolveTerminal(a.terminal);
      return result(
        withTerminalNames(
          await cardcom(
            "Transactions/ListTransactions",
            {
              FromDate: toDDMMYYYY(a.from_date),
              ToDate: toDDMMYYYY(a.to_date),
              Page: a.page,
              Page_size: a.page_size,
              ...(t && { LimitForTerminal: t }),
              ...(a.extra || {}),
            },
            { auth: "password" }
          )
        )
      );
    }
  );

  server.tool(
    "get_transaction",
    "Get one transaction by its CardCom internal deal number (Transactions/GetTransactionInfoById).",
    {
      transaction_id: z.number().int().describe("CardCom InternalDealNumber (the transaction id)"),
      terminal: terminalField.describe("Terminal the transaction belongs to: name or number (from list_transactions)"),
    },
    async ({ transaction_id, terminal }) => {
      const t = resolveTerminal(terminal);
      return result(
        await cardcom(
          "Transactions/GetTransactionInfoById",
          { InternalDealNumber: transaction_id, ...(t && { TerminalNumber: t }) },
          { auth: "user" }
        )
      );
    }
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
