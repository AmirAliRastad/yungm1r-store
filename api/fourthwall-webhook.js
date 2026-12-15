// Fourthwall ORDER_PLACED  ->  Kunaki manufacture + ship order
//
// Fourthwall calls this URL every time an order is paid. If the order
// contains the Trust CD, we send the buyer's address to Kunaki's HTTP
// service so Kunaki prints and mails the CD. Kunaki holds the order as
// "pending" until it is paid for in the Kunaki account (or from a prepaid
// balance), exactly like the old Kunaki sales page.
//
// Required Vercel environment variables (Project → Settings → Environment Variables):
//   FOURTHWALL_WEBHOOK_SECRET  secret shown on Fourthwall's webhook settings
//   KUNAKI_USER_ID             Kunaki login email
//   KUNAKI_PASSWORD            Kunaki password
// Optional:
//   FOURTHWALL_CD_PRODUCT_ID   defaults to the "Trust (CD)" product
//   KUNAKI_PRODUCT_ID          defaults to PX00ZYK2DW (Trust)
//   KUNAKI_MODE                "LIVE" (default) or "TEST" to dry-run every order

const crypto = require("crypto");

const KUNAKI_URL = "https://kunaki.com/HTTPService.ASP";
const COUNTRIES = { US: "United States", CA: "Canada" };

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function validSignature(raw, header, secret) {
  if (!header || !secret) return false;
  const expected = crypto.createHmac("sha256", secret).update(raw).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(header));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}>\\s*([\\s\\S]*?)\\s*</${name}>`, "i"));
  return m ? m[1].trim() : "";
};

async function kunaki(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of params) qs.append(k, v ?? "");
  qs.append("ResponseType", "xml");
  const r = await fetch(`${KUNAKI_URL}?${qs.toString()}`);
  if (!r.ok) throw new Error(`Kunaki HTTP ${r.status}`);
  return r.text();
}

module.exports = async (req, res) => {
  if (req.method === "GET") return res.status(200).json({ ok: true, service: "fourthwall→kunaki" });
  if (req.method !== "POST") return res.status(405).end();

  const raw = await readRaw(req);
  if (!validSignature(raw, req.headers["x-fourthwall-hmac-sha256"], process.env.FOURTHWALL_WEBHOOK_SECRET)) {
    console.warn("Rejected webhook: bad or missing signature");
    return res.status(401).json({ error: "bad signature" });
  }

  let event;
  try { event = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ error: "bad json" }); }
  if (event.type !== "ORDER_PLACED") return res.status(200).json({ skipped: event.type });

  const order = event.data || {};
  const cdId = process.env.FOURTHWALL_CD_PRODUCT_ID || "b5c2788d-8f44-46ff-b79e-4047d251680d";
  const qty = (order.offers || [])
    .filter((o) => o.id === cdId)
    .reduce((n, o) => n + (Number(o.variant?.quantity) || 1), 0);
  if (!qty) return res.status(200).json({ skipped: "no CD in order", order: order.friendlyId });

  const a = order.shipping?.address || {};
  const country = COUNTRIES[(a.country || "").toUpperCase()];
  if (!country) {
    console.error(`Order ${order.friendlyId}: CD can't ship to ${a.country} (Kunaki ships US/Canada only)`);
    return res.status(200).json({ error: "unsupported country", order: order.friendlyId });
  }

  const productId = process.env.KUNAKI_PRODUCT_ID || "PX00ZYK2DW";
  const mode = event.testMode || process.env.KUNAKI_MODE === "TEST" ? "TEST" : "LIVE";

  try {
    // 1) cheapest shipping option for this address
    const shipXml = await kunaki([
      ["RequestType", "ShippingOptions"], ["Country", country], ["State_Province", a.state],
      ["PostalCode", a.zip], ["ProductId", productId], ["Quantity", String(qty)],
    ]);
    if (tag(shipXml, "ErrorCode") !== "0") throw new Error(`shipping options: ${tag(shipXml, "ErrorText")}`);
    const options = [...shipXml.matchAll(/<Option>([\s\S]*?)<\/Option>/gi)]
      .map((m) => ({ description: tag(m[1], "Description"), price: parseFloat(tag(m[1], "Price")) }))
      .sort((x, y) => x.price - y.price);
    if (!options.length) throw new Error("no shipping options");

    // 2) place the manufacture + fulfil order
    const orderXml = await kunaki([
      ["RequestType", "Order"], ["UserId", process.env.KUNAKI_USER_ID], ["Password", process.env.KUNAKI_PASSWORD],
      ["Mode", mode], ["Name", a.name], ["Company", ""], ["Address1", a.address1], ["Address2", a.address2 || ""],
      ["City", a.city], ["State_Province", a.state], ["PostalCode", a.zip], ["Country", country],
      ["ShippingDescription", options[0].description], ["ProductId", productId], ["Quantity", String(qty)],
    ]);
    const code = tag(orderXml, "ErrorCode");
    if (code !== "0") {
      // Kunaki refused (bad address, bad login...) — retrying won't help, so don't make Fourthwall retry.
      console.error(`Order ${order.friendlyId}: Kunaki error ${code} ${tag(orderXml, "ErrorText")}`);
      return res.status(200).json({ error: "kunaki refused", code, text: tag(orderXml, "ErrorText") });
    }
    const kunakiOrderId = tag(orderXml, "OrderId");
    console.log(`Order ${order.friendlyId}: Kunaki ${mode} order ${kunakiOrderId}, ${qty} CD via ${options[0].description}`);
    return res.status(200).json({ ok: true, mode, kunakiOrderId, shipping: options[0] });
  } catch (err) {
    // Network/temporary problem: return 500 so Fourthwall retries the webhook.
    console.error(`Order ${order.friendlyId}: ${err.message}`);
    return res.status(500).json({ error: err.message });
  }
};
